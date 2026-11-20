/**
 * Genera la referencia de no regresión de sentadilla y press de banca (modelo lineal).
 * Se ejecutó UNA vez con el código anterior a la actualización (commit 2693d6f):
 *   npx tsx tests/fixtures/make-linear-baseline.ts > tests/fixtures/linear-baseline.json
 * No volver a generarla: el test compara el código actual con estos valores capturados.
 */
import { estimateOneRM, linearFit, percentTable, referenceVelocity, trackingDifference, testWarnings } from '../../shared/calc.ts';

const cases = [
  { name: 'referencia-manual', v1rm: 0.32, points: [[40, 1.2], [60, 1.02], [80, 0.86], [100, 0.7], [120, 0.55]] },
  { name: 'carmen-sentadilla-pre', v1rm: 0.32, points: [[14, 1.5], [20, 1.34], [30, 1.18], [37, 1.05], [45, 0.92]] },
  { name: 'carmen-sentadilla-post', v1rm: 0.32, points: [[14, 1.56], [20, 1.41], [30, 1.28], [37, 1.15], [45, 1.0]] },
  { name: 'luis-sentadilla-pre', v1rm: 0.32, points: [[20, 1.55], [35, 1.35], [50, 1.2], [60, 1.05], [62.5, 0.99]] },
  { name: 'tforce-071026', v1rm: 0.32, points: [[20, 1.5603], [40, 1.3221], [60, 1.0989], [80, 0.7877], [90, 0.6057], [95, 0.4398], [100, 0.3457]] },
  { name: 'banca', v1rm: 0.16, points: [[30, 1.15], [40, 0.98], [50, 0.8], [60, 0.62], [70, 0.45]] },
  { name: 'dos-puntos', v1rm: 0.16, points: [[30, 1.0], [50, 0.7]] },
  { name: 'pendiente-positiva', v1rm: 0.32, points: [[30, 0.8], [50, 0.9]] },
];
const out = cases.map((c) => {
  const pts = c.points.map(([load, velocity]) => ({ load, velocity }));
  const fit = linearFit(pts);
  const oneRM = estimateOneRM(fit, c.v1rm);
  const loads = [10, 25, 47.5, 70, 105];
  return {
    name: c.name,
    v1rm: c.v1rm,
    points: c.points,
    fit: fit.ok ? { a: fit.a, b: fit.b, r2: fit.r2, n: fit.n } : { reason: fit.reason },
    oneRM,
    table: percentTable(fit, oneRM),
    reference: loads.map((l) => ({ load: l, ref: referenceVelocity(fit, l), diff: trackingDifference(fit, l, 1.0) })),
    warnings: testWarnings(fit, c.v1rm),
  };
});
console.log(JSON.stringify(out, null, 2));
