/**
 * ANÁLISIS CIENTÍFICO (v2.1): construcción de observaciones a partir de los datos reales almacenados.
 *
 * Un análisis = un ejercicio (nunca se mezclan ejercicios) + un NIVEL de observación + variable X + variable Y + filtros.
 * Niveles (no hay agregaciones implícitas entre niveles):
 *  - Repetición: cada repetición importada de T-Force.
 *  - Serie:      cada serie importada de T-Force con repeticiones individuales.
 *  - Sesión:     cada fila del seguimiento (importada o manual).
 * Solo se ofrecen variables que existen en ese nivel. Un valor que no existe o no se puede calcular es «ausente»
 * (nunca 0) y la observación se descarta con su motivo. No se eliminan valores extremos ni se modifican datos.
 * La velocidad es SIEMPRE la del ejercicio (VMP en sentadilla y banca, VMAX en remo).
 *
 * Definiciones:
 *  - %1RM = 100 · carga / 1RM del Pre-test del mismo ciclo y ejercicio (estimado con la curva del modelo seleccionado en sentadilla y banca,
 *    medido en el remo). Ausente si ese 1RM no existe.
 *  - Pérdida de velocidad de la repetición (%) = (Vmáx de su serie − V) / Vmáx de su serie · 100.
 *  - Velocidad de la serie = la de su repetición más rápida.
 *  - Pérdida de velocidad de la serie (%) = la de su última repetición (= (V1 − V2)/V1 del seguimiento).
 *  - Pérdida de velocidad por repetición (%/rep) = pérdida de la serie / (nº de repeticiones − 1).
 *  - Sesión: V1, V2, pérdida (%) = (V1 − V2)/V1 · 100 e índice de esfuerzo = V1 · pérdida, como en el seguimiento.
 *    Nº de series = archivos T-Force importados de esa sesión (incluye aproximaciones); nº de repeticiones = su suma.
 */
import { effortIndex, seriesVelocityLoss, velocityLossPercent } from './calc.ts';

export type Source = 'manual' | 'tforce' | 'transfer';

export interface AnalysisRepRow {
  rep_id: number;
  series_id: number;
  rep_number: number;
  load_kg: number;
  velocity_ms: number | null;
  power_w: number | null;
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
export interface AnalysisData {
  exercise: 'squat' | 'bench' | 'row';
  velocity_type: 'VMP' | 'VMAX';
  athletes: AnalysisAthleteRow[];
  series: AnalysisSeriesRow[];
  reps: AnalysisRepRow[];
  sessions: AnalysisSessionRow[];
}

export type Level = 'rep' | 'series' | 'session';
export const LEVEL_LABEL: Record<Level, string> = { rep: 'Repetición', series: 'Serie', session: 'Sesión' };

/** Valor de una variable: número, o ausente con el motivo. */
export type Val = number | { missing: string };

export interface Observation {
  id: string;
  athlete: AnalysisAthleteRow;
  /** Fecha local «AAAA-MM-DD» si se conoce. */
  date: string | null;
  kind: 'pre' | 'post' | 'training';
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
  /** Variable secundaria (potencia). */
  secondary?: boolean;
}

/** Variables disponibles por nivel (orden de prioridad: carga, velocidad, pérdida, volumen, otras). */
export const VARIABLES: VariableDef[] = [
  { key: 'load', label: 'Carga externa', unit: 'kg', levels: ['rep', 'series', 'session'] },
  { key: 'pct1rm', label: 'Carga relativa (%1RM)', unit: '%', levels: ['rep', 'series', 'session'] },
  { key: 'velocity', label: '{vt} de la repetición', unit: 'm/s', levels: ['rep'] },
  { key: 'series_velocity', label: '{vt} de la serie (repetición más rápida)', unit: 'm/s', levels: ['series'] },
  { key: 'v1', label: 'V1 · {vt} rep. más rápida de la serie principal', unit: 'm/s', levels: ['session'] },
  { key: 'v2', label: 'V2 · {vt} última rep. de la serie principal', unit: 'm/s', levels: ['session'] },
  { key: 'vl_rep', label: 'Pérdida de velocidad de la repetición', unit: '%', levels: ['rep'] },
  { key: 'vl_series', label: 'Pérdida de velocidad de la serie', unit: '%', levels: ['series'] },
  { key: 'vl_per_rep', label: 'Pérdida de velocidad por repetición', unit: '%/rep', levels: ['series'] },
  { key: 'vl_session', label: 'Pérdida de velocidad (V1 − V2)/V1', unit: '%', levels: ['session'] },
  { key: 'effort_index', label: 'Índice de esfuerzo', unit: '', levels: ['session'] },
  { key: 'rep_number', label: 'Nº de repetición', unit: '', levels: ['rep'] },
  { key: 'rep_count', label: 'Nº de repeticiones de la serie', unit: '', levels: ['series'] },
  { key: 'series_order', label: 'Orden de la serie en la sesión', unit: '', levels: ['series'] },
  { key: 'n_series', label: 'Nº de series de la sesión', unit: '', levels: ['session'] },
  { key: 'n_reps', label: 'Nº total de repeticiones de la sesión', unit: '', levels: ['session'] },
  { key: 'power', label: 'Potencia media propulsiva', unit: 'W', levels: ['rep'], secondary: true },
  { key: 'date', label: 'Fecha', unit: '', levels: ['rep', 'series', 'session'], isDate: true },
];

export function variableLabel(v: VariableDef, vt: string) {
  return v.label.replace('{vt}', vt) + (v.unit ? ` (${v.unit})` : '');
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

/** Construye todas las observaciones de un nivel (sin filtrar). */
export function buildObservations(data: AnalysisData, level: Level): Observation[] {
  const ath = new Map(data.athletes.map((a) => [a.athlete_id, a]));
  const repsBySeries = new Map<number, AnalysisRepRow[]>();
  for (const r of data.reps) repsBySeries.set(r.series_id, [...(repsBySeries.get(r.series_id) ?? []), r]);
  for (const list of repsBySeries.values()) list.sort((x, y) => x.rep_number - y.rep_number);
  const out: Observation[] = [];

  if (level === 'rep' || level === 'series') {
    for (const s of data.series) {
      const a = ath.get(s.athlete_id);
      if (!a) continue;
      const reps = repsBySeries.get(s.series_id) ?? [];
      const date = s.series_datetime.slice(0, 10);
      const vl = seriesVelocityLoss(reps.map((r) => r.velocity_ms));
      const where = `${a.person_name} · ${a.cycle_name} · ${date.split('-').reverse().join('/')} ${s.series_datetime.slice(11, 16)} · serie ${s.series_order ?? '?'} (${s.load_kg} kg)`;
      if (level === 'series') {
        const noReps = 'serie sin repeticiones individuales (importada antes de la v2.1)';
        out.push({
          id: `s${s.series_id}`,
          athlete: a,
          date,
          kind: s.session_kind,
          origin: where,
          values: {
            load: num(s.load_kg, 'carga no disponible'),
            pct1rm: pct1rm(s.load_kg, a),
            series_velocity: reps.length ? num(vl.best, 'sin velocidades válidas en la serie') : { missing: noReps },
            vl_series: reps.length ? num(vl.seriesLoss, 'pérdida no calculable (velocidad de referencia o de la última repetición no válida)') : { missing: noReps },
            vl_per_rep: reps.length ? num(vl.lossPerRep, 'pérdida por repetición no calculable (se necesitan ≥ 2 repeticiones válidas)') : { missing: noReps },
            rep_count: num(reps.length || s.rep_count, 'nº de repeticiones desconocido'),
            series_order: num(s.series_order, 'orden de la serie desconocido'),
            date: dateVal(date),
          },
        });
      } else {
        reps.forEach((r, i) =>
          out.push({
            id: `r${r.rep_id}`,
            athlete: a,
            date,
            kind: s.session_kind,
            origin: `${where} · rep. ${r.rep_number}`,
            values: {
              load: num(r.load_kg, 'carga no disponible'),
              pct1rm: pct1rm(r.load_kg, a),
              velocity: pos(r.velocity_ms) ? r.velocity_ms : { missing: `${data.velocity_type} no válida en la repetición` },
              vl_rep: num(vl.losses[i], 'pérdida no calculable (velocidad no válida)'),
              rep_number: r.rep_number,
              power: pos(r.power_w) ? r.power_w : { missing: 'potencia no disponible en el archivo' },
              date: dateVal(date),
            },
          }),
        );
      }
    }
    return out;
  }

  // Nivel sesión: filas del seguimiento (importadas y manuales).
  const seriesByKey = new Map<string, AnalysisSeriesRow[]>();
  for (const s of data.series) {
    const k = `${s.athlete_id}|${s.session_key}`;
    seriesByKey.set(k, [...(seriesByKey.get(k) ?? []), s]);
  }
  for (const s of data.sessions) {
    const a = ath.get(s.athlete_id);
    if (!a) continue;
    const date = sessionDate(s);
    const ss = s.source === 'tforce' && s.session_key ? seriesByKey.get(`${s.athlete_id}|${s.session_key}`) ?? [] : null;
    const manual = 'sesión manual: sin series importadas';
    out.push({
      id: `ses${s.session_id}`,
      athlete: a,
      date,
      kind: 'training',
      origin: `${a.person_name} · ${a.cycle_name} · ${s.label_or_date || 'sesión sin fecha'}${s.source === 'tforce' ? ' (T-Force)' : ' (manual)'}`,
      values: {
        load: pos(s.load_kg) ? s.load_kg : { missing: 'carga no registrada' },
        pct1rm: pct1rm(s.load_kg, a),
        v1: pos(s.v1_ms) ? s.v1_ms : { missing: 'V1 no registrada' },
        v2: pos(s.v2_ms) ? s.v2_ms : { missing: 'V2 no registrada' },
        vl_session: num(velocityLossPercent(s.v1_ms, s.v2_ms), 'pérdida no calculable (V1 o V2 ausente o V2 > V1)'),
        effort_index: num(effortIndex(s.v1_ms, s.v2_ms), 'índice no calculable (V1 o V2 ausente o V2 > V1)'),
        n_series: ss ? ss.length : { missing: manual },
        n_reps: ss ? ss.reduce((t, x) => t + x.rep_count, 0) : { missing: manual },
        date: dateVal(date),
      },
    });
  }
  return out;
}

export interface AnalysisFilters {
  seasonIds: number[] | null;
  cycleIds: number[] | null;
  personIds: number[] | null;
  kinds: ('pre' | 'post' | 'training')[] | null;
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
    if (f.kinds && !f.kinds.includes(o.kind)) continue;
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
