/**
 * COMPARACIÓN DE MODELOS DE LA CURVA CARGA-VELOCIDAD (sentadilla y press de banca · VMP)
 *
 *   Lineal (preferente):      V = a + b·Carga
 *   Polinómico de 2.º grado:  V = a + b·Carga + c·Carga²
 *
 * Ambos se ajustan por mínimos cuadrados con EXACTAMENTE los mismos pares válidos (carga y velocidad
 * numéricas, finitas y positivas: validPoints de shared/calc.ts).
 *
 * Criterio de selección (regla única):
 *  - R² ajustado = 1 − (1 − R²)·(n − 1)/(n − k − 1), con k = 1 (lineal) o 2 (polinómico).
 *  - Si R²aj polinómico > R²aj lineal → polinómico; si es igual o menor → lineal. Sin umbrales ni otras condiciones.
 *  - Si algún modelo o su R² ajustado no se puede calcular (SStot = 0, sistema singular, sin grados de libertad…),
 *    se mantiene el lineal y se informa del motivo.
 *  - La prueba F parcial (F = (SSres_lin − SSres_pol) / (SSres_pol/(n − 3)), gl = (1, n − 3)) y la monotonía de la
 *    curva en el rango observado se calculan y se muestran solo como información; no intervienen en la selección.
 *
 * El modelo seleccionado es el que usan la curva, el 1RM estimado, la tabla de intensidades, el seguimiento,
 * el estado del deportista, la exportación y el %1RM del análisis (todo pasa por shared/curve.ts).
 * El remo tumbado no usa este módulo (tiene su ecuación fija).
 */
import { linearFit, validPoints, type LoadVelocityPoint, type ValidPoint } from './calc.ts';

export const MODEL_SELECTION = {
  /** Por debajo de estos grados de libertad residuales (n − 3) la prueba F se marca como orientativa. */
  smallSampleDf: 5,
} as const;

export type ModelKind = 'linear' | 'poly2';

export interface ModelFit {
  model: ModelKind;
  n: number;
  /** Nº de predictores (1 lineal, 2 polinómico). */
  k: number;
  /** Lineal: [a, b]; polinómico: [a, b, c]. */
  coef: number[];
  r2: number | null;
  r2adj: number | null;
  /** Suma de cuadrados residual. */
  sse: number;
  /** Error típico de la estimación: √(SSres/(n − k − 1)); null si no hay grados de libertad. */
  see: number | null;
  minLoad: number;
  maxLoad: number;
}

export interface FTest {
  F: number;
  df1: number;
  df2: number;
  p: number;
  /** true si los grados de libertad residuales son pocos: el resultado es orientativo. */
  smallSample: boolean;
}

export interface ModelComparison {
  n: number;
  distinctLoads: number;
  linear: ModelFit | null;
  poly: ModelFit | null;
  /** Por qué no se ha evaluado el polinómico (null si se ha evaluado). */
  polyNotEvaluated: string | null;
  deltaR2adj: number | null;
  fTest: FTest | null;
  /** Polinómico estrictamente decreciente en el rango observado (null si no hay polinómico). */
  polyDecreasing: boolean | null;
  selected: ModelKind;
  /** Explicación del resultado, en orden. */
  reasons: string[];
}

/* ------------------------------- Distribución F ------------------------------- */

/** ln Γ(x) (aproximación de Lanczos, g = 7, n = 9). */
export function lnGamma(x: number): number {
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Fracción continua de la beta incompleta (Numerical Recipes, betacf). */
function betacf(a: number, b: number, x: number): number {
  const MAXIT = 300;
  const EPS = 1e-15;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Beta incompleta regularizada I_x(a, b). */
export function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** p-valor de cola superior P(F(df1, df2) ≥ F). */
export function fDistUpperTail(F: number, df1: number, df2: number): number {
  if (!(F >= 0) || !(df1 > 0) || !(df2 > 0)) return NaN;
  if (F === 0) return 1;
  return regularizedBeta(df2 / (df2 + df1 * F), df2 / 2, df1 / 2);
}

/* ------------------------------- Ajustes ------------------------------- */

function r2adj(r2: number | null, n: number, k: number): number | null {
  if (r2 == null || n - k - 1 <= 0) return null;
  return 1 - ((1 - r2) * (n - 1)) / (n - k - 1);
}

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

function sumSq(p: ValidPoint[], f: (x: number) => number) {
  return p.reduce((s, r) => s + (r.velocity - f(r.load)) ** 2, 0);
}

/** Ajuste lineal con estadísticos de bondad de ajuste (mismos a, b y R² que linearFit). */
export function linearModel(points: LoadVelocityPoint[]): ModelFit | null {
  const fit = linearFit(points);
  if (!fit.ok) return null;
  const p = fit.points;
  const n = p.length;
  const sse = sumSq(p, (x) => fit.a + fit.b * x);
  const loads = p.map((r) => r.load);
  return {
    model: 'linear',
    n,
    k: 1,
    coef: [fit.a, fit.b],
    r2: fit.r2,
    r2adj: r2adj(fit.r2, n, 1),
    sse,
    see: n - 2 > 0 ? Math.sqrt(sse / (n - 2)) : null,
    minLoad: Math.min(...loads),
    maxLoad: Math.max(...loads),
  };
}

/** Ajuste polinómico de 2.º grado (cargas centradas para estabilidad numérica). null si no es estimable. */
export function polyModel(points: LoadVelocityPoint[]): ModelFit | null {
  const p = validPoints(points);
  const n = p.length;
  if (n < 3 || new Set(p.map((r) => r.load)).size < 3) return null;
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
  const sse = sumSq(p, (x) => a + b * x + c * x * x);
  const r2 = ssTot === 0 ? null : 1 - sse / ssTot;
  const loads = p.map((r) => r.load);
  return {
    model: 'poly2',
    n,
    k: 2,
    coef: [a, b, c],
    r2,
    r2adj: r2adj(r2, n, 2),
    sse,
    see: n - 3 > 0 ? Math.sqrt(sse / (n - 3)) : null,
    minLoad: Math.min(...loads),
    maxLoad: Math.max(...loads),
  };
}

/** Velocidad predicha por un modelo para una carga. */
export function modelAt(fit: ModelFit, load: number): number {
  const [a, b, c = 0] = fit.coef;
  return a + b * load + c * load * load;
}

/** ¿El polinómico es estrictamente decreciente en [carga mín., carga máx.]? La derivada b + 2c·x es lineal: basta con los extremos. */
export function isDecreasingInRange(fit: ModelFit): boolean {
  const [, b, c = 0] = fit.coef;
  const d = (x: number) => b + 2 * c * x;
  return d(fit.minLoad) < 0 && d(fit.maxLoad) < 0;
}

const f2 = (x: number) => x.toFixed(2).replace('.', ',');
const f3 = (x: number) => x.toFixed(3).replace('.', ',');
const fp = (p: number) => (p < 0.001 ? '< 0,001' : `= ${f3(p)}`);

/** Regla única de selección: el modelo con mayor R² ajustado; en caso de igualdad, el lineal. */
export function selectByAdjustedR2(linearAdjustedR2: number, polynomialAdjustedR2: number): ModelKind {
  if (polynomialAdjustedR2 > linearAdjustedR2) {
    return 'poly2';
  } else {
    return 'linear';
  }
}

/** Compara ambos modelos con los mismos datos y aplica el criterio de selección. */
export function compareModels(points: LoadVelocityPoint[]): ModelComparison {
  const p = validPoints(points);
  const n = p.length;
  const distinctLoads = new Set(p.map((r) => r.load)).size;
  const linear = linearModel(points);
  const poly = polyModel(points);
  const base = { n, distinctLoads, linear, poly: null as ModelFit | null, polyNotEvaluated: null as string | null, deltaR2adj: null, fTest: null, polyDecreasing: null };
  const keep = (reasons: string[], extra: Partial<ModelComparison> = {}): ModelComparison => ({ ...base, ...extra, selected: 'linear', reasons });

  if (!linear) return keep(['No se puede ajustar la recta (se necesitan al menos 2 pares válidos con cargas distintas).'], { polyNotEvaluated: 'sin recta válida' });
  if (linear.r2 == null)
    return keep(['Todas las velocidades son iguales: el R² no es calculable y no se pueden comparar modelos. Se mantiene el modelo lineal.'], {
      polyNotEvaluated: 'R² no calculable',
    });

  const C = MODEL_SELECTION;
  if (!poly) return keep(['El modelo polinómico es degenerado (sistema singular). Se mantiene el modelo lineal.'], { polyNotEvaluated: 'modelo degenerado' });
  if (poly.r2adj == null || linear.r2adj == null)
    return keep(['El R² ajustado no es calculable con estos datos (sin grados de libertad residuales). Se mantiene el modelo lineal.'], {
      poly,
      polyNotEvaluated: 'R² ajustado no calculable',
    });

  const decreasing = isDecreasingInRange(poly);
  const delta = poly.r2adj != null && linear.r2adj != null ? poly.r2adj - linear.r2adj : null;
  const df2 = n - 3;
  let fTest: FTest | null = null;
  const reasons: string[] = [];
  if (poly.sse <= 1e-14 * Math.max(linear.sse, 1e-300) || poly.sse === 0) {
    reasons.push('El polinomio pasa exactamente por todos los puntos (SSres = 0): la prueba F no es calculable.');
  } else {
    const F = (linear.sse - poly.sse) / (poly.sse / df2);
    const pv = fDistUpperTail(Math.max(F, 0), 1, df2);
    if (Number.isFinite(F) && Number.isFinite(pv)) fTest = { F, df1: 1, df2, p: pv, smallSample: df2 < C.smallSampleDf };
    else reasons.push('La prueba F no es calculable con estos datos.');
  }
  const extra = { poly, deltaR2adj: delta, fTest, polyDecreasing: decreasing };

  // Información complementaria: no interviene en la selección.
  if (delta != null) reasons.push(`ΔR² ajustado (polinómico − lineal) = ${f3(delta)}.`);
  if (fTest) reasons.push(`Prueba F parcial (informativa): F(1, ${df2}) = ${f2(fTest.F)}, p ${fp(fTest.p)}.`);
  reasons.push(decreasing ? 'Curva polinómica decreciente en todo el rango observado.' : 'La curva polinómica no es decreciente en todo el rango observado.');
  if (fTest?.smallSample) reasons.push(`Muestra pequeña (${df2} grados de libertad residuales): la prueba F es orientativa.`);

  if (selectByAdjustedR2(linear.r2adj, poly.r2adj) === 'poly2') {
    reasons.push('Se selecciona el modelo polinómico: su R² ajustado es mayor que el del lineal.');
    return { ...base, ...extra, selected: 'poly2', reasons };
  }
  reasons.push('Se selecciona el modelo lineal: su R² ajustado es igual o mayor que el del polinómico.');
  return { ...base, ...extra, selected: 'linear', reasons };
}
