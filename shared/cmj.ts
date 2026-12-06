/**
 * CMJ (SALTO CON CONTRAMOVIMIENTO) · cálculos únicos que usan la interfaz, la exportación y el Análisis científico.
 *
 * Registro habitual (una sesión = 3 o 5 saltos, altura en cm; solo se admiten 3 o 5 saltos):
 *  - Altura media válida: con 5 saltos se elimina el mayor y el menor valor y se promedian los 3 restantes;
 *    con 3 saltos, media directa de los 3.
 *  - Altura máxima: mayor valor registrado en la sesión (de todos los saltos).
 *  - SD: desviación típica MUESTRAL (n − 1) de los 3 saltos usados para la altura media válida (shared/stats.ts).
 *  - CV (%) = SD / altura media válida × 100 (CV intrasujeto de la sesión).
 * Historial (misma persona, solo la temporada actual, en orden cronológico; incluye la sesión evaluada):
 *  - Media histórica = media de las alturas medias válidas de las sesiones hasta la evaluada (incluida).
 *  - CV histórico = media de los CV de esas sesiones. Se recalcula solo al añadir o modificar sesiones.
 *  - Diferencia (%) = (altura media válida actual − media histórica) / media histórica × 100.
 *  - Cambio significativo (mínimo 2 sesiones válidas):
 *      subida  > 2 × CV histórico → verde    («Cambio claramente relevante»)
 *      |dif.|  > 1 × CV histórico → amarillo («Cambio probablemente real»; todas las bajadas significativas)
 *      en otro caso               → sin resaltar («Variación normal»)
 * CMJ-fatiga (1 salto por instante temporal; tiempos configurables, 5/10/15 s por defecto; sin media ni variabilidad):
 *  - Referencia = altura media válida del ÚLTIMO CMJ habitual registrado el mismo día.
 *  - Recuperación (%) = altura medida / referencia × 100.
 * Un valor que no se puede calcular se devuelve como null o con su motivo (nunca 0).
 */
import { describe } from './stats.ts';

/** Nº de saltos admitidos en un registro habitual. */
export const CMJ_ALLOWED_JUMPS = [3, 5] as const;
/** Máximo de saltos por registro habitual. */
export const CMJ_MAX_JUMPS = 5;
/** Tiempos por defecto de la prueba CMJ-fatiga (s). */
export const DEFAULT_FATIGUE_TIMES = [5, 10, 15] as const;
/** Mínimo de sesiones válidas en el historial para valorar el cambio. */
export const CMJ_MIN_HISTORY = 2;

const isPos = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

export type CmjSessionStats =
  | {
      ok: true;
      /** Nº de saltos registrados (3 o 5). */
      n: number;
      /** Saltos usados para la altura media válida (3). */
      used: number[];
      /** Saltos eliminados (mayor y menor) cuando hay 5. */
      removed: number[];
      validMean: number;
      max: number;
      sd: number;
      cv: number | null;
    }
  | { ok: false; n: number; reason: string };

/** Estadísticos de una sesión de registro habitual. Las alturas vacías se ignoran; las no positivas invalidan la sesión. */
export function cmjSessionStats(heights: (number | null | undefined)[]): CmjSessionStats {
  const filled = heights.filter((h): h is number => h != null);
  const n = filled.length;
  if (filled.some((h) => !isPos(h))) return { ok: false, n, reason: 'hay alturas no válidas (deben ser números mayores que 0)' };
  if (!(CMJ_ALLOWED_JUMPS as readonly number[]).includes(n))
    return { ok: false, n, reason: n === 0 ? 'sin saltos registrados' : `se necesitan 3 o 5 saltos (hay ${n})` };
  let used = [...filled];
  let removed: number[] = [];
  if (n === 5) {
    const sorted = [...filled].sort((a, b) => a - b);
    removed = [sorted[0], sorted[4]];
    used = sorted.slice(1, 4);
  }
  const d = describe(used);
  // Con 3 valores siempre hay media y SD; el CV de describe() es SD / media de los 3 usados = SD / altura media válida.
  return { ok: true, n, used, removed, validMean: d.mean as number, max: Math.max(...filled), sd: d.sd as number, cv: d.cv };
}

export type CmjChangeLevel = 'green' | 'yellow' | 'none' | 'insufficient';

export const CMJ_CHANGE_LABEL: Record<CmjChangeLevel, string> = {
  green: 'Cambio claramente relevante',
  yellow: 'Cambio probablemente real',
  none: 'Variación normal',
  insufficient: `Historial insuficiente (mínimo ${CMJ_MIN_HISTORY} sesiones)`,
};

export interface CmjHistoryInput {
  /** Identificador de la sesión (para recuperar el resultado). */
  id: number;
  heights: (number | null | undefined)[];
}

export interface CmjHistoryRow {
  id: number;
  stats: CmjSessionStats;
  /** Nº de sesiones válidas del historial hasta esta (incluida). */
  historyCount: number;
  histMean: number | null;
  histCv: number | null;
  diffPct: number | null;
  level: CmjChangeLevel | null;
}

/** Valora una diferencia (%) frente al CV histórico. */
export function cmjChangeLevel(diffPct: number, histCv: number): CmjChangeLevel {
  const a = Math.abs(diffPct);
  if (diffPct > 0 && a > 2 * histCv) return 'green';
  if (a > histCv) return 'yellow';
  return 'none';
}

/**
 * Historial acumulado: `sessions` deben venir YA en orden cronológico y limitadas a la misma persona y temporada.
 * Las sesiones no válidas no entran en el historial (y no reciben valoración).
 */
export function cmjHistory(sessions: CmjHistoryInput[]): CmjHistoryRow[] {
  const means: number[] = [];
  const cvs: number[] = [];
  return sessions.map((s) => {
    const stats = cmjSessionStats(s.heights);
    if (!stats.ok) return { id: s.id, stats, historyCount: means.length, histMean: null, histCv: null, diffPct: null, level: null };
    means.push(stats.validMean);
    if (stats.cv != null) cvs.push(stats.cv);
    const histMean = means.reduce((t, x) => t + x, 0) / means.length;
    const histCv = cvs.length ? cvs.reduce((t, x) => t + x, 0) / cvs.length : null;
    const diffPct = ((stats.validMean - histMean) / histMean) * 100;
    const level: CmjChangeLevel = means.length < CMJ_MIN_HISTORY || histCv == null ? 'insufficient' : cmjChangeLevel(diffPct, histCv);
    return { id: s.id, stats, historyCount: means.length, histMean, histCv, diffPct, level };
  });
}

/* ============================== CMJ-fatiga ============================== */

export interface CmjHabitualRef {
  id: number;
  date: string;
  position: number;
  heights: (number | null | undefined)[];
}

export type FatigueReference = { ok: true; height: number; sessionId: number } | { ok: false; reason: string };

/** Referencia de la prueba de fatiga: altura media válida del último CMJ habitual del mismo día (mayor posición). */
export function fatigueReference(date: string | null | undefined, habitual: CmjHabitualRef[]): FatigueReference {
  if (!date) return { ok: false, reason: 'la prueba no tiene fecha' };
  const sameDay = habitual.filter((h) => h.date === date).sort((a, b) => b.position - a.position || b.id - a.id);
  if (sameDay.length === 0) return { ok: false, reason: 'no hay CMJ habitual registrado ese día' };
  const last = sameDay[0];
  const st = cmjSessionStats(last.heights);
  if (!st.ok) return { ok: false, reason: `el último CMJ habitual del día no es válido (${st.reason})` };
  return { ok: true, height: st.validMean, sessionId: last.id };
}

/** Recuperación (%) = altura / referencia × 100. null si algún valor no es válido. */
export function recoveryPercent(height: number | null | undefined, reference: number | null | undefined): number | null {
  if (!isPos(height) || !isPos(reference)) return null;
  return (height / reference) * 100;
}
