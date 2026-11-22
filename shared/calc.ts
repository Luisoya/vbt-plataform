/**
 * Lógica de cálculo pura de la relación carga-velocidad individual.
 * Sin dependencias de la interfaz ni del servidor.
 *
 * Criterios (González-Badillo y Sánchez-Medina):
 *  - Regresión lineal individual por mínimos cuadrados: V = a + b · Carga(kg), con b < 0.
 *  - R² = 1 − SSres / SStot.
 *  - 1RM estimado = carga a la que la recta alcanza la velocidad del 1RM: 1RM = (V1RM − a) / b.
 *  - Velocidad en un X % 1RM = a + b · (X/100 · 1RM); carga equivalente = X/100 · 1RM.
 *  Estos criterios son los de SENTADILLA y PRESS DE BANCA (VMP). El remo tumbado (VMAX) tiene su propia
 *  ecuación fija más abajo; nunca se mezclan.
 */

export interface LoadVelocityPoint {
  load: number | null | undefined;
  velocity: number | null | undefined;
}

export interface ValidPoint {
  load: number;
  velocity: number;
}

export type FitFailure = 'insufficient-points' | 'equal-loads';

export interface FitOk {
  ok: true;
  /** Nº de pares válidos utilizados. */
  n: number;
  /** Ordenada en el origen (m/s). */
  a: number;
  /** Pendiente (m/s por kg). */
  b: number;
  /** Coeficiente de determinación; null si SStot = 0 (todas las velocidades iguales). */
  r2: number | null;
  points: ValidPoint[];
}

export interface FitFail {
  ok: false;
  n: number;
  reason: FitFailure;
  points: ValidPoint[];
}

export type FitResult = FitOk | FitFail;

/** Mínimo de pares para calcular la recta. */
export const MIN_POINTS = 2;
/** Por debajo de este nº de cargas se avisa de «estimación poco robusta». */
export const ROBUST_POINTS = 4;
/** Porcentajes de la tabla de intensidades. */
export const PERCENTS = [40, 45, 50, 55, 60, 65, 70, 75, 80] as const;

function isPositiveFinite(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

/** Pares válidos: carga y velocidad numéricas, finitas y positivas. */
export function validPoints(points: LoadVelocityPoint[]): ValidPoint[] {
  return points
    .filter((p) => isPositiveFinite(p.load) && isPositiveFinite(p.velocity))
    .map((p) => ({ load: p.load as number, velocity: p.velocity as number }));
}

/** Ajuste lineal por mínimos cuadrados V = a + b · Carga. */
export function linearFit(points: LoadVelocityPoint[]): FitResult {
  const p = validPoints(points);
  const n = p.length;
  if (n < MIN_POINTS) return { ok: false, n, reason: 'insufficient-points', points: p };

  const mx = p.reduce((s, r) => s + r.load, 0) / n;
  const my = p.reduce((s, r) => s + r.velocity, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (const r of p) {
    sxy += (r.load - mx) * (r.velocity - my);
    sxx += (r.load - mx) ** 2;
    syy += (r.velocity - my) ** 2;
  }
  if (sxx === 0) return { ok: false, n, reason: 'equal-loads', points: p };

  const b = sxy / sxx;
  const a = my - b * mx;
  const ssRes = p.reduce((s, r) => s + (r.velocity - (a + b * r.load)) ** 2, 0);
  const r2 = syy === 0 ? null : 1 - ssRes / syy;
  return { ok: true, n, a, b, r2, points: p };
}

/** La recta es válida para estimar cargas solo si existe y su pendiente es negativa. */
export function isValidCurve(fit: FitResult): fit is FitOk {
  return fit.ok && fit.b < 0;
}

/** Velocidad predicha por la recta para una carga. */
export function velocityAtLoad(fit: FitOk, load: number): number {
  return fit.a + fit.b * load;
}

/**
 * 1RM estimado = (V1RM − a) / b.
 * Devuelve null si la recta no es válida (no existe o b ≥ 0), si V1RM está vacío o no es positivo,
 * o si el resultado no es una carga positiva (V1RM ≥ a).
 */
export function estimateOneRM(fit: FitResult, v1rm: number | null | undefined): number | null {
  if (!isValidCurve(fit)) return null;
  if (!isPositiveFinite(v1rm)) return null;
  const load = (v1rm - fit.a) / fit.b;
  return Number.isFinite(load) && load > 0 ? load : null;
}

export interface PercentRow {
  percent: number;
  /** Velocidad sobre la recta individual (m/s). */
  velocity: number;
  /** Carga equivalente (kg). */
  load: number;
}

/** Tabla 40–80 % 1RM en pasos del 5 %. Vacía si no hay recta válida o 1RM. */
export function percentTable(fit: FitResult, oneRM: number | null): PercentRow[] {
  if (!isValidCurve(fit) || oneRM == null || !(oneRM > 0)) return [];
  return PERCENTS.map((percent) => {
    const load = (percent / 100) * oneRM;
    return { percent, load, velocity: velocityAtLoad(fit, load) };
  });
}

/** Velocidad de referencia del pre-test para una carga: a_pre + b_pre · carga. */
export function referenceVelocity(preFit: FitResult, load: number | null | undefined): number | null {
  if (!isValidCurve(preFit) || !isPositiveFinite(load)) return null;
  return velocityAtLoad(preFit, load);
}

/** Diferencia = velocidad 1.ª repetición − velocidad de referencia del pre-test para esa carga. */
export function trackingDifference(
  preFit: FitResult,
  load: number | null | undefined,
  firstRepVelocity: number | null | undefined,
): number | null {
  const ref = referenceVelocity(preFit, load);
  if (ref == null || !isPositiveFinite(firstRepVelocity)) return null;
  return firstRepVelocity - ref;
}

/* =====================================================================================
 * REMO TUMBADO (VMAX) — Ecuación fija y exclusiva
 * Rodríguez-Rosell D, Romero A, Osuna D, Jiménez M (2026). Pendiente de publicación.
 *
 *   PV = 0,00016693 · L² − 0,04524761 · L + 3,60940856
 *
 *  - L  = carga relativa en % 1RM (0–100), NO kilos.
 *  - PV = velocidad máxima (VMAX), m/s.
 *  - Sustituye en el remo a cualquier regresión individual: no se ajusta nada con los datos del deportista.
 *  - Rango válido: 0 < L ≤ 100 (PV entre 0,7539 y 3,6094 m/s). Fuera de él no se extrapola («fuera de rango»).
 *  - Inversa (PV → %1RM): raíz menor de la cuadrática. El mínimo de la parábola (L ≈ 135,5 %) queda fuera del rango.
 *  - kg ↔ %1RM con el 1RM medido del remo del deportista: %1RM = 100 · kg / 1RM; kg = % · 1RM / 100.
 *  - Nunca se usa en sentadilla ni en press de banca.
 * ===================================================================================== */
export const ROW_EQUATION = { c2: 0.00016693, c1: -0.04524761, c0: 3.60940856 } as const;
export const ROW_MAX_PERCENT = 100;

function rowRaw(L: number) {
  return ROW_EQUATION.c2 * L * L + ROW_EQUATION.c1 * L + ROW_EQUATION.c0;
}
/** Límite inferior de VMAX válido (PV en el 100 % 1RM). */
export const ROW_MIN_VELOCITY = rowRaw(ROW_MAX_PERCENT);
/** Límite superior (PV en L → 0, excluido). */
export const ROW_MAX_VELOCITY = ROW_EQUATION.c0;

/** VMAX (m/s) para un %1RM. null si el % está fuera de 0 < L ≤ 100. */
export function rowVelocityAtPercent(percent: number | null | undefined): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent <= 0 || percent > ROW_MAX_PERCENT) return null;
  return rowRaw(percent);
}

/** %1RM para una VMAX (raíz menor). null si la VMAX está fuera de rango o el discriminante es negativo. */
export function rowPercentAtVelocity(pv: number | null | undefined): number | null {
  if (typeof pv !== 'number' || !Number.isFinite(pv)) return null;
  const { c2, c1, c0 }: { c2: number; c1: number; c0: number } = ROW_EQUATION;
  const disc = c1 * c1 - 4 * c2 * (c0 - pv);
  if (disc < 0 || c2 === 0) return null;
  const L = (-c1 - Math.sqrt(disc)) / (2 * c2);
  // Tolerancia mínima por redondeo en el extremo L = 100.
  if (!Number.isFinite(L) || L <= 0 || L > ROW_MAX_PERCENT + 1e-9) return null;
  return Math.min(L, ROW_MAX_PERCENT);
}

/** %1RM de una carga en kg con el 1RM medido. null si falta el 1RM o la carga no es válida. */
export function rowPercentOfLoad(loadKg: number | null | undefined, oneRM: number | null | undefined): number | null {
  if (!isPositiveFinite(loadKg) || !isPositiveFinite(oneRM)) return null;
  return (100 * loadKg) / oneRM;
}

export type RowReference =
  | { ok: true; percent: number; velocity: number }
  | { ok: false; reason: 'missing-one-rm' | 'invalid-load' | 'out-of-range'; percent: number | null };

/** VMAX de referencia de una carga (kg) con la ecuación fija y el 1RM medido. */
export function rowReferenceVelocity(loadKg: number | null | undefined, oneRM: number | null | undefined): RowReference {
  if (!isPositiveFinite(oneRM)) return { ok: false, reason: 'missing-one-rm', percent: null };
  if (!isPositiveFinite(loadKg)) return { ok: false, reason: 'invalid-load', percent: null };
  const percent = (100 * loadKg) / oneRM;
  const velocity = rowVelocityAtPercent(percent);
  return velocity == null ? { ok: false, reason: 'out-of-range', percent } : { ok: true, percent, velocity };
}

/** Tabla de intensidades del remo (40–80 %): VMAX de la ecuación y carga con el 1RM medido. Vacía sin 1RM. */
export function rowPercentTable(oneRM: number | null | undefined): PercentRow[] {
  if (!isPositiveFinite(oneRM)) return [];
  return PERCENTS.map((percent) => ({ percent, load: (percent / 100) * oneRM, velocity: rowRaw(percent) }));
}

export type FitWarning =
  | 'insufficient-points'
  | 'equal-loads'
  | 'few-points'
  | 'non-negative-slope'
  | 'missing-v1rm'
  | 'invalid-one-rm';

/** Avisos asociados a un test. */
export function testWarnings(fit: FitResult, v1rm: number | null | undefined): FitWarning[] {
  if (!fit.ok) return [fit.reason];
  const w: FitWarning[] = [];
  if (fit.n < ROBUST_POINTS) w.push('few-points');
  if (fit.b >= 0) w.push('non-negative-slope');
  if (!isPositiveFinite(v1rm)) w.push('missing-v1rm');
  else if (fit.b < 0 && estimateOneRM(fit, v1rm) == null) w.push('invalid-one-rm');
  return w;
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
 *  - Sentadilla y press de banca: recta individual del Pre-test, solo dentro del rango de cargas del Pre-test.
 *  - Remo tumbado: ecuación fija con %1RM = 100 · carga / 1RM del Pre-test, solo entre 0 y 100 % 1RM.
 * Indica cuánto más rápido o más lento se movió la carga; no es una medida absoluta de preparación física.
 * ====================================================================== */
export type StatusReference = { ok: true; velocity: number } | { ok: false; reason: string };

export function linearStatusReference(preFit: FitResult, load: number | null | undefined): StatusReference {
  if (!preFit.ok) return { ok: false, reason: 'no hay Pre-test con curva válida' };
  if (preFit.b >= 0) return { ok: false, reason: 'la curva del Pre-test no tiene pendiente negativa' };
  if (!isPositiveFinite(load)) return { ok: false, reason: 'carga no válida' };
  const loads = preFit.points.map((p) => p.load);
  const min = Math.min(...loads);
  const max = Math.max(...loads);
  if (load < min - 1e-9 || load > max + 1e-9) return { ok: false, reason: `carga fuera del rango del Pre-test (${min}–${max} kg)` };
  return { ok: true, velocity: velocityAtLoad(preFit, load) };
}

export function rowStatusReference(load: number | null | undefined, preOneRM: number | null | undefined): StatusReference {
  const r = rowReferenceVelocity(load, preOneRM);
  if (r.ok) return { ok: true, velocity: r.velocity };
  if (r.reason === 'missing-one-rm') return { ok: false, reason: 'falta el 1RM del Pre-test' };
  if (r.reason === 'invalid-load') return { ok: false, reason: 'carga no válida' };
  return { ok: false, reason: `${Math.round((r.percent as number) * 10) / 10} % 1RM fuera del rango 0–100 %` };
}

/** Diferencia porcentual respecto a la referencia. null si algún valor no es válido. */
export function statusDifferencePercent(current: number | null | undefined, reference: number | null | undefined): number | null {
  if (!isPositiveFinite(current) || !isPositiveFinite(reference)) return null;
  return ((current - reference) / reference) * 100;
}
