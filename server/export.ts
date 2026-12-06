/**
 * Exportación de un ciclo a un ZIP recuperable (manifest.json + CSV) y reconstrucción desde ese ZIP.
 * CSV: UTF-8, separador «,», decimales con «.», RFC 4180. Los identificadores permiten reconstruir
 * todas las relaciones (deportista → puntos, parámetros, sesiones, estado y series de origen).
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { DB } from './db.ts';
import { SCHEMA_VERSION } from './db.ts';
import { EXERCISES, isVbtExerciseKey, type ExerciseKey, type TestKey } from '../shared/exercises.ts';
import { effortIndex, statusDifferencePercent, velocityLossPercent } from '../shared/calc.ts';
import { loadVelocityCurve, type LoadVelocityCurve } from '../shared/curve.ts';
import { INTENSITY_PERCENTS, intensityFit, intensityTable, rowRegressionReference, type IntensityFitResult } from '../shared/intensityTable.ts';
import { cmjSessionStats, CMJ_MAX_JUMPS, fatigueReference, recoveryPercent } from '../shared/cmj.ts';

export const EXPORT_FORMAT = 'vbt-cycle-export';
// Los CSV del CMJ son archivos nuevos y opcionales: las exportaciones anteriores se siguen leyendo (misma versión).
export const EXPORT_FORMAT_VERSION = 1;
export const CALC_VERSION = '2026-12-03';

type Row = Record<string, string | number | null>;

function csvCell(v: string | number | null | undefined): string {
  if (v == null) return '';
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(columns: string[], rows: Row[]): string {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}

export function parseCsv(text: string): Record<string, string>[] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(cell), (cell = '');
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell), out.push(row), (row = []), (cell = '');
    } else cell += ch;
  }
  if (cell !== '' || row.length) row.push(cell), out.push(row);
  const [head, ...body] = out;
  return body.filter((r) => r.length > 1 || r[0] !== '').map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

const COLS = {
  athletes: ['athlete_id', 'person_id', 'person_name', 'exercise', 'name', 'velocity_type'],
  test: ['athlete_id', 'test', 'v1rm_ms', 'one_rm_kg', 'source', 'source_detail', 'model', 'a', 'b', 'r2', 'one_rm_estimated_kg', 'equation', 'c',
    'r2_adj'],
  intensities: ['athlete_id', 'test', 'percent', 'velocity_ms', 'load_kg'],
  points: ['point_id', 'athlete_id', 'test', 'position', 'load_kg', 'velocity_ms', 'velocity_type', 'source', 'source_series_id'],
  tracking: [
    'session_id', 'athlete_id', 'position', 'label_or_date', 'session_datetime', 'load_kg', 'v1_ms', 'v2_ms', 'velocity_type',
    'velocity_loss_pct', 'effort_index', 'source', 'source_series_id',
  ],
  status: [
    'entry_id', 'athlete_id', 'session_datetime', 'load_kg', 'best_velocity_ms', 'velocity_type', 'reference_ms', 'difference_pct',
    'no_reference_reason', 'source_series_id',
  ],
  series: [
    'series_id', 'athlete_id', 'person_id', 'exercise', 'file_name', 'file_sha256', 'session_key', 'session_kind', 'series_datetime',
    'load_kg', 'rep_count', 'velocity_type', 'best_velocity_ms', 'first_velocity_ms', 'last_velocity_ms', 'role', 'imported_at',
    'series_order', 'source_folder',
  ],
  reps: ['rep_id', 'series_id', 'rep_number', 'load_kg', 'vmp_ms', 'vmax_ms', 'mean_propulsive_power_w'],
  cmjSessions: [
    'cmj_session_id', 'athlete_id', 'session_date', 'position', 'jump1_cm', 'jump2_cm', 'jump3_cm', 'jump4_cm', 'jump5_cm', 'n_jumps',
    'valid_mean_cm', 'max_cm', 'sd_cm', 'cv_pct', 'invalid_reason',
  ],
  cmjFatigue: [
    'point_id', 'test_id', 'athlete_id', 'test_date', 'test_position', 'point_position', 'time_s', 'height_cm', 'reference_cm',
    'recovery_pct', 'no_reference_reason',
  ],
} as const;

/** Genera el ZIP de exportación de un ciclo. */
export function exportCycle(db: DB, cycleId: number): { fileName: string; data: Uint8Array } {
  const cycle = db
    .prepare('SELECT c.id, c.number, c.name, c.created_at, s.id AS season_id, s.year, s.name AS season_name FROM cycles c JOIN seasons s ON s.id = c.season_id WHERE c.id = ?')
    .get(cycleId) as { id: number; number: number; name: string; created_at: string; season_id: number; year: number; season_name: string } | undefined;
  if (!cycle) throw new Error('Ciclo no encontrado');

  const athletes = db
    .prepare('SELECT a.id, a.person_id, p.name AS person_name, a.exercise, a.name FROM athletes a JOIN persons p ON p.id = a.person_id WHERE a.cycle_id = ? ORDER BY a.exercise, a.id')
    .all(cycleId) as Array<{ id: number; person_id: number; person_name: string; exercise: ExerciseKey; name: string }>;

  const athletesCsv: Row[] = [];
  const tests: Record<TestKey, Row[]> = { pre: [], post: [] };
  const intensities: Row[] = [];
  const points: Row[] = [];
  const tracking: Row[] = [];
  const status: Row[] = [];
  const series: Row[] = [];
  const reps: Row[] = [];
  const cmjSessions: Row[] = [];
  const cmjFatigue: Row[] = [];

  for (const a of athletes) {
    if (!isVbtExerciseKey(a.exercise)) {
      // CMJ: solo datos medidos + resultados calculados con shared/cmj.ts (sin tests carga-velocidad).
      athletesCsv.push({ athlete_id: a.id, person_id: a.person_id, person_name: a.person_name, exercise: a.exercise, name: a.name, velocity_type: null });
      const habitual = (db.prepare('SELECT id, session_date, position FROM cmj_sessions WHERE athlete_id = ? ORDER BY session_date, position, id').all(a.id) as Array<{
        id: number;
        session_date: string;
        position: number;
      }>).map((s) => {
        const heights: (number | null)[] = Array(CMJ_MAX_JUMPS).fill(null);
        for (const j of db.prepare('SELECT jump_number, height_cm FROM cmj_jumps WHERE session_id = ?').all(s.id) as Array<{ jump_number: number; height_cm: number }>)
          heights[j.jump_number - 1] = j.height_cm;
        return { ...s, heights };
      });
      for (const s of habitual) {
        const st = cmjSessionStats(s.heights);
        cmjSessions.push({
          cmj_session_id: s.id,
          athlete_id: a.id,
          session_date: s.session_date,
          position: s.position,
          ...Object.fromEntries(s.heights.map((h, i) => [`jump${i + 1}_cm`, h])),
          n_jumps: st.n,
          valid_mean_cm: st.ok ? st.validMean : null,
          max_cm: st.ok ? st.max : null,
          sd_cm: st.ok ? st.sd : null,
          cv_pct: st.ok ? st.cv : null,
          invalid_reason: st.ok ? null : st.reason,
        });
      }
      const refs = habitual.map((s) => ({ id: s.id, date: s.session_date, position: s.position, heights: s.heights }));
      for (const t of db.prepare('SELECT id, test_date, position FROM cmj_fatigue_tests WHERE athlete_id = ? ORDER BY test_date, position, id').all(a.id) as Array<{
        id: number;
        test_date: string;
        position: number;
      }>) {
        const ref = fatigueReference(t.test_date, refs);
        for (const p of db.prepare('SELECT id, time_s, height_cm, position FROM cmj_fatigue_points WHERE test_id = ? ORDER BY position, id').all(t.id) as Array<{
          id: number;
          time_s: number | null;
          height_cm: number | null;
          position: number;
        }>)
          cmjFatigue.push({
            point_id: p.id,
            test_id: t.id,
            athlete_id: a.id,
            test_date: t.test_date,
            test_position: t.position,
            point_position: p.position,
            time_s: p.time_s,
            height_cm: p.height_cm,
            reference_cm: ref.ok ? ref.height : null,
            recovery_pct: ref.ok ? recoveryPercent(p.height_cm, ref.height) : null,
            no_reference_reason: ref.ok ? null : ref.reason,
          });
      }
      continue;
    }
    const vt = EXERCISES[a.exercise].velocityVariable;
    athletesCsv.push({ athlete_id: a.id, person_id: a.person_id, person_name: a.person_name, exercise: a.exercise, name: a.name, velocity_type: vt });
    const pts = db.prepare('SELECT * FROM test_points WHERE athlete_id = ? ORDER BY test, position, id').all(a.id) as Array<Record<string, number | string | null>>;
    let preFitCtx: { curve: LoadVelocityCurve | null; rowFit: IntensityFitResult | null } | null = null;
    for (const t of ['pre', 'post'] as TestKey[]) {
      const p = db.prepare('SELECT * FROM test_params WHERE athlete_id = ? AND test = ?').get(a.id, t) as
        | { v1rm_ms: number | null; one_rm_kg: number | null; source: string; source_detail: string | null }
        | undefined;
      const tp = pts.filter((x) => x.test === t);
      for (const x of tp)
        points.push({
          point_id: x.id as number,
          athlete_id: a.id,
          test: t,
          position: x.position as number,
          load_kg: x.load_kg as number | null,
          velocity_ms: x.velocity_ms as number | null,
          velocity_type: vt,
          source: x.source as string,
          source_series_id: x.source_series_id as number | null,
        });
      const base: Row = { athlete_id: a.id, test: t, v1rm_ms: p?.v1rm_ms ?? null, one_rm_kg: p?.one_rm_kg ?? null, source: p?.source ?? 'manual', source_detail: p?.source_detail ?? null };
      let curve: LoadVelocityCurve | null = null;
      let rowFit: IntensityFitResult | null = null;
      const testPoints = tp.map((x) => ({ load: x.load_kg as number | null, velocity: x.velocity_ms as number | null }));
      if (EXERCISES[a.exercise].model === 'poly2') {
        // Curva polinómica de 2.º grado: el mismo cálculo que la interfaz (shared/curve.ts).
        curve = loadVelocityCurve(testPoints, p?.v1rm_ms ?? null);
        const sf = curve.fit;
        const rm = curve.oneRM;
        Object.assign(base, {
          model: 'poly2',
          a: sf ? sf.coef[0] : null,
          b: sf ? sf.coef[1] : null,
          c: sf ? sf.coef[2] : null,
          r2: sf ? sf.r2 : null,
          r2_adj: sf ? sf.r2adj : null,
          one_rm_estimated_kg: rm,
          equation: sf ? `${vt} = ${sf.coef[0]} + (${sf.coef[1]}) * carga_kg + (${sf.coef[2]}) * carga_kg^2` : null,
        });
        // Tabla %1RM – velocidad: método único (shared/intensityTable.ts) con el 1RM estimado; no usa la curva.
        for (const r of intensityTable(testPoints, rm).rows)
          intensities.push({ athlete_id: a.id, test: t, percent: r.percent, velocity_ms: r.velocity, load_kg: r.load });
      } else {
        // Remo tumbado: regresión individual VMAX ~ %1RM (2.º grado) con el 1RM medido; a = término independiente,
        // b = coeficiente de %1RM, c = coeficiente de %1RM² (mismo orden de columnas que la curva polinómica).
        rowFit = intensityFit(testPoints, p?.one_rm_kg ?? null);
        const f = rowFit.ok ? rowFit.fit : null;
        Object.assign(base, {
          model: 'row-pct1rm-poly2',
          a: f ? f.c : null,
          b: f ? f.b : null,
          c: f ? f.a : null,
          r2: f ? f.r2 : null,
          one_rm_estimated_kg: null,
          equation: f ? `${vt} = ${f.c} + (${f.b}) * pct1RM + (${f.a}) * pct1RM^2` : null,
        });
        for (const r of intensityTable(testPoints, p?.one_rm_kg ?? null).rows)
          intensities.push({ athlete_id: a.id, test: t, percent: r.percent, velocity_ms: r.velocity, load_kg: r.load });
      }
      tests[t].push(base);
      if (t === 'pre') preFitCtx = { curve, rowFit };
    }
    const ss = db.prepare('SELECT * FROM sessions WHERE athlete_id = ? ORDER BY position, id').all(a.id) as Array<Record<string, number | string | null>>;
    for (const s of ss)
      tracking.push({
        session_id: s.id as number,
        athlete_id: a.id,
        position: s.position as number,
        label_or_date: s.label_or_date as string,
        session_datetime: s.session_datetime as string | null,
        load_kg: s.load_kg as number | null,
        v1_ms: s.v1_ms as number | null,
        v2_ms: s.v2_ms as number | null,
        velocity_type: vt,
        velocity_loss_pct: velocityLossPercent(s.v1_ms as number | null, s.v2_ms as number | null),
        effort_index: effortIndex(s.v1_ms as number | null, s.v2_ms as number | null),
        source: s.source as string,
        source_series_id: s.source_series_id as number | null,
      });
    const st = db.prepare('SELECT * FROM status_entries WHERE athlete_id = ? ORDER BY session_datetime, load_kg').all(a.id) as Array<Record<string, number | string | null>>;
    for (const e of st) {
      const ref =
        EXERCISES[a.exercise].model === 'poly2'
          ? preFitCtx!.curve!.statusReference(e.load_kg as number)
          : rowRegressionReference(preFitCtx!.rowFit!, e.load_kg as number, 'observed');
      status.push({
        entry_id: e.id as number,
        athlete_id: a.id,
        session_datetime: e.session_datetime as string,
        load_kg: e.load_kg as number,
        best_velocity_ms: e.best_velocity_ms as number,
        velocity_type: e.velocity_type as string,
        reference_ms: ref.ok ? ref.velocity : null,
        difference_pct: ref.ok ? statusDifferencePercent(e.best_velocity_ms as number, ref.velocity) : null,
        no_reference_reason: ref.ok ? null : ref.reason,
        source_series_id: e.source_series_id as number | null,
      });
    }
    const sr = db.prepare('SELECT * FROM tforce_series WHERE athlete_id = ? ORDER BY series_datetime').all(a.id) as Array<Record<string, number | string | null>>;
    for (const s of sr) {
      series.push({ ...(s as Row), series_id: s.id as number });
      const rr = db.prepare('SELECT * FROM tforce_reps WHERE series_id = ? ORDER BY rep_number').all(s.id) as Array<Record<string, number | null>>;
      for (const r of rr) reps.push({ ...(r as Row), rep_id: r.id as number });
    }
  }

  const files: Record<string, string> = {
    'athletes.csv': toCsv([...COLS.athletes], athletesCsv),
    'pretest.csv': toCsv([...COLS.test], tests.pre),
    'posttest.csv': toCsv([...COLS.test], tests.post),
    'intensity_table.csv': toCsv([...COLS.intensities], intensities),
    'curve_points.csv': toCsv([...COLS.points], points),
    'tracking.csv': toCsv([...COLS.tracking], tracking),
    'athlete_status.csv': toCsv([...COLS.status], status),
    'loads_velocities.csv': toCsv([...COLS.series], series),
    'repetitions.csv': toCsv([...COLS.reps], reps),
    'cmj_sessions.csv': toCsv([...COLS.cmjSessions], cmjSessions),
    'cmj_fatigue.csv': toCsv([...COLS.cmjFatigue], cmjFatigue),
  };
  const manifest = {
    format: EXPORT_FORMAT,
    format_version: EXPORT_FORMAT_VERSION,
    exported_at: new Date().toISOString(),
    db_schema_version: SCHEMA_VERSION,
    calc_version: CALC_VERSION,
    season: { id: cycle.season_id, year: cycle.year, name: cycle.season_name },
    cycle: { id: cycle.id, number: cycle.number, name: cycle.name, created_at: cycle.created_at },
    csv: { encoding: 'utf-8', separator: ',', decimal: '.', newline: 'CRLF' },
    intensity_percents: [...INTENSITY_PERCENTS],
    formulas: {
      squat: { velocity: 'VMP', model: 'poly2', description: 'Curva individual polinómica de 2.º grado V = a + b·carga + c·carga² (mínimos cuadrados; mínimo 3 cargas distintas). 1RM = carga en la que la curva alcanza la V1RM (rama decreciente). Tabla de intensidades: regresión polinómica de 2.º grado V = a·%1RM² + b·%1RM + c (mínimos cuadrados, %1RM = carga/1RM estimado·100) con los pares del test; carga del X % = X/100 · 1RM.', default_v1rm_ms: EXERCISES.squat.defaultV1rm },
      bench: { velocity: 'VMP', model: 'poly2', description: 'Curva individual polinómica de 2.º grado V = a + b·carga + c·carga² (mínimos cuadrados; mínimo 3 cargas distintas). 1RM = carga en la que la curva alcanza la V1RM (rama decreciente). Tabla de intensidades: regresión polinómica de 2.º grado V = a·%1RM² + b·%1RM + c (mínimos cuadrados, %1RM = carga/1RM estimado·100) con los pares del test; carga del X % = X/100 · 1RM.', default_v1rm_ms: EXERCISES.bench.defaultV1rm },
      row: {
        velocity: 'VMAX',
        model: 'row-pct1rm-poly2',
        description: 'Regresión individual polinómica de 2.º grado VMAX = a·%1RM² + b·%1RM + c (mínimos cuadrados) con %1RM = 100 · carga / 1RM medido y los pares del test (columnas: a = término independiente, b = %1RM, c = %1RM²). La usan la tabla de intensidades, el seguimiento (0–100 % 1RM) y el estado del deportista (solo dentro del rango de %1RM del Pre-test); kg = %/100 · 1RM medido.',
      },
      tracking: 'V1 = repetición más rápida de la 1.ª serie principal; V2 = última repetición de esa serie; %pérdida = (V1 − V2)/V1·100; índice de esfuerzo = V1 · %pérdida.',
      status: 'Diferencia (%) = (velocidad actual − referencia del Pre-test)/referencia · 100, sin extrapolar.',
      repetitions: 'repetitions.csv: una fila por repetición importada de T-Force (hoja SUBIDAS) con VMP y VMAX en bruto; la variable que usa cada ejercicio es la indicada en athletes.csv (velocity_type). Pérdida de velocidad de la repetición = (Vmáx de la serie − V)/Vmáx de la serie · 100.',
      cmj: 'cmj_sessions.csv: registro habitual (3 o 5 saltos, cm). Altura media válida = media de los 3 saltos centrales (con 5 saltos se eliminan el mayor y el menor; con 3, media directa). Altura máxima = mayor salto. SD = desviación típica muestral (n − 1) de los 3 saltos usados; CV (%) = SD / altura media válida · 100. cmj_fatigue.csv: un salto por instante temporal; referencia = altura media válida del último CMJ habitual del mismo día; recuperación (%) = altura / referencia · 100. El CV histórico y el cambio significativo se calculan por persona en la temporada (no se exportan como dato).',
    },
    files: Object.keys(files),
    counts: {
      athletes: athletesCsv.length, points: points.length, tracking: tracking.length, status: status.length, series: series.length, repetitions: reps.length,
      cmj_sessions: cmjSessions.length, cmj_fatigue_points: cmjFatigue.length,
    },
  };
  const zip = zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)), ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])) });
  const fileName = `ciclo-${cycle.year}-${cycle.number}.zip`;
  return { fileName, data: zip };
}

const num = (s: string | undefined) => (s == null || s === '' ? null : Number(s));
const str = (s: string | undefined) => (s == null || s === '' ? null : s);

/**
 * Reconstruye un ciclo exportado en la BD indicada (en la temporada del manifiesto, que se crea si no existe).
 * Devuelve el id del ciclo nuevo. Se usa en la prueba de ida y vuelta.
 */
export function restoreCycle(db: DB, zip: Uint8Array): number {
  const files = unzipSync(zip);
  const manifest = JSON.parse(strFromU8(files['manifest.json']));
  if (manifest.format !== EXPORT_FORMAT || manifest.format_version !== EXPORT_FORMAT_VERSION) throw new Error('Formato de exportación no reconocido');
  const csv = (name: string) => parseCsv(strFromU8(files[name]));

  return db.transaction(() => {
    let season = db.prepare('SELECT id FROM seasons WHERE year = ?').get(manifest.season.year) as { id: number } | undefined;
    if (!season)
      season = { id: Number(db.prepare('INSERT INTO seasons (year, name, created_at) VALUES (?, ?, ?)').run(manifest.season.year, manifest.season.name, new Date().toISOString()).lastInsertRowid) };
    const n = (db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM cycles WHERE season_id = ?').get(season.id) as { n: number }).n;
    const cycleId = Number(
      db.prepare('INSERT INTO cycles (name, created_at, season_id, number) VALUES (?, ?, ?, ?)').run(`Ciclo de entrenamiento ${n}`, manifest.cycle.created_at, season.id, n).lastInsertRowid,
    );
    const athleteMap = new Map<string, number>();
    const personMap = new Map<string, number>();
    for (const a of csv('athletes.csv')) {
      if (!personMap.has(a.person_id))
        personMap.set(a.person_id, Number(db.prepare('INSERT INTO persons (name, created_at) VALUES (?, ?)').run(a.person_name, new Date().toISOString()).lastInsertRowid));
      athleteMap.set(
        a.athlete_id,
        Number(db.prepare('INSERT INTO athletes (cycle_id, exercise, name, person_id) VALUES (?, ?, ?, ?)').run(cycleId, a.exercise, a.name, personMap.get(a.person_id)).lastInsertRowid),
      );
    }
    const seriesMap = new Map<string, number>();
    for (const s of csv('loads_velocities.csv')) {
      const info = db
        .prepare(
          `INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime, load_kg, rep_count,
             velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at, series_order, source_folder)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          athleteMap.get(s.athlete_id), personMap.get(s.person_id), s.exercise, s.file_name, s.file_sha256, s.session_key, s.session_kind, s.series_datetime,
          num(s.load_kg), num(s.rep_count), s.velocity_type, num(s.best_velocity_ms), num(s.first_velocity_ms), num(s.last_velocity_ms), s.role, s.imported_at,
          num(s.series_order), str(s.source_folder),
        );
      seriesMap.set(s.series_id, Number(info.lastInsertRowid));
    }
    // repetitions.csv solo existe en exportaciones v2.1 o posteriores.
    if (files['repetitions.csv'])
      for (const r of csv('repetitions.csv'))
        db.prepare('INSERT INTO tforce_reps (series_id, rep_number, load_kg, vmp_ms, vmax_ms, mean_propulsive_power_w) VALUES (?, ?, ?, ?, ?, ?)').run(
          seriesMap.get(r.series_id), num(r.rep_number), num(r.load_kg), num(r.vmp_ms), num(r.vmax_ms), num(r.mean_propulsive_power_w),
        );
    const sid = (v: string) => (v ? seriesMap.get(v) ?? null : null);
    for (const name of ['pretest.csv', 'posttest.csv'])
      for (const t of csv(name))
        db.prepare('INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg, source, source_detail) VALUES (?, ?, ?, ?, ?, ?)').run(
          athleteMap.get(t.athlete_id), t.test, num(t.v1rm_ms), num(t.one_rm_kg), t.source, str(t.source_detail),
        );
    for (const p of csv('curve_points.csv'))
      db.prepare('INSERT INTO test_points (athlete_id, test, load_kg, velocity_ms, position, source, source_series_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        athleteMap.get(p.athlete_id), p.test, num(p.load_kg), num(p.velocity_ms), num(p.position), p.source, sid(p.source_series_id),
      );
    for (const s of csv('tracking.csv'))
      db.prepare(
        'INSERT INTO sessions (athlete_id, label_or_date, load_kg, v1_ms, v2_ms, position, session_datetime, source, source_series_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(athleteMap.get(s.athlete_id), s.label_or_date, num(s.load_kg), num(s.v1_ms), num(s.v2_ms), num(s.position), str(s.session_datetime), s.source, sid(s.source_series_id));
    for (const e of csv('athlete_status.csv'))
      db.prepare('INSERT INTO status_entries (athlete_id, session_datetime, load_kg, best_velocity_ms, velocity_type, source_series_id) VALUES (?, ?, ?, ?, ?, ?)').run(
        athleteMap.get(e.athlete_id), e.session_datetime, num(e.load_kg), num(e.best_velocity_ms), e.velocity_type, sid(e.source_series_id),
      );
    // CMJ (exportaciones de 2026-12 o posteriores): saltos del registro habitual y puntos de las pruebas de fatiga.
    const now = new Date().toISOString();
    if (files['cmj_sessions.csv'])
      for (const s of csv('cmj_sessions.csv')) {
        const id = Number(
          db.prepare('INSERT INTO cmj_sessions (athlete_id, session_date, position, created_at) VALUES (?, ?, ?, ?)').run(athleteMap.get(s.athlete_id), s.session_date, num(s.position), now)
            .lastInsertRowid,
        );
        for (let j = 1; j <= CMJ_MAX_JUMPS; j++) {
          const h = num(s[`jump${j}_cm`]);
          if (h != null) db.prepare('INSERT INTO cmj_jumps (session_id, jump_number, height_cm) VALUES (?, ?, ?)').run(id, j, h);
        }
      }
    if (files['cmj_fatigue.csv']) {
      const testMap = new Map<string, number>();
      for (const p of csv('cmj_fatigue.csv')) {
        if (!testMap.has(p.test_id))
          testMap.set(
            p.test_id,
            Number(
              db.prepare('INSERT INTO cmj_fatigue_tests (athlete_id, test_date, position, created_at) VALUES (?, ?, ?, ?)').run(athleteMap.get(p.athlete_id), p.test_date, num(p.test_position), now)
                .lastInsertRowid,
            ),
          );
        db.prepare('INSERT INTO cmj_fatigue_points (test_id, time_s, height_cm, position) VALUES (?, ?, ?, ?)').run(testMap.get(p.test_id), num(p.time_s), num(p.height_cm), num(p.point_position));
      }
    }
    return cycleId;
  })();
}
