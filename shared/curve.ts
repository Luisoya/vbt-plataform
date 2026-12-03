/**
 * CURVA CARGA-VELOCIDAD INDIVIDUAL DE SENTADILLA Y PRESS DE BANCA (VMP) · MODELO POLINÓMICO DE 2.º GRADO
 *
 *   V = a + b·Carga + c·Carga²   (mínimos cuadrados con los pares válidos del test; cargas centradas para estabilidad)
 *
 * Es el único modelo de la relación carga-velocidad. Todos los resultados que dependen de la curva lo usan, en un
 * único sitio, para que la gráfica, el 1RM, el seguimiento, el estado del deportista, la exportación y el %1RM del
 * análisis científico sean siempre coherentes. La tabla %1RM – velocidad tiene su propio método
 * (shared/intensityTable.ts) y de aquí solo toma el 1RM estimado.
 *
 *  - Requisitos: al menos 3 pares válidos (carga y velocidad numéricas y > 0) con 3 cargas distintas.
 *  - Curva válida si es estrictamente decreciente en el rango de cargas medido.
 *  - 1RM = carga en la que la curva alcanza la V1RM, en la rama decreciente de la parábola
 *    (raíz con derivada b + 2c·C < 0). Sin raíz válida → no se estima (null).
 *  - Seguimiento: velocidad de referencia = valor de la curva en la carga de la sesión.
 *  - Estado del deportista: referencia solo dentro del rango de cargas del Pre-test (no se extrapola).
 * El remo tumbado no usa este módulo (regresión VMAX ~ %1RM con el 1RM medido, shared/intensityTable.ts).
 */
import { validPoints, type LoadVelocityPoint, type StatusReference, type ValidPoint } from './calc.ts';

/** Mínimo de pares válidos (y de cargas distintas) para ajustar la parábola. */
export const MIN_CURVE_POINTS = 3;
/** Con menos cargas distintas que esta, la parábola pasa exactamente por los puntos: estimación poco robusta. */
export const ROBUST_CURVE_LOADS = 4;

export interface PolyFit {
  n: number;
  /** [a, b, c] de V = a + b·Carga + c·Carga². */
  coef: [number, number, number];
  r2: number | null;
  /** R² ajustado = 1 − (1 − R²)·(n − 1)/(n − 3); null si no hay grados de libertad. */
  r2adj: number | null;
  /** Suma de cuadrados residual. */
  sse: number;
  /** Error típico de la estimación: √(SSres/(n − 3)); null si no hay grados de libertad. */
  see: number | null;
  minLoad: number;
  maxLoad: number;
}

export type CurveWarning = 'insufficient-points' | 'degenerate' | 'few-points' | 'non-decreasing-poly' | 'missing-v1rm' | 'poly-no-one-rm';

export interface LoadVelocityCurve {
  /** Ajuste polinómico; null si no se puede ajustar (pocos pares o sistema singular). */
  fit: PolyFit | null;
  /** Curva válida como referencia: polinomio decreciente en el rango de cargas medido. */
  valid: boolean;
  oneRM: number | null;
  warnings: CurveWarning[];
  /** Velocidad de la curva para una carga (null si la curva no es válida o la carga no es válida). */
  velocityAt: (load: number | null | undefined) => number | null;
  /** Referencia del Estado del deportista (sin extrapolar fuera del rango del test). */
  statusReference: (load: number | null | undefined) => StatusReference;
}

const isPos = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** Resuelve un sistema 3×3 por eliminación gaussiana con pivoteo parcial. null si es (casi) singular. */
function solve3(m: number[][], v: number[]): number[] | null {
  const A = m.map((row, i) => [...row, v[i]]);
  const scale = Math.max(...m.flat().map(Math.abs), 1);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12 * scale) return null;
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

function distinctLoads(p: ValidPoint[]): number {
  return new Set(p.map((r) => r.load)).size;
}

/** Ajuste polinómico de 2.º grado (cargas centradas para estabilidad numérica). null si no es estimable. */
export function polyFit(points: LoadVelocityPoint[]): PolyFit | null {
  const p = validPoints(points);
  const n = p.length;
  if (n < MIN_CURVE_POINTS || distinctLoads(p) < MIN_CURVE_POINTS) return null;
  const m = p.reduce((s, r) => s + r.load, 0) / n;
  let s1 = 0, s2 = 0, s3 = 0, s4 = 0, t0 = 0, t1 = 0, t2 = 0;
  for (const r of p) {
    const u = r.load - m;
    s1 += u; s2 += u * u; s3 += u ** 3; s4 += u ** 4;
    t0 += r.velocity; t1 += u * r.velocity; t2 += u * u * r.velocity;
  }
  const sol = solve3([[n, s1, s2], [s1, s2, s3], [s2, s3, s4]], [t0, t1, t2]);
  if (!sol) return null;
  const [p0, p1, p2] = sol;
  const a = p0 - p1 * m + p2 * m * m;
  const b = p1 - 2 * p2 * m;
  const c = p2;
  const my = t0 / n;
  const ssTot = p.reduce((s, r) => s + (r.velocity - my) ** 2, 0);
  const sse = p.reduce((s, r) => s + (r.velocity - (a + b * r.load + c * r.load * r.load)) ** 2, 0);
  const r2 = ssTot === 0 ? null : 1 - sse / ssTot;
  const loads = p.map((r) => r.load);
  return {
    n,
    coef: [a, b, c],
    r2,
    r2adj: r2 == null || n - 3 <= 0 ? null : 1 - ((1 - r2) * (n - 1)) / (n - 3),
    sse,
    see: n - 3 > 0 ? Math.sqrt(sse / (n - 3)) : null,
    minLoad: Math.min(...loads),
    maxLoad: Math.max(...loads),
  };
}

/** Velocidad predicha por la parábola para una carga. */
export function curveAt(fit: PolyFit, load: number): number {
  const [a, b, c] = fit.coef;
  return a + b * load + c * load * load;
}

/** ¿La parábola es estrictamente decreciente en [carga mín., carga máx.]? La derivada b + 2c·x es lineal: basta con los extremos. */
export function isDecreasingInRange(fit: PolyFit): boolean {
  const [, b, c] = fit.coef;
  const d = (x: number) => b + 2 * c * x;
  return d(fit.minLoad) < 0 && d(fit.maxLoad) < 0;
}

/** Carga en la que la parábola alcanza una velocidad, en su rama decreciente. null si no existe o no es positiva. */
export function polyLoadAtVelocity(fit: Pick<PolyFit, 'coef'>, v: number): number | null {
  const [a, b, c] = fit.coef;
  if (c === 0) {
    if (b >= 0) return null;
    const x = (v - a) / b;
    return Number.isFinite(x) && x > 0 ? x : null;
  }
  const disc = b * b - 4 * c * (a - v);
  if (!(disc >= 0)) return null;
  const s = Math.sqrt(disc);
  const roots = [(-b - s) / (2 * c), (-b + s) / (2 * c)].filter((x) => Number.isFinite(x) && x > 0 && b + 2 * c * x < 0);
  return roots.length ? Math.min(...roots) : null;
}

/** Referencia del estado: solo dentro del rango de cargas del test. */
function polyStatusReference(fit: PolyFit | null, valid: boolean, load: number | null | undefined): StatusReference {
  if (!fit) return { ok: false, reason: 'no hay Pre-test con curva válida' };
  if (!valid) return { ok: false, reason: 'la curva del Pre-test no es decreciente en su rango de cargas' };
  if (!isPos(load)) return { ok: false, reason: 'carga no válida' };
  if (load < fit.minLoad - 1e-9 || load > fit.maxLoad + 1e-9)
    return { ok: false, reason: `carga fuera del rango del Pre-test (${fit.minLoad}–${fit.maxLoad} kg)` };
  return { ok: true, velocity: curveAt(fit, load) };
}

/** Curva polinómica de un test de sentadilla o press de banca. */
export function loadVelocityCurve(points: LoadVelocityPoint[], v1rm: number | null | undefined): LoadVelocityCurve {
  const p = validPoints(points);
  const fit = polyFit(points);
  const warnings: CurveWarning[] = [];
  if (!fit) warnings.push(p.length < MIN_CURVE_POINTS || distinctLoads(p) < MIN_CURVE_POINTS ? 'insufficient-points' : 'degenerate');
  else if (distinctLoads(p) < ROBUST_CURVE_LOADS) warnings.push('few-points');
  const valid = fit != null && isDecreasingInRange(fit);
  if (fit && !valid) warnings.push('non-decreasing-poly');
  let oneRM: number | null = null;
  if (!isPos(v1rm)) warnings.push('missing-v1rm');
  else if (fit && valid) {
    oneRM = polyLoadAtVelocity(fit, v1rm);
    if (oneRM == null) warnings.push('poly-no-one-rm');
  }
  return {
    fit,
    valid,
    oneRM,
    warnings,
    velocityAt: (load) => (fit && valid && isPos(load) ? curveAt(fit, load) : null),
    statusReference: (load) => polyStatusReference(fit, valid, load),
  };
}
