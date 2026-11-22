/**
 * CURVA CARGA-VELOCIDAD INDIVIDUAL DE SENTADILLA Y PRESS DE BANCA (VMP) CON EL MODELO SELECCIONADO
 *
 * El modelo se elige con la regla única de shared/modelSelection.ts (mayor R² ajustado; empate → lineal).
 * Todos los resultados que dependen de la curva usan ESE modelo, en un único sitio, para que la gráfica,
 * el 1RM, la tabla de intensidades, el seguimiento, el estado del deportista, la exportación y el %1RM del
 * análisis científico sean siempre coherentes:
 *
 *  - Lineal seleccionado: se usan exactamente las funciones existentes de shared/calc.ts
 *    (estimateOneRM, percentTable, velocityAtLoad, linearStatusReference) → resultados idénticos a los anteriores.
 *  - Polinómico seleccionado (V = a + b·C + c·C²):
 *      · Curva válida si es estrictamente decreciente en el rango de cargas medido (equivalente a «pendiente
 *        negativa» de la recta).
 *      · 1RM = carga en la que la curva alcanza la V1RM, en la rama decreciente de la parábola
 *        (raíz con derivada b + 2c·C < 0). Sin raíz válida → no se estima (null), igual que la recta cuando V1RM ≥ a.
 *      · Tabla 40–80 %: carga = %·1RM; velocidad = valor de la curva en esa carga.
 *      · Seguimiento: velocidad de referencia = valor de la curva en la carga de la sesión.
 *      · Estado del deportista: referencia solo dentro del rango de cargas del Pre-test (no se extrapola).
 * El remo tumbado no usa este módulo (ecuación fija).
 */
import {
  estimateOneRM,
  isValidCurve,
  linearFit,
  linearStatusReference,
  percentTable,
  PERCENTS,
  testWarnings,
  velocityAtLoad,
  type FitWarning,
  type LoadVelocityPoint,
  type PercentRow,
  type StatusReference,
} from './calc.ts';
import { compareModels, isDecreasingInRange, modelAt, type ModelComparison, type ModelFit, type ModelKind } from './modelSelection.ts';

export type CurveWarning = FitWarning | 'non-decreasing-poly' | 'poly-no-one-rm';

export interface LoadVelocityCurve {
  comparison: ModelComparison;
  /** Modelo seleccionado (el lineal si el polinómico no se puede comparar). */
  model: ModelKind;
  /** Ajuste del modelo seleccionado; null si no hay ni siquiera recta (menos de 2 cargas distintas). */
  fit: ModelFit | null;
  /** Curva válida como referencia: recta con pendiente negativa o polinomio decreciente en el rango medido. */
  valid: boolean;
  oneRM: number | null;
  table: PercentRow[];
  warnings: CurveWarning[];
  /** Velocidad de la curva para una carga (null si la curva no es válida o la carga no es válida). */
  velocityAt: (load: number | null | undefined) => number | null;
  /** Referencia del Estado del deportista (sin extrapolar fuera del rango del test). */
  statusReference: (load: number | null | undefined) => StatusReference;
}

const isPos = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** Carga en la que el polinomio alcanza una velocidad, en su rama decreciente. null si no existe o no es positiva. */
export function polyLoadAtVelocity(fit: ModelFit, v: number): number | null {
  const [a, b, c = 0] = fit.coef;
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

/** Referencia del estado con el polinomio: solo dentro del rango de cargas del test (mismos mensajes que la recta). */
function polyStatusReference(fit: ModelFit, valid: boolean, load: number | null | undefined): StatusReference {
  if (!valid) return { ok: false, reason: 'la curva del Pre-test no es decreciente en su rango de cargas' };
  if (!isPos(load)) return { ok: false, reason: 'carga no válida' };
  if (load < fit.minLoad - 1e-9 || load > fit.maxLoad + 1e-9)
    return { ok: false, reason: `carga fuera del rango del Pre-test (${fit.minLoad}–${fit.maxLoad} kg)` };
  return { ok: true, velocity: modelAt(fit, load) };
}

/** Curva de un test de sentadilla o press de banca con el modelo seleccionado. */
export function loadVelocityCurve(points: LoadVelocityPoint[], v1rm: number | null | undefined): LoadVelocityCurve {
  const comparison = compareModels(points);

  if (comparison.selected === 'poly2' && comparison.poly) {
    const fit = comparison.poly;
    const valid = isDecreasingInRange(fit);
    const warnings: CurveWarning[] = [];
    if (!valid) warnings.push('non-decreasing-poly');
    let oneRM: number | null = null;
    if (!isPos(v1rm)) warnings.push('missing-v1rm');
    else if (valid) {
      oneRM = polyLoadAtVelocity(fit, v1rm);
      if (oneRM == null) warnings.push('poly-no-one-rm');
    }
    const table: PercentRow[] =
      valid && oneRM != null ? PERCENTS.map((percent) => ({ percent, load: (percent / 100) * oneRM!, velocity: modelAt(fit, (percent / 100) * oneRM!) })) : [];
    return {
      comparison,
      model: 'poly2',
      fit,
      valid,
      oneRM,
      table,
      warnings,
      velocityAt: (load) => (valid && isPos(load) ? modelAt(fit, load) : null),
      statusReference: (load) => polyStatusReference(fit, valid, load),
    };
  }

  // Lineal: exactamente los cálculos existentes.
  const lf = linearFit(points);
  const oneRM = estimateOneRM(lf, v1rm);
  const valid = isValidCurve(lf);
  return {
    comparison,
    model: 'linear',
    fit: comparison.linear,
    valid,
    oneRM,
    table: percentTable(lf, oneRM),
    warnings: testWarnings(lf, v1rm),
    velocityAt: (load) => (valid && isPos(load) ? velocityAtLoad(lf, load) : null),
    statusReference: (load) => linearStatusReference(lf, load),
  };
}
