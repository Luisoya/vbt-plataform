/**
 * ESTADÍSTICA DESCRIPTIVA Y REGRESIÓN LINEAL SIMPLE (módulo Análisis científico, v2.1)
 *
 *  - N: nº de observaciones válidas (pares completos X–Y).
 *  - Media aritmética.
 *  - Desviación estándar MUESTRAL: s = √(Σ(x − x̄)² / (n − 1)). Requiere n ≥ 2.
 *  - Coeficiente de variación: CV (%) = s / x̄ · 100. N/A si n < 2 o la media es ≤ 0 (CV no interpretable).
 *  - Regresión lineal por mínimos cuadrados: y = a + b·x; R² = 1 − SSres/SStot (null si SStot = 0).
 *    Requiere n ≥ MIN_REGRESSION_N y variabilidad en X (Sxx > 0).
 * Nunca se devuelve 0 en lugar de un valor no calculable: se devuelve null (la interfaz muestra «N/A»).
 * No se eliminan valores extremos ni se modifican los datos.
 */

export const MIN_REGRESSION_N = 3;

export interface Descriptives {
  n: number;
  mean: number | null;
  sd: number | null;
  cv: number | null;
  min: number | null;
  max: number | null;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function describe(values: number[]): Descriptives {
  const xs = values.filter(finite);
  const n = xs.length;
  if (n === 0) return { n, mean: null, sd: null, cv: null, min: null, max: null };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const sd = n >= 2 ? Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null;
  const cv = sd != null && mean > 0 ? (sd / mean) * 100 : null;
  return { n, mean, sd, cv, min: Math.min(...xs), max: Math.max(...xs) };
}

export type RegressionResult =
  | { ok: true; n: number; a: number; b: number; r2: number | null; r: number | null }
  | { ok: false; n: number; reason: string };

export function linearRegression(xs: number[], ys: number[]): RegressionResult {
  if (xs.length !== ys.length) throw new Error('X e Y deben tener la misma longitud');
  const pairs = xs.map((x, i) => [x, ys[i]] as const).filter(([x, y]) => finite(x) && finite(y));
  const n = pairs.length;
  if (n < MIN_REGRESSION_N) return { ok: false, n, reason: `Se necesitan al menos ${MIN_REGRESSION_N} pares válidos para la regresión (hay ${n}).` };
  const mx = pairs.reduce((s, [x]) => s + x, 0) / n;
  const my = pairs.reduce((s, [, y]) => s + y, 0) / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (const [x, y] of pairs) {
    sxx += (x - mx) ** 2;
    sxy += (x - mx) * (y - my);
    syy += (y - my) ** 2;
  }
  // Tolerancia relativa para tratar como «sin variabilidad» diferencias de redondeo.
  if (sxx <= 1e-12 * Math.max(1, mx * mx) * n) return { ok: false, n, reason: 'La variable X no presenta variabilidad (todos los valores son iguales): no se puede calcular la regresión.' };
  const b = sxy / sxx;
  const a = my - b * mx;
  const ssRes = pairs.reduce((s, [x, y]) => s + (y - (a + b * x)) ** 2, 0);
  const r2 = syy === 0 ? null : 1 - ssRes / syy;
  const r = syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
  return { ok: true, n, a, b, r2, r };
}
