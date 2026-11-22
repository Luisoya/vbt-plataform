/**
 * Cálculo de un test según el modelo del ejercicio:
 *  - 'linear' (sentadilla, press de banca · VMP): curva individual con el modelo seleccionado (lineal o polinómico
 *    de 2.º grado, el de mayor R² ajustado; shared/curve.ts); 1RM estimado con la V1RM.
 *  - 'row-fixed' (remo tumbado · VMAX): ecuación fija PV = f(%1RM) con el 1RM medido.
 * Toda la matemática vive en shared/; aquí solo se prepara lo que muestra la interfaz.
 */
import {
  estimateOneRM,
  isValidCurve,
  linearFit,
  percentTable,
  linearStatusReference,
  rowPercentTable,
  rowStatusReference,
  rowVelocityAtPercent,
  ROW_EQUATION,
  ROW_MIN_VELOCITY,
  testWarnings,
  validPoints,
  velocityAtLoad,
  type PercentRow,
  type StatusReference,
  type ValidPoint,
} from '../../shared/calc.ts';
import type { ExerciseConfig } from '../../shared/exercises.ts';
import { modelAt, type ModelComparison } from '../../shared/modelSelection.ts';
import { loadVelocityCurve, type CurveWarning, type LoadVelocityCurve } from '../../shared/curve.ts';
import { fmt, parseNum } from './format.ts';

export interface TestInput {
  points: { load: string; vel: string }[];
  v1rm: string;
  oneRm: string;
}

export interface ChartCurve {
  points: ValidPoint[];
  line: { x: number; y: number }[] | null;
  lineLabel: string;
  marker: { x: number; y: number; label: string } | null;
}

export type ReferenceResult = StatusReference;

export interface TestComputation {
  ok: boolean;
  equation: string | null;
  r2: number | null;
  stats: { k: string; v: string }[];
  warnings: string[];
  table: PercentRow[];
  chart: ChartCurve;
  /** Curva válida como referencia (existe y la velocidad disminuye con la carga). */
  validCurve: boolean;
  /** Velocidad de la curva para una carga (null si la curva no es válida o la carga no es válida). */
  velocityAt: (load: number | null) => number | null;
  /**
   * Referencia para «Estado del deportista»: no extrapola. Sentadilla/banca: solo dentro del rango
   * de cargas del test; remo: solo entre 0 y 100 % 1RM.
   */
  statusReference: (load: number | null) => ReferenceResult;
  /**
   * Comparación lineal / polinómico de 2.º grado con los mismos pares (solo sentadilla y press de banca).
   * El modelo seleccionado (mayor R² ajustado) es el que usan la curva, el 1RM, las tablas, el seguimiento y el estado. null en el remo.
   */
  comparison: ModelComparison | null;
}

function signed(x: number, d: number) {
  return `${x < 0 ? '−' : '+'} ${fmt(Math.abs(x), d)}`;
}

export function toPoints(input: Pick<TestInput, 'points'>) {
  return input.points.map((p) => ({ load: parseNum(p.load), velocity: parseNum(p.vel) }));
}

/* ---------- Modelo lineal ---------- */
function linearWarning(w: ReturnType<typeof testWarnings>[number], ex: ExerciseConfig): string {
  const vt = ex.velocityVariable;
  switch (w) {
    case 'insufficient-points':
      return 'Introduce al menos 2 pares carga-velocidad válidos para calcular la curva.';
    case 'equal-loads':
      return 'Todas las cargas son iguales: no se puede ajustar la recta. Introduce cargas distintas.';
    case 'few-points':
      return 'Hay menos de 4 cargas: estimación poco robusta.';
    case 'non-negative-slope':
      return 'La pendiente no es negativa: la velocidad debe disminuir al aumentar la carga. Revisa los datos. No se estima el 1RM.';
    case 'missing-v1rm':
      return ex.defaultV1rm == null
        ? `Introduce la ${vt} individual registrada en el 1RM del deportista. Hasta entonces no se estima el 1RM ni se genera la tabla de porcentajes.`
        : `Introduce la ${vt} en el 1RM para estimar el 1RM y generar la tabla de porcentajes.`;
    case 'invalid-one-rm':
      return `La ${vt} en el 1RM es igual o superior a la ordenada en el origen de la recta: no se puede estimar el 1RM.`;
  }
}

function curveWarning(w: CurveWarning, ex: ExerciseConfig): string {
  if (w === 'non-decreasing-poly')
    return 'La curva polinómica seleccionada no es decreciente en todo el rango de cargas: la velocidad debe disminuir al aumentar la carga. Revisa los datos. No se estima el 1RM.';
  if (w === 'poly-no-one-rm') return `La curva polinómica no alcanza la ${ex.velocityVariable} en el 1RM en su tramo decreciente: no se puede estimar el 1RM.`;
  return linearWarning(w, ex);
}

/**
 * Sentadilla y press de banca: curva con el modelo SELECCIONADO (mayor R² ajustado; ver shared/curve.ts).
 * Si se selecciona el lineal, todo se calcula exactamente como antes.
 */
function computeLinear(ex: ExerciseConfig, input: TestInput): TestComputation {
  const curve = loadVelocityCurve(toPoints(input), parseNum(input.v1rm));
  return curve.model === 'poly2' ? computePolySelected(ex, input, curve) : computeLinearSelected(ex, input, curve);
}

function computePolySelected(ex: ExerciseConfig, input: TestInput, curve: LoadVelocityCurve): TestComputation {
  const vt = ex.velocityVariable;
  const fit = curve.fit!;
  const [a, b, c] = fit.coef;
  const v1rm = parseNum(input.v1rm);
  const oneRM = curve.oneRM;
  // Curva de 0 kg al 1RM estimado (o a la carga máxima si no hay 1RM), como la recta.
  const xEnd = oneRM ?? fit.maxLoad;
  const N = 60;
  const line = Array.from({ length: N + 1 }, (_, i) => {
    const x = (xEnd * i) / N;
    return { x, y: modelAt(fit, x) };
  });
  return {
    ok: true,
    equation: `${vt} = ${fmt(a, 4)} ${signed(b, 5)} · Carga ${signed(c, 7)} · Carga² (kg)`,
    r2: fit.r2,
    stats: [
      { k: 'R²', v: fmt(fit.r2, 4) },
      { k: 'Nº de pares', v: String(fit.n) },
      { k: 'R² ajustado', v: fmt(fit.r2adj, 4) },
      { k: '1RM estimado', v: oneRM != null ? `${fmt(oneRM, 1)} kg` : '—' },
    ],
    warnings: curve.warnings.map((w) => curveWarning(w, ex)),
    table: curve.table,
    chart: {
      points: validPoints(toPoints(input)),
      line,
      lineLabel: 'curva polinómica (2.º grado)',
      marker: oneRM != null && v1rm != null ? { x: oneRM, y: v1rm, label: '1RM estimado' } : null,
    },
    validCurve: curve.valid,
    velocityAt: curve.velocityAt,
    statusReference: curve.statusReference,
    comparison: curve.comparison,
  };
}

function computeLinearSelected(ex: ExerciseConfig, input: TestInput, curve: LoadVelocityCurve): TestComputation {
  const vt = ex.velocityVariable;
  const fit = linearFit(toPoints(input));
  const v1rm = parseNum(input.v1rm);
  const oneRM = estimateOneRM(fit, v1rm);
  const valid = isValidCurve(fit);
  let line: ChartCurve['line'] = null;
  if (fit.ok) {
    // Recta de 0 kg al 1RM estimado (o a la carga máxima si no hay 1RM).
    const xEnd = oneRM ?? Math.max(...fit.points.map((p) => p.load));
    line = [
      { x: 0, y: fit.a },
      { x: xEnd, y: fit.a + fit.b * xEnd },
    ];
  }
  return {
    ok: fit.ok,
    equation: fit.ok ? `${vt} = ${fmt(fit.a, 4)} ${signed(fit.b, 5)} · Carga (kg)` : null,
    r2: fit.ok ? fit.r2 : null,
    stats: fit.ok
      ? [
          { k: 'R²', v: fmt(fit.r2, 4) },
          { k: 'Nº de pares', v: String(fit.n) },
          { k: 'Pendiente (m/s por kg)', v: fmt(fit.b, 5) },
          { k: '1RM estimado', v: oneRM != null ? `${fmt(oneRM, 1)} kg` : '—' },
        ]
      : [],
    warnings: testWarnings(fit, v1rm).map((w) => linearWarning(w, ex)),
    table: percentTable(fit, oneRM),
    chart: {
      points: fit.points,
      line,
      lineLabel: 'recta de regresión',
      marker: oneRM != null && v1rm != null ? { x: oneRM, y: v1rm, label: '1RM estimado' } : null,
    },
    validCurve: valid,
    velocityAt: (load) => (valid && load != null && load > 0 ? velocityAtLoad(fit, load) : null),
    statusReference: (load) => linearStatusReference(fit, load),
    comparison: curve.comparison,
  };
}

/* ---------- Remo tumbado: ecuación fija con 1RM medido (sin regresión individual) ---------- */
function computeRow(ex: ExerciseConfig, input: TestInput): TestComputation {
  const vt = ex.velocityVariable;
  const pts = validPoints(toPoints(input));
  const oneRMraw = parseNum(input.oneRm);
  const oneRM = oneRMraw != null && oneRMraw > 0 ? oneRMraw : null;
  const { c0, c1, c2 } = ROW_EQUATION;

  const warnings: string[] = [];
  if (oneRM == null)
    warnings.push('Introduce el 1RM medido (kg) para convertir %1RM en kg, dibujar la curva y generar la tabla de intensidades.');
  else {
    if (pts.some((p) => p.load > oneRM)) warnings.push('Hay cargas superiores al 1RM medido. Revisa el 1RM o los datos.');
  }

  let line: ChartCurve['line'] = null;
  let marker: ChartCurve['marker'] = null;
  if (oneRM != null) {
    // Curva de la ecuación en kg dentro de su rango válido (0 < %1RM ≤ 100). No se extrapola.
    const N = 60;
    line = Array.from({ length: N }, (_, i) => {
      const pct = (100 * (i + 1)) / N;
      return { x: (pct / 100) * oneRM, y: rowVelocityAtPercent(pct) as number };
    });
    marker = { x: oneRM, y: ROW_MIN_VELOCITY, label: '1RM medido' };
  }

  const reference = (load: number | null): ReferenceResult => rowStatusReference(load, oneRM);

  return {
    ok: true,
    equation: `${vt} = ${fmt(c2, 8)} · %1RM² ${signed(c1, 8)} · %1RM ${signed(c0, 8)}`,
    r2: null,
    stats: [
      { k: 'Nº de pares', v: String(pts.length) },
      { k: `${vt} en el 1RM (ecuación)`, v: `${fmt(ROW_MIN_VELOCITY, 4)} m/s` },
      { k: '1RM medido', v: oneRM != null ? `${fmt(oneRM, 1)} kg` : '—' },
    ],
    warnings,
    table: rowPercentTable(oneRM),
    chart: { points: pts, line, lineLabel: 'ecuación del remo', marker },
    validCurve: oneRM != null,
    velocityAt: (load) => {
      const r = reference(load);
      return r.ok ? r.velocity : null;
    },
    statusReference: reference,
    comparison: null,
  };
}

export function computeTest(ex: ExerciseConfig, input: TestInput): TestComputation {
  return ex.model === 'row-fixed' ? computeRow(ex, input) : computeLinear(ex, input);
}
