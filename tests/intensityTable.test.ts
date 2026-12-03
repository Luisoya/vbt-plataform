/**
 * Tabla %1RM – velocidad (nuevo método, shared/intensityTable.ts).
 * Caso de prueba de referencia de la hoja de Excel: regresión polinómica de 2.º grado V ~ %1RM
 * (=ESTIMACION.LINEAL(V; %^{1\2}; VERDADERO; VERDADERO)) con 1RMest = 136 kg. Tolerancia ±1E-6 m/s.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import {
  INTENSITY_PERCENTS,
  intensityFit,
  intensityTable,
  intensityVelocityAt,
  rowRegressionReference,
} from '../shared/intensityTable.ts';
import { curveAt, loadVelocityCurve } from '../shared/curve.ts';
import { EXERCISES } from '../shared/exercises.ts';
import { computeTest, type TestInput } from '../client/src/model.ts';
import { openDb, type DB } from '../server/db.ts';
import { createApp } from '../server/app.ts';
import { readTForceZip } from '../server/tforce.ts';
import { exportCycle, parseCsv } from '../server/export.ts';

/* ------------------------------ Caso de referencia ------------------------------ */
const ONE_RM = 136;
const LOADS = [20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
const VEL = [1.66821671, 1.40999603, 1.37193298, 1.29964066, 1.21114349, 1.14169693, 1.02180481, 0.91538429, 0.73698425, 0.66755486, 0.52991295];
const PCT = [14.7058824, 22.0588235, 29.4117647, 36.7647059, 44.1176471, 51.4705882, 58.8235294, 66.1764706, 73.5294118, 80.8823529, 88.2352941];
const POINTS = LOADS.map((load, i) => ({ load, velocity: VEL[i] }));
const EXPECTED: [number, number][] = [
  [30, 1.39701297], [35, 1.33180715], [40, 1.26501115], [45, 1.19662497], [50, 1.12664861], [55, 1.05508206], [60, 0.98192533],
  [65, 0.90717842], [70, 0.83084133], [75, 0.75291405], [80, 0.67339659], [85, 0.59228895], [90, 0.50959112],
];
const TOL = 1e-6;

const input = (pts: { load: number | string; velocity: number | string }[], extra: Partial<TestInput> = {}): TestInput => ({
  points: pts.map((p) => ({ load: String(p.load).replace('.', ','), vel: String(p.velocity).replace('.', ',') })),
  v1rm: '',
  oneRm: '',
  ...extra,
});

function expectReferenceTable(rows: { percent: number; velocity: number; load: number }[], oneRM: number) {
  expect(rows.map((r) => r.percent)).toEqual(EXPECTED.map(([p]) => p));
  rows.forEach((r, i) => {
    expect(Math.abs(r.velocity - EXPECTED[i][1])).toBeLessThanOrEqual(TOL);
    expect(r.load).toBeCloseTo((r.percent / 100) * oneRM, 9);
  });
}

describe('tabla %1RM – velocidad · caso de prueba de referencia (Excel)', () => {
  it('porcentajes de la tabla: 30–90 % de 5 en 5', () => {
    expect([...INTENSITY_PERCENTS]).toEqual([30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90]);
  });

  it('%1RM de cada carga = carga / 1RMest · 100 (escala 0–100)', () => {
    LOADS.forEach((l, i) => expect(Math.abs((l / ONE_RM) * 100 - PCT[i])).toBeLessThan(1e-7));
  });

  it('coeficientes a, b, c, R² y grados de libertad como ESTIMACION.LINEAL', () => {
    const r = intensityFit(POINTS, ONE_RM);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { a, b, c, r2, df, n } = r.fit;
    expect(Math.abs(a - -3.18036e-5)).toBeLessThan(5e-11);
    expect(Math.abs(b - -0.01097393)).toBeLessThan(5e-9);
    expect(Math.abs(c - 1.75485403)).toBeLessThan(5e-9);
    expect(Math.abs(r2! - 0.98407)).toBeLessThan(5e-6);
    expect(df).toBe(8);
    expect(n).toBe(11);
    expect(r.fit.minPercent).toBeCloseTo(14.7058824, 6);
    expect(r.fit.maxPercent).toBeCloseTo(88.2352941, 6);
  });

  it('tabla 30–90 %: velocidades esperadas (±1E-6 m/s) y carga equivalente = % · 1RM', () => {
    const t = intensityTable(POINTS, ONE_RM);
    expect(t.ok).toBe(true);
    expectReferenceTable(t.rows, ONE_RM);
    // Solo el 90 % queda fuera del rango observado (14,7–88,2 %): extrapolación ligera, se calcula y se muestra igual.
    expect(t.rows.filter((r) => r.outOfObservedRange).map((r) => r.percent)).toEqual([90]);
  });

  it('coincide con un método independiente (ecuaciones normales por la regla de Cramer)', () => {
    const X = POINTS.map((p) => (p.load / ONE_RM) * 100);
    const S = [0, 1, 2, 3, 4].map((k) => X.reduce((s, x) => s + x ** k, 0));
    const T = [0, 1, 2].map((k) => X.reduce((s, x, i) => s + x ** k * VEL[i], 0));
    const M = [[S[0], S[1], S[2]], [S[1], S[2], S[3]], [S[2], S[3], S[4]]];
    const det = (m: number[][]) =>
      m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D = det(M);
    const [c, b, a] = [0, 1, 2].map((j) => det(M.map((row, i) => row.map((v, k) => (k === j ? T[i] : v)))) / D);
    const r = intensityFit(POINTS, ONE_RM);
    if (!r.ok) throw new Error('sin ajuste');
    for (const pc of INTENSITY_PERCENTS) expect(intensityVelocityAt(r.fit, pc)).toBeCloseTo(a * pc * pc + b * pc + c, 9);
  });
});

/* ------------------------------ Validaciones ------------------------------ */
describe('tabla %1RM – velocidad · validaciones', () => {
  it('sin 1RM válido no hay tabla', () => {
    for (const rm of [null, undefined, 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const t = intensityTable(POINTS, rm);
      expect(t.ok).toBe(false);
      expect(!t.ok && t.reason).toBe('invalid-one-rm');
      expect(t.rows).toEqual([]);
    }
  });

  it('menos de 3 pares válidos o menos de 3 %1RM distintos → sin tabla', () => {
    expect(intensityTable(POINTS.slice(0, 2), ONE_RM)).toMatchObject({ ok: false, reason: 'insufficient-points', rows: [] });
    const twoDistinct = [{ load: 40, velocity: 1.3 }, { load: 40, velocity: 1.31 }, { load: 60, velocity: 1.1 }, { load: 60, velocity: 1.12 }];
    expect(intensityTable(twoDistinct, ONE_RM)).toMatchObject({ ok: false, reason: 'insufficient-points', rows: [] });
  });

  it('3 pares con 3 %1RM distintos: la parábola pasa por los 3 puntos (0 grados de libertad)', () => {
    const t = intensityFit([{ load: 40, velocity: 1.3 }, { load: 70, velocity: 1.0 }, { load: 100, velocity: 0.6 }], 120);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(t.fit.df).toBe(0);
    expect(intensityVelocityAt(t.fit, (70 / 120) * 100)).toBeCloseTo(1.0, 10);
  });

  it('excluye y lista los pares no numéricos o ≤ 0; las filas vacías no cuentan como pares', () => {
    const pts = [...POINTS, { load: 0, velocity: 1 }, { load: 50, velocity: -0.2 }, { load: Number.NaN, velocity: 1 }, { load: null, velocity: null }, { load: -5, velocity: 0 }];
    const t = intensityTable(pts, ONE_RM);
    expect(t.ok).toBe(true);
    expectReferenceTable(t.rows, ONE_RM);
    expect(t.discarded).toEqual([
      { position: 12, reason: 'carga no válida' },
      { position: 13, reason: 'velocidad no válida' },
      { position: 14, reason: 'carga no válida' },
      { position: 16, reason: 'carga y velocidad no válidas' },
    ]);
  });

  it('cada test se calcula solo con sus datos: el orden de los pares no cambia el resultado', () => {
    const a = intensityTable(POINTS, ONE_RM);
    const b = intensityTable([...POINTS].reverse(), ONE_RM);
    b.rows.forEach((r, i) => expect(r.velocity).toBeCloseTo(a.rows[i].velocity, 12));
  });
});

/* ------------------------------ En la plataforma ------------------------------ */
describe('tabla %1RM – velocidad en la interfaz (computeTest)', () => {
  it('sentadilla (VMP): usa el 1RMest de la plataforma y no la curva carga-velocidad', () => {
    // V1RM elegida para que la curva seleccionada estime exactamente 1RM = 136 kg.
    const curve0 = loadVelocityCurve(POINTS, 0.32);
    const v1rm = curveAt(curve0.fit!, ONE_RM);
    const calc = computeTest(EXERCISES.squat, input(POINTS, { v1rm: String(v1rm).replace('.', ',') }));
    const oneRM = loadVelocityCurve(POINTS, v1rm).oneRM!;
    expect(oneRM).toBeCloseTo(ONE_RM, 9);
    expectReferenceTable(calc.table, oneRM);
    expect(calc.tableMessage).toBeNull();
  });

  it('coherencia: la regresión V ~ %1RM coincide con la curva polinómica en kg en la carga equivalente (cambio de escala)', () => {
    const pts = [[40, 1.2], [60, 1.03], [80, 0.85], [100, 0.71], [120, 0.54]].map(([load, velocity]) => ({ load, velocity }));
    const curve = loadVelocityCurve(pts, 0.32);
    const calc = computeTest(EXERCISES.squat, input(pts, { v1rm: '0,32' }));
    const expected = intensityTable(pts, curve.oneRM).rows;
    calc.table.forEach((r, i) => expect(r.velocity).toBe(expected[i].velocity));
    for (const r of calc.table) expect(r.velocity).toBeCloseTo(curveAt(curve.fit!, r.load), 10);
  });

  it('press de banca (VMP): mismo método con su 1RMest', () => {
    const curve0 = loadVelocityCurve(POINTS, 0.16);
    const v1rm = curveAt(curve0.fit!, ONE_RM);
    const calc = computeTest(EXERCISES.bench, input(POINTS, { v1rm: String(v1rm).replace('.', ',') }));
    expectReferenceTable(calc.table, loadVelocityCurve(POINTS, v1rm).oneRM!);
  });

  it('sin V1RM (sin 1RMest) o con pocos pares: sin tabla y con aviso, sin inventar valores', () => {
    const a = computeTest(EXERCISES.squat, input(POINTS));
    expect(a.table).toEqual([]);
    expect(a.tableMessage).toMatch(/V1RM|velocidad en el 1RM/);
    const b = computeTest(EXERCISES.row, input(POINTS.slice(0, 2), { oneRm: '136' }));
    expect(b.table).toEqual([]);
    expect(b.tableMessage).toMatch(/al menos 3 pares/);
  });

  it('pares descartados: se informa en la tabla', () => {
    const calc = computeTest(EXERCISES.row, input([...POINTS, { load: '50', velocity: '0' }], { oneRm: '136' }));
    expectReferenceTable(calc.table, ONE_RM);
    expect(calc.tableDiscards).toMatch(/fila 12 \(velocidad no válida\)/);
  });

  it('remo tumbado (VMAX): mismo caso de prueba con el 1RM medido = 136 kg', () => {
    const calc = computeTest(EXERCISES.row, input(POINTS, { oneRm: '136' }));
    expect(EXERCISES.row.velocityVariable).toBe('VMAX');
    expectReferenceTable(calc.table, ONE_RM);
    expect(calc.equation).toMatch(/^VMAX = /);
    // Seguimiento y estado del remo usan la misma regresión individual (ya no la ecuación fija).
    const fit = intensityFit(POINTS, ONE_RM);
    if (!fit.ok) throw new Error('sin ajuste');
    expect(calc.velocityAt(68)).toBeCloseTo(intensityVelocityAt(fit.fit, 50), 12);
    expect(calc.statusReference(68)).toEqual({ ok: true, velocity: expect.closeTo(intensityVelocityAt(fit.fit, 50), 12) });
    // Estado: no extrapola fuera del %1RM observado (14,7–88,2 %); seguimiento: hasta el 100 % 1RM.
    expect(calc.statusReference(125).ok).toBe(false);
    expect(calc.velocityAt(125)).toBeCloseTo(intensityVelocityAt(fit.fit, (125 / 136) * 100), 12);
    expect(calc.velocityAt(140)).toBeNull();
    expect(rowRegressionReference(fit, 140, 'up-to-100').ok).toBe(false);
  });
});

/* ------------------------------ Remo con datos T-Force: VMAX, no VMP ------------------------------ */
describe('remo tumbado con datos T-Force: la tabla usa VMAX (no VMP)', () => {
  const FIXTURE = new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'Luis_de_Oya.zip')));
  let db: DB;
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    db = openDb(':memory:');
    app = createApp(db);
  });

  it('el Pre-test importado guarda VMAX y la tabla exportada es la regresión VMAX ~ %1RM', async () => {
    const created = await request(app).post('/api/cycles/1/exercises/row/athletes').send({ name: 'Luis', new_person: true }).expect(201);
    const id = created.body.id as number;
    const prev = (await request(app).post(`/api/athletes/${id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
    const s07 = prev.sessions.find((s: { date: string }) => s.date === '2026-10-07');
    await request(app)
      .post(`/api/athletes/${id}/tforce/confirm/${prev.token}`)
      .send({ personConfirmed: true, exerciseAliases: { [s07.exerciseRaw]: 'row' }, sessions: { [s07.key]: { action: 'import', kind: 'pre' } } })
      .expect(200);
    await request(app).put(`/api/athletes/${id}/tests/pre/params`).send({ one_rm_kg: 110 }).expect(200);

    const d = (await request(app).get(`/api/cycles/1/exercises/row/athletes/${id}`).expect(200)).body;
    const stored = d.tests.pre.points.map((p: { load_kg: number; velocity_ms: number }) => ({ load: p.load_kg, velocity: p.velocity_ms }));
    expect(stored.length).toBeGreaterThanOrEqual(3);

    // Mejor repetición de cada carga en VMAX y en VMP, leídas directamente del ZIP.
    const series = readTForceZip(FIXTURE).series.filter((s) => s.datetime.startsWith('2026-10-07'));
    const best = (load: number, k: 'vmax' | 'vmp') => Math.max(...series.filter((s) => s.loadFromName === load).flatMap((s) => s.reps.map((r) => r[k] as number)));
    for (const p of stored) {
      expect(p.velocity).toBeCloseTo(best(p.load, 'vmax'), 9);
      expect(Math.abs(p.velocity - best(p.load, 'vmp'))).toBeGreaterThan(0.01);
    }

    const files = unzipSync(exportCycle(db, 1).data);
    const rows = parseCsv(strFromU8(files['intensity_table.csv'])).filter((r) => r.athlete_id === String(id) && r.test === 'pre');
    const expected = intensityTable(stored, 110).rows;
    expect(rows.map((r) => Number(r.percent))).toEqual([...INTENSITY_PERCENTS]);
    rows.forEach((r, i) => expect(Number(r.velocity_ms)).toBeCloseTo(expected[i].velocity, 12));
    const withVmp = intensityTable(stored.map((p: { load: number }) => ({ load: p.load, velocity: best(p.load, 'vmp') })), 110).rows;
    expect(rows.some((r, i) => Math.abs(Number(r.velocity_ms) - withVmp[i].velocity) > 0.01)).toBe(true);
  });
});
