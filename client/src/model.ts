/**
 * Cálculo de un test según el modelo del ejercicio:
 *  - 'poly2' (sentadilla, press de banca · VMP): curva individual polinómica de 2.º grado (shared/curve.ts);
 *    1RM estimado con la V1RM.
 *  - 'row-fixed' (remo tumbado · VMAX): regresión individual VMAX ~ %1RM (2.º grado) con el 1RM medido
 *    (shared/intensityTable.ts). El identificador 'row-fixed' se conserva por compatibilidad.
 * Tabla %1RM – velocidad (todos los ejercicios): shared/intensityTable.ts, con el 1RM de la plataforma.
 * Toda la matemática vive en shared/; aquí solo se prepara lo que muestra la interfaz.
 */
import { validPoints, type StatusReference, type ValidPoint } from '../../shared/calc.ts';
import type { ExerciseConfig } from '../../shared/exercises.ts';
import { curveAt, loadVelocityCurve, MIN_CURVE_POINTS, type CurveWarning } from '../../shared/curve.ts';
import {
  discardedMessage,
  intensityFailureMessage,
  intensityTable,
  intensityVelocityAt,
  rowRegressionReference,
  type IntensityRow,
} from '../../shared/intensityTable.ts';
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
  /** Tabla %1RM – velocidad (30–90 %), calculada con shared/intensityTable.ts. */
  table: IntensityRow[];
  /** Motivo por el que no hay tabla (null si la hay). */
  tableMessage: string | null;
  /** Aviso de pares excluidos de la tabla (null si no hay). */
  tableDiscards: string | null;
  chart: ChartCurve;
  /** Curva válida como referencia (existe y la velocidad disminuye con la carga). */
  validCurve: boolean;
  /** Velocidad de la curva para una carga (null si la curva no es válida o la carga no es válida). */
  velocityAt: (load: number | null) => number | null;
  /**
   * Referencia para «Estado del deportista»: no extrapola. Sentadilla/banca: solo dentro del rango
   * de cargas del test; remo: solo dentro del rango de %1RM del test.
   */
  statusReference: (load: number | null) => ReferenceResult;
}

function signed(x: number, d: number) {
  return `${x < 0 ? '−' : '+'} ${fmt(Math.abs(x), d)}`;
}

export function toPoints(input: Pick<TestInput, 'points'>) {
  return input.points.map((p) => ({ load: parseNum(p.load), velocity: parseNum(p.vel) }));
}

/* ---------- Curva polinómica (sentadilla y press de banca) ---------- */
function curveWarning(w: CurveWarning, ex: ExerciseConfig): string {
  const vt = ex.velocityVariable;
  switch (w) {
    case 'insufficient-points':
      return `Introduce al menos ${MIN_CURVE_POINTS} pares carga-velocidad válidos con ${MIN_CURVE_POINTS} cargas distintas para calcular la curva.`;
    case 'degenerate':
      return 'La curva polinómica no tiene solución única con estos datos. Revisa las cargas.';
    case 'few-points':
      return 'Hay menos de 4 cargas distintas: la curva pasa exactamente por los puntos y la estimación es poco robusta.';
    case 'non-decreasing-poly':
      return 'La curva polinómica no es decreciente en todo el rango de cargas: la velocidad debe disminuir al aumentar la carga. Revisa los datos. No se estima el 1RM.';
    case 'missing-v1rm':
      return ex.defaultV1rm == null
        ? `Introduce la ${vt} individual registrada en el 1RM del deportista. Hasta entonces no se estima el 1RM ni se genera la tabla de porcentajes.`
        : `Introduce la ${vt} en el 1RM para estimar el 1RM y generar la tabla de porcentajes.`;
    case 'poly-no-one-rm':
      return `La curva polinómica no alcanza la ${vt} en el 1RM en su tramo decreciente: no se puede estimar el 1RM.`;
  }
}

/**
 * Tabla %1RM – velocidad con el método único (shared/intensityTable.ts): regresión de 2.º grado V ~ %1RM con los
 * pares de ESTE test y el 1RM de la plataforma (estimado en sentadilla/banca, medido en el remo). No usa la curva.
 */
function tableFor(
  ex: ExerciseConfig,
  input: TestInput,
  oneRM: number | null,
  missingOneRmMessage: string,
): Pick<TestComputation, 'table' | 'tableMessage' | 'tableDiscards'> {
  const res = intensityTable(toPoints(input), oneRM);
  return {
    table: res.rows,
    tableMessage: res.ok ? null : res.reason === 'invalid-one-rm' ? missingOneRmMessage : intensityFailureMessage(res.reason, ex.velocityVariable, '1RM'),
    tableDiscards: discardedMessage(res.discarded),
  };
}

/** Sentadilla y press de banca: curva polinómica de 2.º grado (shared/curve.ts). */
function computeCurve(ex: ExerciseConfig, input: TestInput): TestComputation {
  const vt = ex.velocityVariable;
  const curve = loadVelocityCurve(toPoints(input), parseNum(input.v1rm));
  const fit = curve.fit;
  const v1rm = parseNum(input.v1rm);
  const oneRM = curve.oneRM;
  let line: ChartCurve['line'] = null;
  if (fit) {
    // Curva de 0 kg al 1RM estimado (o a la carga máxima si no hay 1RM).
    const xEnd = oneRM ?? fit.maxLoad;
    const N = 60;
    line = Array.from({ length: N + 1 }, (_, i) => {
      const x = (xEnd * i) / N;
      return { x, y: curveAt(fit, x) };
    });
  }
  return {
    ok: fit != null,
    equation: fit ? `${vt} = ${fmt(fit.coef[0], 4)} ${signed(fit.coef[1], 5)} · Carga ${signed(fit.coef[2], 7)} · Carga² (kg)` : null,
    r2: fit ? fit.r2 : null,
    stats: fit
      ? [
          { k: 'R²', v: fmt(fit.r2, 4) },
          { k: 'Nº de pares', v: String(fit.n) },
          { k: 'R² ajustado', v: fmt(fit.r2adj, 4) },
          { k: '1RM estimado', v: oneRM != null ? `${fmt(oneRM, 1)} kg` : '—' },
        ]
      : [],
    warnings: curve.warnings.map((w) => curveWarning(w, ex)),
    ...tableFor(ex, input, oneRM, `La tabla aparecerá cuando la curva y la velocidad en el 1RM (${vt}) sean válidas.`),
    chart: {
      points: validPoints(toPoints(input)),
      line,
      lineLabel: 'curva polinómica (2.º grado)',
      marker: oneRM != null && v1rm != null ? { x: oneRM, y: v1rm, label: '1RM estimado' } : null,
    },
    validCurve: curve.valid,
    velocityAt: curve.velocityAt,
    statusReference: curve.statusReference,
  };
}

/* ---------- Remo tumbado: regresión individual VMAX ~ %1RM (2.º grado) con el 1RM medido ---------- */
function computeRow(ex: ExerciseConfig, input: TestInput): TestComputation {
  const vt = ex.velocityVariable;
  const pts = validPoints(toPoints(input));
  const oneRMraw = parseNum(input.oneRm);
  const oneRM = oneRMraw != null && oneRMraw > 0 ? oneRMraw : null;
  // Misma regresión que la tabla (una sola implementación): V = a·%² + b·% + c, %1RM = 100 · carga / 1RM medido.
  const res = intensityTable(toPoints(input), oneRM);
  const fit = res.ok ? res.fit : null;

  const warnings: string[] = [];
  if (oneRM == null)
    warnings.push(`Introduce el 1RM medido (kg) para calcular la regresión ${vt} ~ %1RM, dibujar la curva y generar la tabla de intensidades.`);
  else {
    if (pts.some((p) => p.load > oneRM)) warnings.push('Hay cargas superiores al 1RM medido. Revisa el 1RM o los datos.');
    if (!res.ok) warnings.push(intensityFailureMessage(res.reason, vt, '1RM medido'));
  }

  let line: ChartCurve['line'] = null;
  let marker: ChartCurve['marker'] = null;
  if (fit) {
    // Regresión en kg de 0 kg al 1RM medido (0–100 % 1RM).
    const N = 60;
    line = Array.from({ length: N + 1 }, (_, i) => {
      const pct = (100 * i) / N;
      return { x: (pct / 100) * fit.oneRM, y: intensityVelocityAt(fit, pct) };
    });
    marker = { x: fit.oneRM, y: intensityVelocityAt(fit, 100), label: '1RM medido' };
  }

  return {
    ok: fit != null,
    equation: fit ? `${vt} = ${fmt(fit.a, 8)} · %1RM² ${signed(fit.b, 6)} · %1RM ${signed(fit.c, 4)}` : null,
    r2: fit ? fit.r2 : null,
    stats: [
      { k: 'R²', v: fit ? fmt(fit.r2, 4) : '—' },
      { k: 'Nº de pares', v: String(pts.length) },
      { k: `${vt} en el 1RM (regresión)`, v: fit ? `${fmt(intensityVelocityAt(fit, 100), 4)} m/s` : '—' },
      { k: '1RM medido', v: oneRM != null ? `${fmt(oneRM, 1)} kg` : '—' },
    ],
    warnings,
    ...tableFor(ex, input, oneRM, 'La tabla aparecerá cuando se introduzca el 1RM medido.'),
    chart: { points: pts, line, lineLabel: `regresión ${vt} ~ %1RM`, marker },
    validCurve: fit != null,
    // Seguimiento: entre 0 y 100 % 1RM. Estado: solo dentro del rango de %1RM del test (no se extrapola).
    velocityAt: (load) => {
      const r = rowRegressionReference(res, load, 'up-to-100');
      return r.ok ? r.velocity : null;
    },
    statusReference: (load) => rowRegressionReference(res, load, 'observed'),
  };
}

export function computeTest(ex: ExerciseConfig, input: TestInput): TestComputation {
  return ex.model === 'row-fixed' ? computeRow(ex, input) : computeCurve(ex, input);
}
