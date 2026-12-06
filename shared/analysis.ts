/**
 * ANÁLISIS CIENTÍFICO: construcción de observaciones a partir de los datos reales almacenados.
 *
 * Un análisis = un ejercicio (nunca se mezclan ejercicios) + un NIVEL de observación + variables + filtros.
 * Solo se analizan sesiones de ENTRENAMIENTO: el Pre-test y el Post-test no entran en ningún nivel.
 *
 * Niveles VBT (una observación por sesión de entrenamiento y deportista):
 *  - Sesión:           todas las series de la sesión (aproximaciones + series efectivas).
 *  - Todas las series: solo las series efectivas (las tres series principales: rol «main-first»/«main»).
 *  - Serie 1 / 2 / 3:  la 1.ª, 2.ª o 3.ª serie efectiva en orden cronológico.
 * Niveles CMJ:
 *  - Registro habitual: una observación por sesión (3 o 5 saltos).
 *  - Registro fatiga:   una observación por instante temporal de cada prueba (1 salto por tiempo).
 *
 * Un valor que no existe o no se puede calcular es «ausente» (nunca 0) y la observación se descarta con su motivo.
 * No se eliminan valores extremos ni se modifican datos. La velocidad es SIEMPRE la del ejercicio (VMP en sentadilla
 * y banca, VMAX en remo).
 *
 * Definiciones:
 *  - Velocidad media (m/s) = Σ velocidades de las repeticiones del nivel / nº de esas repeticiones (repeticiones con
 *    velocidad válida). Solo se calcula aquí (no se guarda).
 *  - Intensidad media (%RM) = Σ %RM de cada repetición / nº de repeticiones, con %RM = 100 · carga / 1RM del Pre-test
 *    del mismo ciclo y ejercicio (curva polinómica individual en sentadilla y banca; 1RM medido en el remo).
 *  - Nº de sesión = orden cronológico de las sesiones de entrenamiento del deportista dentro de su ciclo (empieza en 1).
 *    En CMJ se numeran por separado los registros habituales y las pruebas de fatiga.
 *  - Pérdida de velocidad de la serie (%) = la de su última repetición respecto a la más rápida (shared/calc.ts).
 *  - Sesión: V1, V2, pérdida (V1 − V2)/V1 e índice de esfuerzo, como en el seguimiento.
 *  - CMJ: shared/cmj.ts (altura media válida, máxima, CV intrasujeto, diferencia con la media histórica, recuperación).
 */
import { effortIndex, seriesVelocityLoss, velocityLossPercent } from './calc.ts';
import { cmjHistory, cmjSessionStats, fatigueReference, recoveryPercent, CMJ_MIN_HISTORY, type CmjHistoryRow } from './cmj.ts';
import type { ExerciseKey, ExerciseKind } from './exercises.ts';

export type Source = 'manual' | 'tforce' | 'transfer';

export interface AnalysisRepRow {
  rep_id: number;
  series_id: number;
  rep_number: number;
  load_kg: number;
  velocity_ms: number | null;
}
export interface AnalysisSeriesRow {
  series_id: number;
  athlete_id: number;
  session_key: string;
  session_kind: 'pre' | 'post' | 'training';
  series_datetime: string;
  series_order: number | null;
  load_kg: number;
  rep_count: number;
  role: string;
  file_name: string;
}
export interface AnalysisSessionRow {
  session_id: number;
  athlete_id: number;
  label_or_date: string;
  session_datetime: string | null;
  load_kg: number | null;
  v1_ms: number | null;
  v2_ms: number | null;
  source: Source;
  session_key: string | null;
}
export interface AnalysisAthleteRow {
  athlete_id: number;
  person_id: number;
  person_name: string;
  cycle_id: number;
  cycle_name: string;
  season_id: number;
  season_name: string;
  one_rm_pre_kg: number | null;
  one_rm_source: string | null;
}
export interface AnalysisCmjSessionRow {
  session_id: number;
  athlete_id: number;
  session_date: string;
  position: number;
  /** Alturas de los saltos 1–5 (cm); null = salto no registrado. */
  heights: (number | null)[];
}
export interface AnalysisCmjFatigueRow {
  test_id: number;
  athlete_id: number;
  test_date: string;
  position: number;
  points: { time_s: number | null; height_cm: number | null }[];
}
export interface AnalysisData {
  exercise: ExerciseKey;
  /** Variable de velocidad del ejercicio VBT; null en el CMJ. */
  velocity_type: 'VMP' | 'VMAX' | null;
  /** Deportistas del ejercicio, en orden de temporada, ciclo y nombre. */
  athletes: AnalysisAthleteRow[];
  series: AnalysisSeriesRow[];
  reps: AnalysisRepRow[];
  sessions: AnalysisSessionRow[];
  cmj_sessions: AnalysisCmjSessionRow[];
  cmj_fatigue: AnalysisCmjFatigueRow[];
}

export type Level = 'session' | 'all_series' | 'series1' | 'series2' | 'series3' | 'cmj_habitual' | 'cmj_fatigue';
export const LEVEL_LABEL: Record<Level, string> = {
  session: 'Sesión',
  all_series: 'Todas las series',
  series1: 'Serie 1',
  series2: 'Serie 2',
  series3: 'Serie 3',
  cmj_habitual: 'Registro habitual',
  cmj_fatigue: 'Registro fatiga',
};
/** Niveles disponibles según el tipo de ejercicio. */
export const LEVELS_BY_KIND: Record<ExerciseKind, Level[]> = {
  vbt: ['session', 'all_series', 'series1', 'series2', 'series3'],
  jump: ['cmj_habitual', 'cmj_fatigue'],
};

/** Valor de una variable: número, o ausente con el motivo. */
export type Val = number | { missing: string };

export interface Observation {
  id: string;
  athlete: AnalysisAthleteRow;
  /** Fecha local «AAAA-MM-DD» si se conoce (para el filtro de fechas). */
  date: string | null;
  /** Descripción de la procedencia para el tooltip. */
  origin: string;
  values: Record<string, Val>;
}

export interface VariableDef {
  key: string;
  /** Etiqueta; «{vt}» se sustituye por VMP o VMAX. */
  label: string;
  unit: string;
  levels: Level[];
  /** Variable de fecha (días desde 1970-01-01): se formatea como fecha. */
  isDate?: boolean;
  /**
   * Eje en el que se ofrece: 'x' = solo como variable X (Nº de sesión, fecha, tiempo; son también las que agrupan la
   * media grupal), 'y' = solo como variable Y. Sin indicar = en ambos ejes.
   */
  axis?: 'x' | 'y';
}

const VBT_LEVELS: Level[] = LEVELS_BY_KIND.vbt;
const SERIES_K: Level[] = ['series1', 'series2', 'series3'];

/** Variables disponibles por nivel (orden de prioridad). La potencia se sigue guardando, pero no se analiza. */
export const VARIABLES: VariableDef[] = [
  { key: 'session_number', label: 'Nº de sesión', unit: '', levels: [...VBT_LEVELS, 'cmj_habitual', 'cmj_fatigue'], axis: 'x' },
  { key: 'time_s', label: 'Tiempo', unit: 's', levels: ['cmj_fatigue'], axis: 'x' },
  { key: 'date', label: 'Fecha', unit: '', levels: ['cmj_habitual', 'cmj_fatigue'], isDate: true, axis: 'x' },
  { key: 'mean_velocity', label: 'Velocidad media · {vt}', unit: 'm/s', levels: VBT_LEVELS },
  { key: 'mean_intensity', label: 'Intensidad media', unit: '%RM', levels: VBT_LEVELS },
  { key: 'load', label: 'Carga de las series efectivas', unit: 'kg', levels: VBT_LEVELS },
  { key: 'pct1rm', label: 'Carga relativa de las series efectivas', unit: '%1RM', levels: VBT_LEVELS },
  { key: 'series_velocity', label: '{vt} de la serie (repetición más rápida)', unit: 'm/s', levels: SERIES_K },
  { key: 'v1', label: 'V1 · {vt} rep. más rápida de la serie principal', unit: 'm/s', levels: ['session'] },
  { key: 'v2', label: 'V2 · {vt} última rep. de la serie principal', unit: 'm/s', levels: ['session'] },
  { key: 'vl_series', label: 'Pérdida de velocidad de la serie', unit: '%', levels: SERIES_K },
  { key: 'vl_per_rep', label: 'Pérdida de velocidad por repetición', unit: '%/rep', levels: SERIES_K },
  { key: 'vl_session', label: 'Pérdida de velocidad (V1 − V2)/V1', unit: '%', levels: ['session'] },
  { key: 'effort_index', label: 'Índice de esfuerzo', unit: '', levels: ['session'] },
  { key: 'n_reps', label: 'Nº de repeticiones', unit: '', levels: VBT_LEVELS },
  { key: 'n_series', label: 'Nº de series de la sesión', unit: '', levels: ['session'] },
  { key: 'valid_mean', label: 'Altura media válida', unit: 'cm', levels: ['cmj_habitual'], axis: 'y' },
  { key: 'max_height', label: 'Altura máxima', unit: 'cm', levels: ['cmj_habitual'], axis: 'y' },
  { key: 'cv_intra', label: 'CV intrasujeto', unit: '%', levels: ['cmj_habitual'], axis: 'y' },
  { key: 'diff_hist', label: 'Diferencia respecto a la media histórica', unit: '%', levels: ['cmj_habitual'], axis: 'y' },
  { key: 'height', label: 'Altura', unit: 'cm', levels: ['cmj_fatigue'], axis: 'y' },
  { key: 'recovery', label: 'Recuperación', unit: '%', levels: ['cmj_fatigue'], axis: 'y' },
];

export function variableLabel(v: VariableDef, vt: string | null) {
  return v.label.replace('{vt}', vt ?? '') + (v.unit ? ` (${v.unit})` : '');
}

/** Variables de un nivel para un eje. */
export function variablesFor(level: Level, axis: 'x' | 'y'): VariableDef[] {
  return VARIABLES.filter((v) => v.levels.includes(level) && v.axis !== (axis === 'x' ? 'y' : 'x'));
}

/** Variables que agrupan la media grupal (eje X de la evolución): Nº de sesión, tiempo, fecha. */
export function groupingVariables(level: Level): VariableDef[] {
  return VARIABLES.filter((v) => v.levels.includes(level) && v.axis === 'x');
}

const pos = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;
const num = (x: number | null | undefined, why: string): Val => (typeof x === 'number' && Number.isFinite(x) ? x : { missing: why });

/** «AAAA-MM-DD» → días desde 1970-01-01 (UTC, sin husos). */
export function dayNumber(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}
export function dayToDate(day: number): string {
  const d = new Date(day * 86400000);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}
const shortDate = (date: string) => date.split('-').reverse().join('/');

/** Fecha de una sesión manual: session_datetime o etiqueta «dd/mm/aaaa». null si no se puede saber con seguridad. */
function sessionDate(s: AnalysisSessionRow): string | null {
  if (s.session_datetime) return s.session_datetime.slice(0, 10);
  const m = s.label_or_date.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [, d, mo, y] = m;
  const dd = Number(d), mm = Number(mo);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function pct1rm(load: number | null | undefined, a: AnalysisAthleteRow): Val {
  if (!pos(load)) return { missing: 'carga no disponible' };
  if (!pos(a.one_rm_pre_kg)) return { missing: '%1RM no calculable: el Pre-test de ese ciclo no tiene 1RM' };
  return (100 * load) / a.one_rm_pre_kg;
}

const dateVal = (date: string | null): Val => (date ? dayNumber(date) : { missing: 'fecha desconocida' });

/* ============================== VBT ============================== */

/** Una sesión de entrenamiento: fila del seguimiento y/o sesión T-Force (series de la misma session_key). */
interface TrainingUnit {
  athlete: AnalysisAthleteRow;
  row: AnalysisSessionRow | null;
  /** Todas las series de la sesión en orden cronológico; null si es una sesión manual (sin series). */
  series: AnalysisSeriesRow[] | null;
  /** Fecha y hora para ordenar (null si no se conoce). */
  when: string | null;
  /** Orden de registro (desempate). */
  order: number;
  number: number | null;
}

const isMain = (s: AnalysisSeriesRow) => s.role === 'main-first' || s.role === 'main';
const byTime = (a: AnalysisSeriesRow, b: AnalysisSeriesRow) => a.series_datetime.localeCompare(b.series_datetime) || a.series_id - b.series_id;

/** Sesiones de entrenamiento de cada deportista, numeradas por orden cronológico dentro de su ciclo. */
function trainingUnits(data: AnalysisData, ath: Map<number, AnalysisAthleteRow>): TrainingUnit[] {
  const seriesByKey = new Map<string, AnalysisSeriesRow[]>();
  for (const s of data.series) {
    if (s.session_kind !== 'training') continue;
    const k = `${s.athlete_id}|${s.session_key}`;
    seriesByKey.set(k, [...(seriesByKey.get(k) ?? []), s]);
  }
  for (const list of seriesByKey.values()) list.sort(byTime);
  const units: TrainingUnit[] = [];
  const used = new Set<string>();
  data.sessions.forEach((s, i) => {
    const a = ath.get(s.athlete_id);
    if (!a) return;
    const k = s.source === 'tforce' && s.session_key ? `${s.athlete_id}|${s.session_key}` : null;
    const series = k ? seriesByKey.get(k) ?? [] : null;
    if (k) used.add(k);
    const d = sessionDate(s);
    const when = s.session_datetime ?? series?.[0]?.series_datetime ?? (d ? `${d}T00:00:00` : null);
    units.push({ athlete: a, row: s, series, when, order: i, number: null });
  });
  // Sesiones T-Force de entrenamiento sin fila en el seguimiento (importadas sin serie principal).
  let extra = data.sessions.length;
  for (const [k, series] of seriesByKey) {
    if (used.has(k)) continue;
    const a = ath.get(series[0].athlete_id);
    if (!a) continue;
    units.push({ athlete: a, row: null, series, when: series[0].series_datetime, order: extra++, number: null });
  }
  const byAthlete = new Map<number, TrainingUnit[]>();
  for (const u of units) if (u.when) byAthlete.set(u.athlete.athlete_id, [...(byAthlete.get(u.athlete.athlete_id) ?? []), u]);
  for (const list of byAthlete.values()) {
    list.sort((x, y) => (x.when as string).localeCompare(y.when as string) || x.order - y.order);
    list.forEach((u, i) => (u.number = i + 1));
  }
  return units;
}

function vbtObservation(u: TrainingUnit, level: Level, data: AnalysisData, repsBySeries: Map<number, AnalysisRepRow[]>): Observation {
  const a = u.athlete;
  const vt = data.velocity_type ?? '';
  const date = u.when ? u.when.slice(0, 10) : null;
  const main = (u.series ?? []).filter(isMain).sort(byTime);
  const k = level === 'series1' ? 1 : level === 'series2' ? 2 : level === 'series3' ? 3 : 0;

  // Series del nivel (o motivo por el que no existen).
  let levelSeries: AnalysisSeriesRow[] = [];
  let noSeries: string | null = null;
  if (!u.series) noSeries = 'sesión manual: sin series ni repeticiones registradas';
  else if (level === 'session') levelSeries = u.series;
  else if (main.length === 0) noSeries = 'sesión sin series efectivas (serie principal) identificadas';
  else if (level === 'all_series') levelSeries = main;
  else if (main.length < k) noSeries = `la sesión no tiene serie ${k}`;
  else levelSeries = [main[k - 1]];

  const repsOf = (s: AnalysisSeriesRow) => repsBySeries.get(s.series_id) ?? [];
  const reps = levelSeries.flatMap(repsOf);
  const noReps = levelSeries.some((s) => repsOf(s).length === 0)
    ? 'alguna serie del nivel no tiene repeticiones individuales (importada antes de la v2.1)'
    : null;

  let meanVelocity: Val;
  let meanIntensity: Val;
  if (noSeries) meanVelocity = meanIntensity = { missing: noSeries };
  else if (noReps) meanVelocity = meanIntensity = { missing: noReps };
  else {
    const vs = reps.map((r) => r.velocity_ms).filter(pos);
    meanVelocity = vs.length ? vs.reduce((t, v) => t + v, 0) / vs.length : { missing: `sin ${vt} válidas en las repeticiones` };
    meanIntensity = pos(a.one_rm_pre_kg)
      ? reps.reduce((t, r) => t + (100 * r.load_kg) / (a.one_rm_pre_kg as number), 0) / reps.length
      : { missing: '%RM no calculable: el Pre-test de ese ciclo no tiene 1RM' };
  }
  const nReps: Val = noSeries ? { missing: noSeries } : levelSeries.reduce((t, s) => t + (repsOf(s).length || s.rep_count), 0);

  // Carga de las series efectivas.
  let load: Val;
  if (level === 'session') {
    if (u.row && pos(u.row.load_kg)) load = u.row.load_kg;
    else if (main.length) load = main[0].load_kg;
    else load = { missing: u.row ? 'carga no registrada' : 'sesión sin serie principal' };
  } else load = noSeries ? { missing: noSeries } : levelSeries[0].load_kg;

  const values: Record<string, Val> = {
    session_number: u.number ?? { missing: 'sesión sin fecha conocida: no se puede numerar' },
    mean_velocity: meanVelocity,
    mean_intensity: meanIntensity,
    load,
    pct1rm: typeof load === 'number' ? pct1rm(load, a) : load,
    n_reps: nReps,
  };
  if (level === 'session') {
    const noRow = 'sesión sin serie principal (no figura en el seguimiento)';
    const r = u.row;
    values.v1 = r ? (pos(r.v1_ms) ? r.v1_ms : { missing: 'V1 no registrada' }) : { missing: noRow };
    values.v2 = r ? (pos(r.v2_ms) ? r.v2_ms : { missing: 'V2 no registrada' }) : { missing: noRow };
    values.vl_session = r ? num(velocityLossPercent(r.v1_ms, r.v2_ms), 'pérdida no calculable (V1 o V2 ausente o V2 > V1)') : { missing: noRow };
    values.effort_index = r ? num(effortIndex(r.v1_ms, r.v2_ms), 'índice no calculable (V1 o V2 ausente o V2 > V1)') : { missing: noRow };
    values.n_series = u.series ? u.series.length : { missing: 'sesión manual: sin series importadas' };
  } else if (k) {
    if (noSeries) values.series_velocity = values.vl_series = values.vl_per_rep = { missing: noSeries };
    else if (noReps) values.series_velocity = values.vl_series = values.vl_per_rep = { missing: noReps };
    else {
      const vl = seriesVelocityLoss(reps.map((r) => r.velocity_ms));
      values.series_velocity = num(vl.best, 'sin velocidades válidas en la serie');
      values.vl_series = num(vl.seriesLoss, 'pérdida no calculable (velocidad de referencia o de la última repetición no válida)');
      values.vl_per_rep = num(vl.lossPerRep, 'pérdida por repetición no calculable (se necesitan ≥ 2 repeticiones válidas)');
    }
  }
  const when = date ? shortDate(date) : u.row?.label_or_date || 'sin fecha';
  return {
    id: `${level}:${u.row ? `ses${u.row.session_id}` : `key${u.series?.[0]?.series_id}`}`,
    athlete: a,
    date,
    origin: `${a.person_name} · ${a.cycle_name} · sesión ${u.number ?? '?'} (${when})${u.row?.source === 'manual' ? ' · manual' : ''} · ${LEVEL_LABEL[level]}`,
    values,
  };
}

/* ============================== CMJ ============================== */

/** Numeración por deportista (orden por fecha y orden de registro). */
function numberBy<T extends { athlete_id: number; position: number }>(rows: T[], date: (r: T) => string, id: (r: T) => number): Map<number, number> {
  const out = new Map<number, number>();
  const groups = new Map<number, T[]>();
  for (const r of rows) groups.set(r.athlete_id, [...(groups.get(r.athlete_id) ?? []), r]);
  for (const list of groups.values()) {
    list.sort((a, b) => date(a).localeCompare(date(b)) || a.position - b.position || id(a) - id(b));
    list.forEach((r, i) => out.set(id(r), i + 1));
  }
  return out;
}

/** Historial CMJ de cada persona en cada temporada (orden cronológico; desempate por ciclo y orden de registro). */
function cmjHistoryById(data: AnalysisData, ath: Map<number, AnalysisAthleteRow>): Map<number, CmjHistoryRow> {
  const athIndex = new Map(data.athletes.map((a, i) => [a.athlete_id, i]));
  const groups = new Map<string, AnalysisCmjSessionRow[]>();
  for (const s of data.cmj_sessions) {
    const a = ath.get(s.athlete_id);
    if (!a) continue;
    const k = `${a.person_id}|${a.season_id}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  const out = new Map<number, CmjHistoryRow>();
  for (const list of groups.values()) {
    list.sort(
      (x, y) =>
        x.session_date.localeCompare(y.session_date) ||
        (athIndex.get(x.athlete_id) ?? 0) - (athIndex.get(y.athlete_id) ?? 0) ||
        x.position - y.position ||
        x.session_id - y.session_id,
    );
    for (const r of cmjHistory(list.map((s) => ({ id: s.session_id, heights: s.heights })))) out.set(r.id, r);
  }
  return out;
}

/** Construye todas las observaciones de un nivel (sin filtrar). */
export function buildObservations(data: AnalysisData, level: Level): Observation[] {
  const ath = new Map(data.athletes.map((a) => [a.athlete_id, a]));

  if (level === 'cmj_habitual') {
    const numbers = numberBy(data.cmj_sessions, (s) => s.session_date, (s) => s.session_id);
    const hist = cmjHistoryById(data, ath);
    const out: Observation[] = [];
    for (const s of data.cmj_sessions) {
      const a = ath.get(s.athlete_id);
      if (!a) continue;
      const h = hist.get(s.session_id)!;
      const st = h.stats;
      const bad = st.ok ? null : `registro no válido: ${st.reason}`;
      const n = numbers.get(s.session_id)!;
      out.push({
        id: `cmj${s.session_id}`,
        athlete: a,
        date: s.session_date,
        origin: `${a.person_name} · ${a.cycle_name} · registro ${n} (${shortDate(s.session_date)})`,
        values: {
          session_number: n,
          date: dateVal(s.session_date),
          valid_mean: st.ok ? st.validMean : { missing: bad! },
          max_height: st.ok ? st.max : { missing: bad! },
          cv_intra: st.ok ? num(st.cv, 'CV no calculable') : { missing: bad! },
          diff_hist: !st.ok
            ? { missing: bad! }
            : h.historyCount < CMJ_MIN_HISTORY
              ? { missing: `historial insuficiente (mínimo ${CMJ_MIN_HISTORY} sesiones válidas en la temporada)` }
              : num(h.diffPct, 'diferencia no calculable'),
        },
      });
    }
    return out;
  }

  if (level === 'cmj_fatigue') {
    const numbers = numberBy(data.cmj_fatigue, (t) => t.test_date, (t) => t.test_id);
    const habitual = new Map<number, { id: number; date: string; position: number; heights: (number | null)[] }[]>();
    for (const s of data.cmj_sessions)
      habitual.set(s.athlete_id, [...(habitual.get(s.athlete_id) ?? []), { id: s.session_id, date: s.session_date, position: s.position, heights: s.heights }]);
    const out: Observation[] = [];
    for (const t of data.cmj_fatigue) {
      const a = ath.get(t.athlete_id);
      if (!a) continue;
      const ref = fatigueReference(t.test_date, habitual.get(t.athlete_id) ?? []);
      const n = numbers.get(t.test_id)!;
      t.points.forEach((p, i) => {
        out.push({
          id: `fat${t.test_id}_${i}`,
          athlete: a,
          date: t.test_date,
          origin: `${a.person_name} · ${a.cycle_name} · prueba de fatiga ${n} (${shortDate(t.test_date)}) · ${p.time_s ?? '?'} s`,
          values: {
            session_number: n,
            date: dateVal(t.test_date),
            time_s: typeof p.time_s === 'number' && Number.isFinite(p.time_s) && p.time_s >= 0 ? p.time_s : { missing: 'tiempo no registrado' },
            height: pos(p.height_cm) ? p.height_cm : { missing: 'altura no registrada' },
            recovery: !ref.ok
              ? { missing: `recuperación no calculable: ${ref.reason}` }
              : num(recoveryPercent(p.height_cm, ref.height), 'recuperación no calculable (altura no registrada)'),
          },
        });
      });
    }
    return out;
  }

  // Niveles VBT: solo sesiones de entrenamiento.
  const repsBySeries = new Map<number, AnalysisRepRow[]>();
  for (const r of data.reps) repsBySeries.set(r.series_id, [...(repsBySeries.get(r.series_id) ?? []), r]);
  for (const list of repsBySeries.values()) list.sort((x, y) => x.rep_number - y.rep_number);
  return trainingUnits(data, ath).map((u) => vbtObservation(u, level, data, repsBySeries));
}

export interface AnalysisFilters {
  seasonIds: number[] | null;
  cycleIds: number[] | null;
  personIds: number[] | null;
  from: string | null;
  to: string | null;
}

export interface Dataset {
  obs: Observation[];
  xs: number[];
  ys: number[];
  /** Observaciones del conjunto filtrado descartadas, agrupadas por motivo. */
  discarded: { reason: string; count: number }[];
  /** Observaciones que cumplían los filtros (antes de exigir pares completos). */
  candidates: number;
}

/** Aplica filtros y exige pares completos X–Y. */
export function selectPairs(all: Observation[], x: string, y: string, f: AnalysisFilters, labels: Record<string, string>): Dataset {
  const discarded = new Map<string, number>();
  const add = (r: string) => discarded.set(r, (discarded.get(r) ?? 0) + 1);
  const dateFilter = f.from != null || f.to != null;
  const obs: Observation[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  let candidates = 0;
  for (const o of all) {
    if (f.seasonIds && !f.seasonIds.includes(o.athlete.season_id)) continue;
    if (f.cycleIds && !f.cycleIds.includes(o.athlete.cycle_id)) continue;
    if (f.personIds && !f.personIds.includes(o.athlete.person_id)) continue;
    candidates++;
    if (dateFilter) {
      if (!o.date) {
        add('sin fecha conocida (hay un filtro de fechas)');
        continue;
      }
      if ((f.from && o.date < f.from) || (f.to && o.date > f.to)) {
        candidates--;
        continue;
      }
    }
    const vx = o.values[x];
    const vy = o.values[y];
    if (vx == null || typeof vx !== 'number') {
      add(`${labels[x] ?? x}: ${vx && typeof vx === 'object' ? vx.missing : 'no disponible'}`);
      continue;
    }
    if (vy == null || typeof vy !== 'number') {
      add(`${labels[y] ?? y}: ${vy && typeof vy === 'object' ? vy.missing : 'no disponible'}`);
      continue;
    }
    obs.push(o);
    xs.push(vx);
    ys.push(vy);
  }
  return { obs, xs, ys, candidates, discarded: [...discarded.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count) };
}
