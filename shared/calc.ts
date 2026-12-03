/**
 * Lógica de cálculo pura compartida (sin dependencias de la interfaz ni del servidor): pares válidos, comparación
 * pre/post, pérdida de velocidad, índice de esfuerzo y diferencia del estado del deportista.
 *  - Curva carga-velocidad (polinómica de 2.º grado) de sentadilla y press de banca: shared/curve.ts.
 *  - Tabla %1RM – velocidad y referencia del remo tumbado (VMAX): shared/intensityTable.ts.
 */

export interface LoadVelocityPoint {
  load: number | null | undefined;
  velocity: number | null | undefined;
}

export interface ValidPoint {
  load: number;
  velocity: number;
}

function isPositiveFinite(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

/** Pares válidos: carga y velocidad numéricas, finitas y positivas. */
export function validPoints(points: LoadVelocityPoint[]): ValidPoint[] {
  return points
    .filter((p) => isPositiveFinite(p.load) && isPositiveFinite(p.velocity))
    .map((p) => ({ load: p.load as number, velocity: p.velocity as number }));
}

/* ======================================================================
 * Comparación pre-test / post-test en las cargas comunes
 * Para cada carga presente en ambos tests: cambio absoluto = V_post − V_pre (m/s)
 * y cambio relativo = (V_post − V_pre) / V_pre · 100 (%).
 * Si una carga aparece varias veces en un mismo test se usa la media de sus velocidades.
 * ====================================================================== */
export interface LoadComparisonRow {
  load: number;
  pre: number;
  post: number;
  diff: number;
  percent: number;
}

/** Tolerancia para considerar iguales dos cargas (kg), por redondeos al escribir decimales. */
const LOAD_EPS = 1e-6;

function meanByLoad(points: ValidPoint[]): Map<number, number> {
  const groups: { load: number; sum: number; n: number }[] = [];
  for (const p of points) {
    const g = groups.find((x) => Math.abs(x.load - p.load) < LOAD_EPS);
    if (g) {
      g.sum += p.velocity;
      g.n++;
    } else groups.push({ load: p.load, sum: p.velocity, n: 1 });
  }
  return new Map(groups.map((g) => [g.load, g.sum / g.n]));
}

export function commonLoadComparison(pre: LoadVelocityPoint[], post: LoadVelocityPoint[]): LoadComparisonRow[] {
  const a = meanByLoad(validPoints(pre));
  const b = meanByLoad(validPoints(post));
  const rows: LoadComparisonRow[] = [];
  for (const [load, vPre] of a) {
    const key = [...b.keys()].find((l) => Math.abs(l - load) < LOAD_EPS);
    if (key === undefined) continue;
    const vPost = b.get(key) as number;
    rows.push({ load, pre: vPre, post: vPost, diff: vPost - vPre, percent: ((vPost - vPre) / vPre) * 100 });
  }
  return rows.sort((x, y) => x.load - y.load);
}

/* ======================================================================
 * Pérdida de velocidad en la serie e Índice de Esfuerzo
 * Rodríguez-Rosell D, Yáñez-García JM, Torres-Torrelo J, Mora-Custodio R, Marques MC,
 * González-Badillo JJ (2018). Effort Index as a Novel Variable for Monitoring the Level of
 * Effort During Resistance Exercises. J Strength Cond Res 32(8):2139-2153.
 *  - %VL = (V 1.ª rep − V rep. más lenta) / V 1.ª rep · 100
 *  - IE  = V 1.ª rep (m/s) · %VL
 * ====================================================================== */
export function velocityLossPercent(first: number | null | undefined, slowest: number | null | undefined): number | null {
  if (!isPositiveFinite(first) || !isPositiveFinite(slowest) || slowest > first) return null;
  return ((first - slowest) / first) * 100;
}

export function effortIndex(first: number | null | undefined, slowest: number | null | undefined): number | null {
  const vl = velocityLossPercent(first, slowest);
  return vl == null ? null : (first as number) * vl;
}

/* ======================================================================
 * Pérdida de velocidad DENTRO DE UNA SERIE, repetición a repetición (v2.1)
 * Misma definición que V1/V2 del seguimiento: la referencia es la repetición MÁS RÁPIDA de esa misma serie.
 *  - %VL de la repetición i = (Vmáx serie − V_i) / Vmáx serie · 100  → la más rápida = 0 %.
 *  - Pérdida de la serie    = %VL de la ÚLTIMA repetición (= (V1 − V2)/V1 del seguimiento).
 *  - Pérdida máxima         = %VL de la repetición más lenta.
 *  - Pérdida por repetición = pérdida de la serie / (nº de repeticiones − 1)  (solo con ≥ 2 repeticiones).
 * Nunca se usa una repetición de otra serie. Velocidades no válidas (vacías, ≤ 0) → sin porcentaje.
 * Si alguna repetición no es válida, la referencia se calcula solo con las válidas y se indica.
 * ====================================================================== */
export interface SeriesVelocityLoss {
  /** Velocidad de la repetición más rápida (referencia); null si ninguna es válida. */
  best: number | null;
  /** Índice (0-based) de la repetición más rápida (la primera si hay empate). */
  bestIndex: number | null;
  /** %VL de cada repetición, en el mismo orden; null si su velocidad o la referencia no son válidas. */
  losses: (number | null)[];
  /** %VL de la última repetición. */
  seriesLoss: number | null;
  /** %VL de la repetición más lenta. */
  maxLoss: number | null;
  /** Pérdida de la serie / (n − 1). */
  lossPerRep: number | null;
  /** Nº de repeticiones con velocidad no válida. */
  invalidCount: number;
}

export function seriesVelocityLoss(velocities: (number | null | undefined)[]): SeriesVelocityLoss {
  let best: number | null = null;
  let bestIndex: number | null = null;
  velocities.forEach((v, i) => {
    if (isPositiveFinite(v) && (best == null || v > best)) {
      best = v;
      bestIndex = i;
    }
  });
  const ref = best as number | null;
  const losses = velocities.map((v) => (ref != null && isPositiveFinite(v) ? ((ref - v) / ref) * 100 : null));
  const valid = losses.filter((x): x is number => x != null);
  const n = velocities.length;
  const seriesLoss = n > 0 ? losses[n - 1] : null;
  return {
    best: ref,
    bestIndex,
    losses,
    seriesLoss,
    maxLoss: valid.length ? Math.max(...valid) : null,
    lossPerRep: seriesLoss != null && n >= 2 ? seriesLoss / (n - 1) : null,
    invalidCount: velocities.filter((v) => !isPositiveFinite(v)).length,
  };
}

/* ======================================================================
 * Estado del deportista: ¿cómo llega hoy respecto a su nivel inicial (Pre-test del ciclo)?
 *   Diferencia (%) = (Velocidad actual − Velocidad de referencia) / Velocidad de referencia × 100
 * Referencia (sin extrapolar):
 *  - Sentadilla y press de banca: curva polinómica del Pre-test (shared/curve.ts), solo dentro del rango de cargas del Pre-test.
 *  - Remo tumbado: regresión individual VMAX ~ %1RM del Pre-test (shared/intensityTable.ts), solo dentro de su rango de %1RM.
 * Indica cuánto más rápido o más lento se movió la carga; no es una medida absoluta de preparación física.
 * ====================================================================== */
export type StatusReference = { ok: true; velocity: number } | { ok: false; reason: string };

/** Diferencia porcentual respecto a la referencia. null si algún valor no es válido. */
export function statusDifferencePercent(current: number | null | undefined, reference: number | null | undefined): number | null {
  if (!isPositiveFinite(current) || !isPositiveFinite(reference)) return null;
  return ((current - reference) / reference) * 100;
}
