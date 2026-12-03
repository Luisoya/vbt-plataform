/**
 * TABLA %1RM – VELOCIDAD (implementación única; la usan la interfaz, la exportación y, en el remo tumbado,
 * el seguimiento y el estado del deportista).
 *
 * Método (reproduce paso a paso la hoja de Excel de referencia):
 *  1. Datos del test: carga (kg) de cada serie y su velocidad con la variable del ejercicio
 *     (VMP en sentadilla y press de banca, VMAX en remo tumbado) + el 1RM de la plataforma
 *     (estimado con la curva individual en sentadilla y banca; medido en el remo).
 *  2. %1RM = Carga / 1RM · 100 (escala 0–100).
 *  3. Regresión polinómica de 2.º grado por mínimos cuadrados ordinarios con término independiente,
 *     velocidad en función del %1RM (X = %1RM, NO kg):  V = a·%² + b·% + c
 *     (equivale a =ESTIMACION.LINEAL(V; %^{1\2}; VERDADERO; VERDADERO)).
 *  4. Velocidad de cada porcentaje de la tabla = a·%² + b·% + c (30–90 % de 5 en 5).
 *
 * La regresión es SIEMPRE polinómica de 2.º grado en función del %1RM y no se usa la curva carga-velocidad
 * (shared/curve.ts) para obtener las velocidades.
 *
 * Validaciones: pares con carga o velocidad no numérica o ≤ 0 se descartan (y se informa); hacen falta al menos
 * 3 pares válidos con 3 %1RM distintos; sin 1RM válido no hay tabla; sistemas singulares o coeficientes no
 * finitos → sin tabla. Las filas fuera del rango de %1RM observado se calculan igual (se marcan, no se ocultan).
 */
import type { StatusReference } from './calc.ts';

/** Porcentajes de la tabla de intensidades: 30–90 % de 5 en 5. */
export const INTENSITY_PERCENTS = [30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90] as const;
/** Mínimo de pares válidos (y de %1RM distintos) para ajustar la regresión de 2.º grado. */
export const INTENSITY_MIN_POINTS = 3;

export interface IntensityPoint {
  load: number | null | undefined;
  velocity: number | null | undefined;
}

export interface IntensityFit {
  /** Coeficiente del término %1RM². */
  a: number;
  /** Coeficiente del término %1RM. */
  b: number;
  /** Término independiente. */
  c: number;
  /** R² = 1 − SSres/SStot; null si todas las velocidades son iguales (SStot = 0). */
  r2: number | null;
  /** Grados de libertad residuales (n − 3). */
  df: number;
  /** Nº de pares válidos usados. */
  n: number;
  /** 1RM usado para convertir kg en %1RM. */
  oneRM: number;
  /** Rango de %1RM observado en el test. */
  minPercent: number;
  maxPercent: number;
}

export interface IntensityRow {
  percent: number;
  /** Velocidad de la regresión V ~ %1RM (m/s). */
  velocity: number;
  /** Carga equivalente = % / 100 · 1RM (kg). */
  load: number;
  /** true si el % queda fuera del rango de %1RM observado en el test (extrapolación). */
  outOfObservedRange: boolean;
}

export interface DiscardedPair {
  /** Posición del par en los datos del test (1-based). */
  position: number;
  reason: 'carga no válida' | 'velocidad no válida' | 'carga y velocidad no válidas';
}

export type IntensityFailure = 'invalid-one-rm' | 'insufficient-points' | 'singular';

export type IntensityFitResult =
  | { ok: true; fit: IntensityFit; discarded: DiscardedPair[] }
  | { ok: false; reason: IntensityFailure; discarded: DiscardedPair[]; validCount: number };

export type IntensityTableResult =
  | { ok: true; fit: IntensityFit; rows: IntensityRow[]; discarded: DiscardedPair[] }
  | { ok: false; reason: IntensityFailure; rows: []; discarded: DiscardedPair[]; validCount: number };

const isPos = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** Resuelve un sistema 3×3 por eliminación gaussiana con pivoteo parcial. null si es (casi) singular. */
function solve3(m: number[][], v: number[]): number[] | null {
  const A = m.map((row, i) => [...row, v[i]]);
  const scale = Math.max(...m.flat().map(Math.abs), 1);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (!(Math.abs(A[piv][col]) >= 1e-12 * scale)) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    for (let r = col + 1; r < 3; r++) {
      const f = A[r][col] / A[col][col];
      for (let k = col; k < 4; k++) A[r][k] -= f * A[col][k];
    }
  }
  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let s = A[r][3];
    for (let k = r + 1; k < 3; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x.every(Number.isFinite) ? x : null;
}

/**
 * Ajuste por mínimos cuadrados ordinarios de V = a·%² + b·% + c con %1RM = carga / 1RM · 100.
 * Para estabilidad numérica se resuelve con el %1RM centrado y escalado; los coeficientes se devuelven en la
 * escala original (idénticos a ESTIMACION.LINEAL salvo redondeo de coma flotante).
 */
export function intensityFit(points: IntensityPoint[], oneRM: number | null | undefined): IntensityFitResult {
  const discarded: DiscardedPair[] = [];
  const valid: { x: number; y: number }[] = [];
  points.forEach((p, i) => {
    // Fila vacía (sin carga ni velocidad): no es un par, no se informa como descarte.
    if (p.load == null && p.velocity == null) return;
    const okL = isPos(p.load);
    const okV = isPos(p.velocity);
    if (okL && okV) valid.push({ x: p.load as number, y: p.velocity as number });
    else discarded.push({ position: i + 1, reason: !okL && !okV ? 'carga y velocidad no válidas' : !okL ? 'carga no válida' : 'velocidad no válida' });
  });
  if (!isPos(oneRM)) return { ok: false, reason: 'invalid-one-rm', discarded, validCount: valid.length };

  const pts = valid.map((p) => ({ x: (p.x / oneRM) * 100, y: p.y }));
  const n = pts.length;
  if (n < INTENSITY_MIN_POINTS || new Set(pts.map((p) => p.x)).size < INTENSITY_MIN_POINTS)
    return { ok: false, reason: 'insufficient-points', discarded, validCount: n };

  const xs = pts.map((p) => p.x);
  const m = xs.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / n);
  if (!(sd > 0)) return { ok: false, reason: 'singular', discarded, validCount: n };
  let s1 = 0, s2 = 0, s3 = 0, s4 = 0, t0 = 0, t1 = 0, t2 = 0;
  for (const p of pts) {
    const u = (p.x - m) / sd;
    s1 += u; s2 += u * u; s3 += u ** 3; s4 += u ** 4;
    t0 += p.y; t1 += u * p.y; t2 += u * u * p.y;
  }
  const sol = solve3([[n, s1, s2], [s1, s2, s3], [s2, s3, s4]], [t0, t1, t2]);
  if (!sol) return { ok: false, reason: 'singular', discarded, validCount: n };
  const [p0, p1, p2] = sol;
  // V = p0 + p1·u + p2·u², u = (x − m)/sd  →  V = a·x² + b·x + c
  const a = p2 / (sd * sd);
  const b = p1 / sd - (2 * p2 * m) / (sd * sd);
  const c = p0 - (p1 * m) / sd + (p2 * m * m) / (sd * sd);
  if (![a, b, c].every(Number.isFinite)) return { ok: false, reason: 'singular', discarded, validCount: n };

  const my = t0 / n;
  const ssTot = pts.reduce((s, p) => s + (p.y - my) ** 2, 0);
  const ssRes = pts.reduce((s, p) => s + (p.y - (a * p.x * p.x + b * p.x + c)) ** 2, 0);
  return {
    ok: true,
    discarded,
    fit: { a, b, c, r2: ssTot === 0 ? null : 1 - ssRes / ssTot, df: n - 3, n, oneRM, minPercent: Math.min(...xs), maxPercent: Math.max(...xs) },
  };
}

/** Velocidad de la regresión para un %1RM: a·%² + b·% + c. */
export function intensityVelocityAt(fit: IntensityFit, percent: number): number {
  return fit.a * percent * percent + fit.b * percent + fit.c;
}

/** Tabla %1RM – velocidad de un test (por deportista, ejercicio y test; solo con los datos de ese test). */
export function intensityTable(
  points: IntensityPoint[],
  oneRM: number | null | undefined,
  percents: readonly number[] = INTENSITY_PERCENTS,
): IntensityTableResult {
  const r = intensityFit(points, oneRM);
  if (!r.ok) return { ...r, rows: [] };
  const { fit } = r;
  const rows = percents.map((percent) => ({
    percent,
    velocity: intensityVelocityAt(fit, percent),
    load: (percent / 100) * fit.oneRM,
    outOfObservedRange: percent < fit.minPercent - 1e-9 || percent > fit.maxPercent + 1e-9,
  }));
  return { ok: true, fit, rows, discarded: r.discarded };
}

/** Aviso legible del motivo por el que no se calcula la tabla. */
export function intensityFailureMessage(reason: IntensityFailure, vt: string, oneRMLabel: string): string {
  switch (reason) {
    case 'invalid-one-rm':
      return `No se calcula la tabla: falta un ${oneRMLabel} válido.`;
    case 'insufficient-points':
      return `No se calcula la tabla: se necesitan al menos ${INTENSITY_MIN_POINTS} pares carga-${vt} válidos con ${INTENSITY_MIN_POINTS} %1RM distintos.`;
    case 'singular':
      return 'No se calcula la tabla: la regresión de 2.º grado no tiene solución única con estos datos.';
  }
}

/** Aviso de los pares descartados (null si no hay ninguno). */
export function discardedMessage(discarded: DiscardedPair[]): string | null {
  if (discarded.length === 0) return null;
  const list = discarded.map((d) => `fila ${d.position} (${d.reason})`).join(', ');
  return `Pares excluidos de la tabla (valores no numéricos o ≤ 0): ${list}.`;
}

/* ======================================================================
 * REMO TUMBADO (VMAX): referencia del seguimiento y del estado del deportista con la MISMA regresión
 * individual V ~ %1RM del Pre-test (sustituye a la antigua ecuación fija poblacional).
 *   %1RM de la carga = 100 · carga / 1RM medido del Pre-test.
 *  - Seguimiento ('up-to-100'): solo entre 0 y 100 % 1RM (mismo límite que tenía la ecuación fija).
 *  - Estado del deportista ('observed'): solo dentro del rango de %1RM observado en el Pre-test (no se extrapola,
 *    igual que la curva individual de sentadilla y banca).
 * ====================================================================== */
export function rowRegressionReference(
  pre: IntensityFitResult,
  load: number | null | undefined,
  range: 'up-to-100' | 'observed',
): StatusReference {
  if (!pre.ok)
    return pre.reason === 'invalid-one-rm'
      ? { ok: false, reason: 'falta el 1RM medido del Pre-test' }
      : { ok: false, reason: `el Pre-test no tiene una regresión VMAX ~ %1RM válida (mín. ${INTENSITY_MIN_POINTS} pares con ${INTENSITY_MIN_POINTS} %1RM distintos)` };
  if (!isPos(load)) return { ok: false, reason: 'carga no válida' };
  const { fit } = pre;
  const percent = (100 * load) / fit.oneRM;
  const r1 = (x: number) => Math.round(x * 10) / 10;
  if (range === 'up-to-100') {
    if (percent > 100) return { ok: false, reason: `${r1(percent)} % 1RM fuera del rango 0–100 %` };
  } else if (percent < fit.minPercent - 1e-9 || percent > fit.maxPercent + 1e-9) {
    return { ok: false, reason: `${r1(percent)} % 1RM fuera del rango del Pre-test (${r1(fit.minPercent)}–${r1(fit.maxPercent)} %)` };
  }
  return { ok: true, velocity: intensityVelocityAt(fit, percent) };
}
