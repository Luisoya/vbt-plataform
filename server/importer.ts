/**
 * Importación de sesiones T-Force para un deportista: vista previa (sin escribir nada) y confirmación.
 * El servidor vuelve a calcular todo al confirmar; del cliente solo se aceptan decisiones
 * (tipo de sesión, series principales, 1RM del remo, alias de ejercicio y confirmación de identidad).
 */
import { randomUUID } from 'node:crypto';
import type { DB } from './db.ts';
// La importación T-Force solo existe para los ejercicios VBT (el CMJ se registra a mano).
import { EXERCISES, isVbtExerciseKey as isExerciseKey, type VbtExerciseKey as ExerciseKey, type TestKey } from '../shared/exercises.ts';
import {
  analyzeSession,
  groupSessions,
  normKey,
  normName,
  readTForceZip,
  summarize,
  type FileIssue,
  type ParsedSeries,
  type SessionAnalysis,
  type SeriesSummary,
} from './tforce.ts';
import { isTestEmpty, syncTransferFrom, syncTransferInto } from './transfer.ts';

export class ImportError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

interface Stored {
  athleteId: number;
  series: ParsedSeries[];
  issues: FileIssue[];
  ignored: string[];
  expires: number;
}
const store = new Map<string, Stored>();
const TTL_MS = 30 * 60 * 1000;

function cleanup() {
  const now = Date.now();
  for (const [k, v] of store) if (v.expires < now) store.delete(k);
}

interface AthleteInfo {
  id: number;
  cycle_id: number;
  exercise: ExerciseKey;
  person_id: number;
  person_name: string;
}

function athleteInfo(db: DB, id: number): AthleteInfo {
  const a = db
    .prepare(
      `SELECT a.id, a.cycle_id, a.exercise, a.person_id, p.name AS person_name
         FROM athletes a JOIN persons p ON p.id = a.person_id WHERE a.id = ?`,
    )
    .get(id) as AthleteInfo | undefined;
  if (!a) throw new ImportError(404, 'Deportista no encontrado');
  if (!isExerciseKey(a.exercise)) throw new ImportError(400, 'La importación T-Force solo está disponible en los ejercicios de carga-velocidad.');
  return a;
}

export type SessionKind = TestKey | 'training';

export interface SessionDecision {
  action: 'import' | 'skip';
  kind?: SessionKind;
  /** Fecha y hora de las tres series principales elegidas (entrenamiento). */
  mainSeries?: string[];
  /** 1RM medido del remo (kg) para un test de remo. */
  oneRm?: number | null;
}

export interface Decisions {
  personConfirmed?: boolean;
  exerciseAliases?: Record<string, ExerciseKey>;
  sessions?: Record<string, SessionDecision>;
}

export interface SeriesView {
  datetime: string;
  time: string;
  fileName: string;
  load: number;
  repCount: number | null;
  best: number | null;
  first: number | null;
  last: number | null;
  status: 'new' | 'already' | 'error';
  role: string;
  note: string | null;
}

export interface SessionView {
  key: string;
  folder: string;
  date: string;
  exerciseRaw: string;
  exercise: ExerciseKey | null;
  velocityType: 'VMP' | 'VMAX' | null;
  destAthleteId: number | null;
  willCreateAthlete: boolean;
  classification: SessionAnalysis['classification'] | null;
  reasons: string[];
  suggestedKind: SessionKind | null;
  allowedKinds: SessionKind[];
  confirmations: string[];
  blocked: string | null;
  alreadyImported: boolean;
  series: SeriesView[];
  test: SessionAnalysis['test'] | null;
  training: (SessionAnalysis['training'] & { v1: number | null; v2: number | null; firstSeries: string | null }) | null;
  status: SessionAnalysis['status'];
  oneRmSuggestion: number | null;
}

export interface Preview {
  token: string;
  personName: string;
  fileAthletes: string[];
  personCheck: { ok: boolean; needsConfirm: boolean; message: string | null };
  unknownExercises: string[];
  sessions: SessionView[];
  issues: FileIssue[];
  ignored: string[];
  totals: { sessions: number; series: number };
}

/** ¿Se confirmó ya que los archivos con este nombre son de esta persona? (un nombre puede recordarse para varias personas) */
function aliasConfirmed(db: DB, raw: string, personId: number): boolean {
  return !!db.prepare('SELECT 1 FROM person_aliases WHERE tforce_name = ? AND person_id = ?').get(normKey(raw), personId);
}

function exerciseOf(db: DB, raw: string, overrides: Record<string, ExerciseKey>): ExerciseKey | null {
  const k = normKey(raw);
  if (overrides[k] && isExerciseKey(overrides[k])) return overrides[k];
  const r = db.prepare('SELECT exercise FROM exercise_aliases WHERE tforce_name = ?').get(k) as { exercise: ExerciseKey } | undefined;
  return r?.exercise ?? null;
}

function destAthlete(db: DB, a: AthleteInfo, ex: ExerciseKey): number | null {
  const r = db.prepare('SELECT id FROM athletes WHERE cycle_id = ? AND exercise = ? AND person_id = ?').get(a.cycle_id, ex, a.person_id) as
    | { id: number }
    | undefined;
  return r?.id ?? null;
}

/**
 * ¿Esta serie ya está importada en ESTE deportista (ciclo + ejercicio + persona)? Los duplicados se controlan por
 * deportista de destino: los mismos archivos pueden importarse en otro deportista o de nuevo tras borrarlo.
 */
function seriesKnown(db: DB, athleteId: number | null, s: ParsedSeries): boolean {
  if (athleteId == null) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM tforce_series WHERE athlete_id = ?
        AND (file_sha256 = ? OR (series_datetime = ? AND abs(load_kg - ?) < 0.000001)) LIMIT 1`,
    )
    .get(athleteId, s.sha256, s.datetime, s.loadFromName);
}

const KIND_LABEL: Record<SessionKind, string> = { pre: 'Pre-test', post: 'Post-test', training: 'Entrenamiento' };

function buildPreview(db: DB, token: string, st: Stored, decisions: Decisions): Preview {
  const a = athleteInfo(db, st.athleteId);
  const overrides: Record<string, ExerciseKey> = {};
  for (const [k, v] of Object.entries(decisions.exerciseAliases ?? {})) overrides[normKey(k)] = v;

  // Identidad: todos los archivos deben ser de un único deportista y corresponder a esta persona.
  const rawNames = [...new Map(st.series.map((s) => [normKey(s.athleteRaw), s.athleteRaw])).values()];
  let personCheck: Preview['personCheck'];
  if (rawNames.length === 0) personCheck = { ok: false, needsConfirm: false, message: 'No hay series válidas en el ZIP.' };
  else if (rawNames.length > 1)
    personCheck = {
      ok: false,
      needsConfirm: false,
      message: `El ZIP contiene archivos de varios deportistas (${rawNames.join(', ')}). Importa los de cada uno desde su propia ficha.`,
    };
  else {
    const raw = rawNames[0];
    // Nunca se bloquea: si el nombre de los archivos no coincide con el de la ficha, se pregunta.
    if (aliasConfirmed(db, raw, a.person_id) || normName(raw) === normName(a.person_name)) personCheck = { ok: true, needsConfirm: false, message: null };
    else
      personCheck = {
        ok: !!decisions.personConfirmed,
        needsConfirm: true,
        message: `Los archivos son de «${raw.replace(/_/g, ' ')}» y la ficha es de «${a.person_name}». ¿Quieres importarlos en «${a.person_name}»? (se recordará para este deportista)`,
      };
  }

  const groups = groupSessions(st.series);
  const unknown = new Set<string>();
  // Estado previsto de los tests de cada deportista de destino (para asignar Pre/Post sin sobrescribir).
  const planned = new Map<string, boolean>(); // `${athleteId|ex}:${test}` → lleno
  const isFull = (athleteId: number | null, ex: ExerciseKey, t: TestKey) => {
    const k = `${athleteId ?? 'new-' + ex}:${t}`;
    if (planned.has(k)) return planned.get(k)!;
    return athleteId != null && !isTestEmpty(db, athleteId, t);
  };

  const sessions: SessionView[] = groups.map((g) => {
    const ex = exerciseOf(db, g.exerciseRaw, overrides);
    const base: SessionView = {
      key: g.key,
      folder: g.folder,
      date: g.date,
      exerciseRaw: g.exerciseRaw,
      exercise: ex,
      velocityType: ex ? EXERCISES[ex].velocityVariable : null,
      destAthleteId: null,
      willCreateAthlete: false,
      classification: null,
      reasons: [],
      suggestedKind: null,
      allowedKinds: [],
      confirmations: [],
      blocked: null,
      alreadyImported: false,
      series: g.series.map((s) => ({
        datetime: s.datetime,
        time: s.datetime.slice(11),
        fileName: s.fileName,
        load: s.loadFromName,
        repCount: s.reps.length,
        best: null,
        first: null,
        last: null,
        status: s.loadMismatch ? 'error' : 'new',
        role: '',
        note: s.loadMismatch ? 'la carga del nombre no coincide con el Excel' : null,
      })),
      test: null,
      training: null,
      status: [],
      oneRmSuggestion: null,
    };
    if (!ex) {
      unknown.add(g.exerciseRaw);
      base.blocked = `Ejercicio desconocido «${g.exerciseRaw}»: indica a qué ejercicio corresponde.`;
      return base;
    }
    const vt = EXERCISES[ex].velocityVariable;
    const dest = destAthlete(db, a, ex);
    base.destAthleteId = dest;
    base.willCreateAthlete = dest == null;

    const summaries: SeriesSummary[] = [];
    g.series.forEach((s, i) => {
      const view = base.series[i];
      if (s.loadMismatch) return;
      const sum = summarize(s, vt);
      if (!sum) {
        view.status = 'error';
        view.note = `faltan valores válidos de ${vt} en alguna repetición`;
        return;
      }
      Object.assign(view, { best: sum.best, first: sum.first, last: sum.last });
      if (seriesKnown(db, dest, s)) view.status = 'already';
      summaries.push(sum);
    });
    if (base.series.some((s) => s.status === 'already')) {
      base.alreadyImported = true;
      base.blocked = 'Esta sesión ya está importada en este deportista: no se vuelve a guardar.';
    }
    if (summaries.length === 0) {
      base.blocked ??= 'Ninguna serie de esta sesión se puede interpretar.';
      return base;
    }
    const an = analyzeSession(summaries);
    base.classification = an.classification;
    base.reasons = an.reasons;
    base.test = an.test;
    base.status = an.status;
    const first = an.training.proposal ? summaries.find((s) => s.datetime === an.training.proposal!.series[0]) ?? null : null;
    base.training = { ...an.training, v1: first?.best ?? null, v2: first?.last ?? null, firstSeries: first?.datetime ?? null };
    if (ex === 'row') base.oneRmSuggestion = an.test.peakLoad;

    // Papel de cada serie en la vista previa.
    for (const v of base.series) {
      if (v.status === 'error') continue;
      if (an.classification === 'test') v.role = an.test.excluded.includes(v.datetime) ? 'excluida de la curva' : 'curva';
      else if (an.training.proposal?.series.includes(v.datetime))
        v.role = v.datetime === an.training.proposal.series[0] ? 'serie principal (1.ª: V1 y V2)' : 'serie principal';
      else v.role = an.classification === 'training' ? 'calentamiento / otra' : '';
    }

    // Tipos permitidos y sugerencia. Nunca se sobrescribe un test con datos.
    const preFull = isFull(dest, ex, 'pre');
    const postFull = isFull(dest, ex, 'post');
    base.allowedKinds = ['training', ...(!preFull ? (['pre'] as const) : []), ...(!postFull ? (['post'] as const) : [])];
    if (an.classification === 'test') {
      if (!preFull) base.suggestedKind = 'pre';
      else if (!postFull) {
        base.suggestedKind = 'post';
        base.confirmations.push('Es un test y el Pre-test ya tiene datos: probablemente es el Post-test. Confírmalo.');
      } else base.confirmations.push('Es un test, pero el Pre-test y el Post-test ya tienen datos y no se sobrescriben. Puedes importarla como entrenamiento u omitirla.');
    } else if (an.classification === 'training') {
      base.suggestedKind = 'training';
      if (an.training.ambiguous && an.training.message) base.confirmations.push(an.training.message);
    } else base.confirmations.push('No se puede clasificar con seguridad: elige si es un test o un entrenamiento.');
    if (ex === 'row' && base.suggestedKind && base.suggestedKind !== 'training')
      base.confirmations.push(`Remo: confirma el 1RM medido (se propone la carga más alta del test, ${an.test.peakLoad} kg).`);

    if (!base.blocked && base.suggestedKind && base.suggestedKind !== 'training') planned.set(`${dest ?? 'new-' + ex}:${base.suggestedKind}`, true);
    return base;
  });

  return {
    token,
    personName: a.person_name,
    fileAthletes: rawNames,
    personCheck,
    unknownExercises: [...unknown],
    sessions,
    issues: st.issues,
    ignored: st.ignored,
    totals: { sessions: groups.length, series: st.series.length },
  };
}

/** Lee el ZIP y devuelve la vista previa. No escribe nada en la base de datos. */
export function previewImport(db: DB, athleteId: number, zip: Uint8Array): Preview {
  cleanup();
  athleteInfo(db, athleteId);
  const r = readTForceZip(zip);
  const token = randomUUID();
  const st: Stored = { athleteId, series: r.series, issues: r.issues, ignored: r.ignored, expires: Date.now() + TTL_MS };
  store.set(token, st);
  return buildPreview(db, token, st, {});
}

/** Recalcula la vista previa con decisiones (p. ej., el ejercicio de un nombre desconocido). */
export function refreshPreview(db: DB, athleteId: number, token: string, decisions: Decisions): Preview {
  const st = store.get(token);
  if (!st || st.athleteId !== athleteId || st.expires < Date.now()) throw new ImportError(410, 'La vista previa ha caducado. Vuelve a seleccionar el ZIP.');
  return buildPreview(db, token, st, decisions);
}

export interface ImportSummary {
  imported: { key: string; date: string; exercise: ExerciseKey; kind: SessionKind; athleteId: number; detail: string }[];
  skipped: { key: string; date: string; reason: string }[];
}

const KIND_TEST: Record<string, TestKey> = { pre: 'pre', post: 'post' };

/** Guarda las sesiones confirmadas. Todo o nada (una transacción). */
export function confirmImport(db: DB, athleteId: number, token: string, decisions: Decisions): ImportSummary {
  const st = store.get(token);
  if (!st || st.athleteId !== athleteId || st.expires < Date.now()) throw new ImportError(410, 'La vista previa ha caducado. Vuelve a seleccionar el ZIP.');
  const a = athleteInfo(db, athleteId);
  const preview = buildPreview(db, token, st, decisions);
  if (!preview.personCheck.ok) throw new ImportError(409, preview.personCheck.message ?? 'Confirma la identidad del deportista.');

  const groups = new Map(groupSessions(st.series).map((g) => [g.key, g]));
  const summary: ImportSummary = { imported: [], skipped: [] };
  const postChanged = new Set<number>();
  const now = new Date().toISOString();

  db.transaction(() => {
    // Recordar respuestas: alias de ejercicio y de persona.
    for (const [raw, ex] of Object.entries(decisions.exerciseAliases ?? {})) {
      if (!isExerciseKey(ex)) throw new ImportError(400, 'Ejercicio no válido en los alias');
      db.prepare('INSERT INTO exercise_aliases (tforce_name, exercise) VALUES (?, ?) ON CONFLICT (tforce_name) DO UPDATE SET exercise = excluded.exercise').run(
        normKey(raw),
        ex,
      );
    }
    if (preview.personCheck.needsConfirm && decisions.personConfirmed) {
      db.prepare('INSERT OR IGNORE INTO person_aliases (tforce_name, person_id) VALUES (?, ?)').run(normKey(preview.fileAthletes[0]), a.person_id);
    }

    for (const sv of preview.sessions) {
      const d = decisions.sessions?.[sv.key];
      if (!d || d.action !== 'import') {
        summary.skipped.push({ key: sv.key, date: sv.date, reason: sv.blocked ?? 'omitida por el usuario' });
        continue;
      }
      if (sv.blocked) throw new ImportError(409, `${sv.date}: ${sv.blocked}`);
      const kind = d.kind ?? sv.suggestedKind;
      if (!kind || !sv.allowedKinds.includes(kind)) throw new ImportError(409, `${sv.date}: tipo de sesión no permitido (no se sobrescriben tests con datos).`);
      const ex = sv.exercise!;
      const vt = EXERCISES[ex].velocityVariable;
      const g = groups.get(sv.key)!;
      const valid = g.series.filter((s, i) => sv.series[i].status === 'new');
      const sums = valid.map((s) => summarize(s, vt)!);
      const an = analyzeSession(sums);

      // Deportista de destino (misma persona y ciclo; otro ejercicio si el archivo es de otro ejercicio).
      let dest = destAthlete(db, a, ex);
      if (dest == null) {
        dest = Number(
          db.prepare('INSERT INTO athletes (cycle_id, exercise, name, person_id) VALUES (?, ?, ?, ?)').run(a.cycle_id, ex, a.person_name, a.person_id)
            .lastInsertRowid,
        );
        db.prepare('INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg) VALUES (?, ?, ?, NULL)').run(dest, 'pre', EXERCISES[ex].defaultV1rm);
        db.prepare('INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg) VALUES (?, ?, ?, NULL)').run(dest, 'post', EXERCISES[ex].defaultV1rm);
        syncTransferInto(db, dest);
      }

      const role = new Map<string, string>();
      let detail = '';
      if (kind === 'pre' || kind === 'post') {
        const test = KIND_TEST[kind];
        if (!isTestEmpty(db, dest, test)) throw new ImportError(409, `${sv.date}: el ${KIND_LABEL[kind]} ya tiene datos y no se sobrescribe.`);
        for (const s of sums) role.set(s.datetime, an.test.excluded.includes(s.datetime) ? 'excluded' : 'curve');
        const oneRm = ex === 'row' ? (d.oneRm ?? null) : null;
        if (oneRm != null && !(typeof oneRm === 'number' && Number.isFinite(oneRm) && oneRm > 0)) throw new ImportError(400, `${sv.date}: 1RM no válido`);
        detail = `${an.test.curve.length} cargas en la curva${an.test.excluded.length ? `, ${an.test.excluded.length} serie(s) excluida(s)` : ''}`;
        insertSeries();
        db.prepare('DELETE FROM test_points WHERE athlete_id = ? AND test = ?').run(dest, test);
        const ins = db.prepare(
          "INSERT INTO test_points (athlete_id, test, load_kg, velocity_ms, position, source, source_series_id) VALUES (?, ?, ?, ?, ?, 'tforce', ?)",
        );
        an.test.curve.forEach((c, i) => ins.run(dest, test, c.load, c.velocity, i + 1, seriesId(c.datetime)));
        const srcDetail = JSON.stringify({ session_key: sv.key, date: sv.date, files: sums.map((s) => ({ file: s.fileName, sha256: s.sha256 })), excluded: an.test.excluded });
        db.prepare(
          `UPDATE test_params SET source = 'tforce', source_detail = ?, one_rm_kg = COALESCE(?, one_rm_kg) WHERE athlete_id = ? AND test = ?`,
        ).run(srcDetail, oneRm, dest, test);
        if (test === 'post') postChanged.add(dest);
      } else {
        // Entrenamiento: serie principal (3 series independientes a la misma carga) → V1 y V2 de la 1.ª cronológica.
        let main: { load: number; series: string[] } | null = an.training.proposal;
        if (d.mainSeries && d.mainSeries.length) {
          const chosen = sums.filter((s) => d.mainSeries!.includes(s.datetime));
          if (chosen.length !== 3 || new Set(chosen.map((s) => s.load)).size !== 1)
            throw new ImportError(400, `${sv.date}: la serie principal debe estar formada por tres series de la misma carga.`);
          main = { load: chosen[0].load, series: chosen.map((s) => s.datetime).sort() };
        } else if (an.training.ambiguous) throw new ImportError(409, `${sv.date}: confirma la serie principal (${an.training.message}).`);
        for (const s of sums) role.set(s.datetime, main?.series.includes(s.datetime) ? (s.datetime === main.series[0] ? 'main-first' : 'main') : 'other');
        insertSeries();
        if (main) {
          const firstS = sums.find((s) => s.datetime === main!.series[0])!;
          const [y, m, dd] = sv.date.split('-');
          const label = `${dd}/${m}/${y}`;
          const pos = (db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM sessions WHERE athlete_id = ?').get(dest) as { p: number }).p;
          db.prepare(
            `INSERT INTO sessions (athlete_id, label_or_date, load_kg, v1_ms, v2_ms, position, session_datetime, source, source_series_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'tforce', ?)`,
          ).run(dest, label, main.load, firstS.best, firstS.last, pos, sums[0].datetime, seriesId(firstS.datetime));
          detail = `serie principal ${main.load} kg · V1 ${firstS.best.toFixed(3)} · V2 ${firstS.last.toFixed(3)}`;
        } else detail = 'sin serie principal (no se añade al seguimiento)';
        const insS = db.prepare(
          'INSERT INTO status_entries (athlete_id, session_datetime, load_kg, best_velocity_ms, velocity_type, source_series_id) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (const e of an.status) insS.run(dest, sums[0].datetime, e.load, e.velocity, vt, seriesId(e.datetime));
        detail += ` · ${an.status.length} cargas en el estado del deportista`;
      }
      summary.imported.push({ key: sv.key, date: sv.date, exercise: ex, kind, athleteId: dest, detail });

      function insertSeries() {
        const ins = db.prepare(
          `INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime,
             load_kg, rep_count, velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at,
             series_order, source_folder)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        // v2.1: cada repetición se conserva con su orden real y sus mediciones originales (VMP y VMAX en bruto).
        const insRep = db.prepare(
          'INSERT INTO tforce_reps (series_id, rep_number, load_kg, vmp_ms, vmax_ms, mean_propulsive_power_w) VALUES (?, ?, ?, ?, ?, ?)',
        );
        // `sums` está en orden cronológico (las series vienen ordenadas por hora del archivo): ese es el orden de la serie.
        sums.forEach((s, i) => {
          const parsed = valid[i];
          const info = ins.run(
            dest, a.person_id, ex, s.fileName, s.sha256, sv.key, kind, s.datetime, s.load, s.repCount, vt, s.best, s.first, s.last,
            role.get(s.datetime) ?? 'other', now, i + 1, g.folder || null,
          );
          const seriesId = Number(info.lastInsertRowid);
          for (const r of parsed.reps) insRep.run(seriesId, r.number, r.load, r.vmp, r.vmax, r.power);
        });
      }
      function seriesId(datetime: string) {
        const r = db.prepare('SELECT id FROM tforce_series WHERE athlete_id = ? AND series_datetime = ? AND session_key = ?').get(dest, datetime, sv.key) as
          | { id: number }
          | undefined;
        return r?.id ?? null;
      }
    }
    for (const id of postChanged) syncTransferFrom(db, id);
  })();
  store.delete(token);
  return summary;
}
