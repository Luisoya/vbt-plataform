/**
 * Cliente de la API REST con guardado automático.
 * Las ediciones se agrupan por clave (fila/campo) y se envían con un pequeño retardo.
 * Toda lectura espera antes a que se envíen los cambios pendientes, para no leer datos antiguos.
 */

export type Source = 'manual' | 'tforce' | 'transfer';
export interface PointDTO { id: number; test: 'pre' | 'post'; load_kg: number | null; velocity_ms: number | null; position: number; source: Source }
export interface SessionDTO {
  id: number;
  label_or_date: string;
  load_kg: number | null;
  /** V1: velocidad de la repetición más rápida de la serie principal. */
  v1_ms: number | null;
  /** V2: velocidad de la última repetición (orden real) de esa serie. */
  v2_ms: number | null;
  position: number;
  session_datetime: string | null;
  source: Source;
}
export interface StatusEntryDTO { id: number; session_datetime: string; load_kg: number; best_velocity_ms: number; velocity_type: 'VMP' | 'VMAX' }
export interface TestDTO {
  points: PointDTO[];
  v1rm_ms: number | null;
  one_rm_kg: number | null;
  source: Source;
  source_detail: Record<string, unknown> | null;
}
export interface AthleteDTO {
  id: number;
  cycle_id: number;
  person_id: number;
  exercise: 'squat' | 'bench' | 'row' | 'cmj';
  name: string;
  tests: { pre: TestDTO; post: TestDTO };
  sessions: SessionDTO[];
  status: StatusEntryDTO[];
}
export interface SeasonDTO { id: number; year: number; name: string; created_at: string; cycle_count?: number; cycles?: CycleDTO[] }
export interface CycleDTO {
  id: number;
  name: string;
  number: number;
  created_at: string;
  season_id: number;
  athlete_count?: number;
  counts?: Record<string, number>;
  season?: SeasonDTO;
}
export interface PersonDTO { id: number; name: string }
export interface SeasonDeleteSummaryDTO {
  season: SeasonDTO;
  cycles: number;
  athletes: number;
  records: DeleteRecordsDTO;
}
export interface DeleteSummaryDTO {
  cycle: { id: number; name: string; number: number };
  season: SeasonDTO;
  athletes: number;
  records: DeleteRecordsDTO;
}
export interface DeleteRecordsDTO {
  test_points: number;
  sessions: number;
  status_entries: number;
  imported_series: number;
  cmj_sessions: number;
  cmj_fatigue_tests: number;
}

/* ---------- CMJ ---------- */
export interface CmjSessionDTO { id: number; session_date: string; position: number; heights: (number | null)[] }
export interface CmjHistoryDTO extends CmjSessionDTO { athlete_id: number; cycle_id: number; cycle_name: string; cycle_number: number }
export interface CmjFatiguePointDTO { id: number; time_s: number | null; height_cm: number | null; position: number }
export interface CmjFatigueTestDTO { id: number; test_date: string; position: number; points: CmjFatiguePointDTO[] }
export interface CmjDataDTO {
  athlete_id: number;
  person_id: number;
  cycle: { id: number; name: string; number: number };
  season: { id: number; name: string };
  sessions: CmjSessionDTO[];
  /** Registros habituales de la misma persona en la temporada (todos sus ciclos), en orden cronológico. */
  history: CmjHistoryDTO[];
  fatigue: CmjFatigueTestDTO[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

type ErrorListener = (msg: string | null) => void;
const errorListeners = new Set<ErrorListener>();
export function onSaveError(fn: ErrorListener) {
  errorListeners.add(fn);
  return () => void errorListeners.delete(fn);
}
function reportError(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  errorListeners.forEach((fn) => fn(`No se pudo guardar: ${msg}`));
}

async function request<T>(method: string, url: string, body?: unknown, keepalive = false): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    keepalive,
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    let body: Record<string, unknown> = {};
    try {
      body = await res.json();
      msg = (body.error as string) ?? msg;
    } catch { /* sin cuerpo */ }
    throw new ApiError(res.status, msg, body);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

interface Pending { method: string; url: string; body: Record<string, unknown>; timer: ReturnType<typeof setTimeout> | null }
const pending = new Map<string, Pending>();
const inflight = new Set<Promise<unknown>>();

function track<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  p.then(
    () => inflight.delete(p),
    () => inflight.delete(p),
  );
  return p;
}

function run(key: string, keepalive = false) {
  const e = pending.get(key);
  if (!e) return;
  pending.delete(key);
  if (e.timer) clearTimeout(e.timer);
  track(request(e.method, e.url, e.body, keepalive)).catch(reportError);
}

/** Programa un guardado (PATCH/PUT) combinando campos con la misma clave. */
export function queueSave(key: string, method: 'PATCH' | 'PUT', url: string, fields: Record<string, unknown>, delay = 300) {
  const cur = pending.get(key);
  if (cur?.timer) clearTimeout(cur.timer);
  const entry: Pending = { method, url, body: { ...(cur?.body ?? {}), ...fields }, timer: null };
  entry.timer = setTimeout(() => run(key), delay);
  pending.set(key, entry);
}

/** Envía todos los cambios pendientes y espera a que terminen. */
export async function flush() {
  for (const k of [...pending.keys()]) run(k);
  await Promise.allSettled([...inflight]);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    for (const k of [...pending.keys()]) run(k, true);
  });
}

async function get<T>(url: string) {
  await flush();
  return request<T>('GET', url);
}
async function mutate<T>(method: string, url: string, body?: unknown) {
  await flush();
  try {
    return await track(request<T>(method, url, body));
  } catch (err) {
    reportError(err);
    throw err;
  }
}

/** Petición que no muestra el aviso global de guardado (los errores los gestiona quien llama). */
async function call<T>(method: string, url: string, body?: unknown) {
  await flush();
  return track(request<T>(method, url, body));
}

export const api = {
  seasons: () => get<SeasonDTO[]>('/api/seasons'),
  createSeason: (year?: number) => mutate<SeasonDTO>('POST', '/api/seasons', year != null ? { year } : {}),
  season: (id: number) => get<SeasonDTO>(`/api/seasons/${id}`),
  seasonDeleteSummary: (id: number) => get<SeasonDeleteSummaryDTO>(`/api/seasons/${id}/delete-summary`),
  renameSeason: (id: number, name: string) => mutate<SeasonDTO>('PATCH', `/api/seasons/${id}`, { name }),
  renameCycle: (id: number, name: string) => mutate<CycleDTO>('PATCH', `/api/cycles/${id}`, { name }),
  deleteSeason: (id: number, year: number) => mutate<unknown>('DELETE', `/api/seasons/${id}`, { confirm_season_id: id, confirm_year: year }),
  createCycle: (seasonId: number) => mutate<CycleDTO>('POST', `/api/seasons/${seasonId}/cycles`),
  cycle: (id: number) => get<CycleDTO>(`/api/cycles/${id}`),
  deleteSummary: (id: number) => get<DeleteSummaryDTO>(`/api/cycles/${id}/delete-summary`),
  deleteCycle: (id: number, seasonId: number) => mutate<unknown>('DELETE', `/api/cycles/${id}`, { confirm_cycle_id: id, confirm_season_id: seasonId }),
  exportUrl: (id: number) => `/api/cycles/${id}/export`,

  persons: () => get<PersonDTO[]>('/api/persons'),
  athletes: (cycleId: number, ex: string) => get<{ id: number; name: string }[]>(`/api/cycles/${cycleId}/exercises/${ex}/athletes`),
  /** Alta: { person_id } (persona existente) o { name, new_person? }. Un 409 con candidatas se gestiona en la página. */
  createAthlete: (cycleId: number, ex: string, body: { person_id?: number; name?: string; new_person?: boolean }) =>
    call<AthleteDTO>('POST', `/api/cycles/${cycleId}/exercises/${ex}/athletes`, body),
  athlete: (cycleId: number, ex: string, id: number) => get<AthleteDTO>(`/api/cycles/${cycleId}/exercises/${ex}/athletes/${id}`),
  deleteAthlete: (id: number) => mutate<void>('DELETE', `/api/athletes/${id}`),

  addPoint: (athleteId: number, test: string) =>
    mutate<PointDTO>('POST', `/api/athletes/${athleteId}/tests/${test}/points`, { load_kg: null, velocity_ms: null }),
  savePoint: (athleteId: number, pointId: number, fields: { load_kg?: number | null; velocity_ms?: number | null }) =>
    queueSave(`point:${pointId}`, 'PATCH', `/api/athletes/${athleteId}/points/${pointId}`, fields),
  deletePoint: (athleteId: number, pointId: number) => mutate<void>('DELETE', `/api/athletes/${athleteId}/points/${pointId}`),
  saveV1rm: (athleteId: number, test: string, v1rm_ms: number | null) =>
    queueSave(`params:${athleteId}:${test}`, 'PUT', `/api/athletes/${athleteId}/tests/${test}/params`, { v1rm_ms }),
  saveOneRm: (athleteId: number, test: string, one_rm_kg: number | null) =>
    queueSave(`params:${athleteId}:${test}`, 'PUT', `/api/athletes/${athleteId}/tests/${test}/params`, { one_rm_kg }),

  addSession: (athleteId: number, label_or_date: string) =>
    mutate<SessionDTO>('POST', `/api/athletes/${athleteId}/sessions`, { label_or_date, load_kg: null, v1_ms: null, v2_ms: null }),
  saveSession: (
    athleteId: number,
    sessionId: number,
    fields: { label_or_date?: string; load_kg?: number | null; v1_ms?: number | null; v2_ms?: number | null },
  ) => queueSave(`session:${sessionId}`, 'PATCH', `/api/athletes/${athleteId}/sessions/${sessionId}`, fields),
  deleteSession: (athleteId: number, sessionId: number) => mutate<void>('DELETE', `/api/athletes/${athleteId}/sessions/${sessionId}`),
  sessionDetail: (athleteId: number, sessionId: number) => get<SessionDetailDTO>(`/api/athletes/${athleteId}/sessions/${sessionId}/detail`),
  cmj: (athleteId: number) => get<CmjDataDTO>(`/api/athletes/${athleteId}/cmj`),
  addCmjSession: (athleteId: number, session_date: string) => mutate<CmjSessionDTO>('POST', `/api/athletes/${athleteId}/cmj/sessions`, { session_date }),
  saveCmjSession: (athleteId: number, sessionId: number, fields: { session_date?: string; heights?: (number | null)[] }) =>
    queueSave(`cmj:${sessionId}`, 'PATCH', `/api/athletes/${athleteId}/cmj/sessions/${sessionId}`, fields),
  deleteCmjSession: (athleteId: number, sessionId: number) => mutate<void>('DELETE', `/api/athletes/${athleteId}/cmj/sessions/${sessionId}`),
  addFatigueTest: (athleteId: number, test_date: string, times: number[]) =>
    mutate<CmjFatigueTestDTO>('POST', `/api/athletes/${athleteId}/cmj/fatigue`, { test_date, times }),
  saveFatigueTest: (athleteId: number, testId: number, test_date: string) =>
    queueSave(`fatigue:${testId}`, 'PATCH', `/api/athletes/${athleteId}/cmj/fatigue/${testId}`, { test_date }),
  deleteFatigueTest: (athleteId: number, testId: number) => mutate<void>('DELETE', `/api/athletes/${athleteId}/cmj/fatigue/${testId}`),
  addFatiguePoint: (athleteId: number, testId: number, time_s: number | null) =>
    mutate<CmjFatiguePointDTO>('POST', `/api/athletes/${athleteId}/cmj/fatigue/${testId}/points`, { time_s }),
  saveFatiguePoint: (athleteId: number, pointId: number, fields: { time_s?: number | null; height_cm?: number | null }) =>
    queueSave(`fatigue-point:${pointId}`, 'PATCH', `/api/athletes/${athleteId}/cmj/fatigue-points/${pointId}`, fields),
  deleteFatiguePoint: (athleteId: number, pointId: number) => mutate<void>('DELETE', `/api/athletes/${athleteId}/cmj/fatigue-points/${pointId}`),

  analysisData: (exercise: string) => get<AnalysisDataDTO>(`/api/analysis/data?exercise=${encodeURIComponent(exercise)}`),

  /** Importación T-Force: sube el ZIP y devuelve la vista previa (no guarda nada). */
  importPreview: async (athleteId: number, file: File) => {
    await flush();
    const res = await fetch(`/api/athletes/${athleteId}/tforce/preview`, { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, body.error ?? `${res.status}`, body);
    return body as ImportPreview;
  },
  importRefresh: (athleteId: number, token: string, decisions: ImportDecisions) =>
    call<ImportPreview>('POST', `/api/athletes/${athleteId}/tforce/preview/${token}`, decisions),
  importConfirm: (athleteId: number, token: string, decisions: ImportDecisions) =>
    call<ImportSummary>('POST', `/api/athletes/${athleteId}/tforce/confirm/${token}`, decisions),
};

/* ---------- Detalle de sesión (v2.1) ---------- */
export interface RepDTO { rep_number: number; load_kg: number; velocity_ms: number | null }
export interface SeriesDetailDTO {
  id: number;
  series_order: number;
  series_datetime: string;
  file_name: string;
  source_folder: string | null;
  load_kg: number;
  rep_count: number;
  /** 'main-first' | 'main' | 'other' | 'curve' | 'excluded' */
  role: string;
  session_kind: 'pre' | 'post' | 'training';
  has_reps: boolean;
  reps: RepDTO[];
}
export interface SessionDetailDTO {
  session_id: number;
  velocity_type: 'VMP' | 'VMAX';
  has_detail: boolean;
  reason: string | null;
  order_uncertain: boolean;
  series: SeriesDetailDTO[];
}

/* ---------- Análisis científico (v2.1): tipos compartidos con el cálculo ---------- */
export type { AnalysisData as AnalysisDataDTO, AnalysisAthleteRow, AnalysisRepRow, AnalysisSeriesRow, AnalysisSessionRow } from '../../shared/analysis.ts';
import type { AnalysisData as AnalysisDataDTO } from '../../shared/analysis.ts';

/* ---------- Tipos de la importación T-Force (espejo de server/importer.ts) ---------- */
export type SessionKind = 'pre' | 'post' | 'training';
export interface ImportSeriesView {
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
export interface ImportSessionView {
  key: string;
  folder: string;
  date: string;
  exerciseRaw: string;
  exercise: 'squat' | 'bench' | 'row' | null;
  velocityType: 'VMP' | 'VMAX' | null;
  destAthleteId: number | null;
  willCreateAthlete: boolean;
  classification: 'test' | 'training' | 'unknown' | null;
  reasons: string[];
  suggestedKind: SessionKind | null;
  allowedKinds: SessionKind[];
  confirmations: string[];
  blocked: string | null;
  alreadyImported: boolean;
  series: ImportSeriesView[];
  test: { curve: { load: number; velocity: number; datetime: string }[]; excluded: string[]; peakLoad: number } | null;
  training: {
    candidates: { load: number; series: string[] }[];
    ambiguous: boolean;
    message: string | null;
    proposal: { load: number; series: string[] } | null;
    v1: number | null;
    v2: number | null;
    firstSeries: string | null;
  } | null;
  status: { load: number; velocity: number; datetime: string }[];
  oneRmSuggestion: number | null;
}
export interface ImportPreview {
  token: string;
  personName: string;
  fileAthletes: string[];
  personCheck: { ok: boolean; needsConfirm: boolean; message: string | null };
  unknownExercises: string[];
  sessions: ImportSessionView[];
  issues: { path: string; level: 'error' | 'warning'; message: string }[];
  ignored: string[];
  totals: { sessions: number; series: number };
}
export interface ImportDecisions {
  personConfirmed?: boolean;
  exerciseAliases?: Record<string, 'squat' | 'bench' | 'row'>;
  sessions?: Record<string, { action: 'import' | 'skip'; kind?: SessionKind; mainSeries?: string[]; oneRm?: number | null }>;
}
export interface ImportSummary {
  imported: { key: string; date: string; exercise: 'squat' | 'bench' | 'row'; kind: SessionKind; athleteId: number; detail: string }[];
  skipped: { key: string; date: string; reason: string }[];
}
