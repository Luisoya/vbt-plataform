/**
 * Pruebas de la actualización v2.1:
 *  - Renombrar temporadas y ciclos; eliminación de ciclos sin huérfanos (incluidas las repeticiones).
 *  - Comparación lineal / polinómico y criterio de selección (datos con resultado conocido).
 *  - Pérdida de velocidad dentro de la serie.
 *  - Importación con repeticiones individuales, orden de series y detalle de sesión (VMP / VMAX según ejercicio).
 *  - Estadística descriptiva, regresión y construcción de observaciones del módulo científico.
 *  - Migración v5 → v6.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MIGRATIONS, openDb, SCHEMA_VERSION, type DB } from '../server/db.ts';
import { createApp } from '../server/app.ts';
import { readTForceZip } from '../server/tforce.ts';
import { exportCycle, parseCsv, restoreCycle } from '../server/export.ts';
import { estimateOneRM, linearFit, linearStatusReference, percentTable, seriesVelocityLoss } from '../shared/calc.ts';
import { loadVelocityCurve, polyLoadAtVelocity } from '../shared/curve.ts';
import { strFromU8, unzipSync } from 'fflate';
import {
  compareModels,
  fDistUpperTail,
  isDecreasingInRange,
  linearModel,
  MODEL_SELECTION,
  polyModel,
  selectByAdjustedR2,
} from '../shared/modelSelection.ts';
import { describe as describeStats, linearRegression } from '../shared/stats.ts';
import { buildObservations, selectPairs, type AnalysisData } from '../shared/analysis.ts';

const FIXTURE = new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'Luis_de_Oya.zip')));

let db: DB;
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  db = openDb(':memory:');
  app = createApp(db);
});
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const pts = (arr: number[][]) => arr.map(([load, velocity]) => ({ load, velocity }));

async function addAthlete(cycleId: number, exercise: string, name: string) {
  const r = await request(app).post(`/api/cycles/${cycleId}/exercises/${exercise}/athletes`).send({ name, new_person: true });
  expect(r.status).toBe(201);
  return r.body as { id: number; person_id: number };
}

/** Importa el ZIP real completo (Pre-test 07/10 + 5 entrenamientos) en un deportista de sentadilla. */
async function importFixture(athleteId: number) {
  const prev = (await request(app).post(`/api/athletes/${athleteId}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
  const sessions = Object.fromEntries(
    prev.sessions.map((s: { key: string; date: string; training: { proposal: { series: string[] } } }) => [
      s.key,
      s.date === '2026-10-23' ? { action: 'import', kind: 'training', mainSeries: s.training.proposal.series } : { action: 'import' },
    ]),
  );
  return (await request(app).post(`/api/athletes/${athleteId}/tforce/confirm/${prev.token}`).send({ personConfirmed: true, sessions }).expect(200)).body;
}

/* ============================== Bloque 1: temporadas y ciclos ============================== */
describe('renombrar temporadas y ciclos', () => {
  it('renombra una temporada sin crear otra ni cambiar el año ni sus ciclos', async () => {
    const before = (await request(app).get('/api/seasons').expect(200)).body;
    const s = before[0];
    const r = await request(app).patch(`/api/seasons/${s.id}`).send({ name: '  Temporada   de prueba ' }).expect(200);
    expect(r.body).toMatchObject({ id: s.id, year: s.year, name: 'Temporada de prueba' });
    const after = (await request(app).get('/api/seasons').expect(200)).body;
    expect(after).toHaveLength(before.length);
    expect(after[0].cycle_count).toBe(before[0].cycle_count);
    // El nuevo nombre aparece en todas las vistas que lo usan (ciclo → temporada).
    expect((await request(app).get('/api/cycles/1').expect(200)).body.season.name).toBe('Temporada de prueba');
  });

  it('renombra un ciclo sin tocar su número, temporada ni datos', async () => {
    const a = await addAthlete(1, 'squat', 'Ana');
    await request(app).post(`/api/athletes/${a.id}/tests/pre/points`).send({ load_kg: 40, velocity_ms: 1 }).expect(201);
    const r = await request(app).patch('/api/cycles/1').send({ name: 'Mesociclo de fuerza' }).expect(200);
    expect(r.body).toMatchObject({ id: 1, number: 1, name: 'Mesociclo de fuerza' });
    expect((await request(app).get('/api/cycles').expect(200)).body.map((c: { name: string }) => c.name)).toContain('Mesociclo de fuerza');
    expect(count('test_points')).toBe(1);
    expect(count('cycles')).toBe(2);
  });

  it('validación: nombre vacío, demasiado largo o no textual → 400; inexistente → 404 (nada cambia)', async () => {
    await request(app).patch('/api/cycles/1').send({ name: '   ' }).expect(400);
    await request(app).patch('/api/cycles/1').send({ name: 'x'.repeat(81) }).expect(400);
    await request(app).patch('/api/cycles/1').send({ name: 5 }).expect(400);
    await request(app).patch('/api/seasons/1').send({}).expect(400);
    await request(app).patch('/api/cycles/999').send({ name: 'A' }).expect(404);
    await request(app).patch('/api/seasons/999').send({ name: 'A' }).expect(404);
    expect((await request(app).get('/api/cycles/1').expect(200)).body.name).toBe('Ciclo de entrenamiento 1');
  });

  it('eliminar un ciclo con sesiones importadas borra también series y repeticiones (sin huérfanos)', async () => {
    const a = await addAthlete(1, 'squat', 'Luis');
    await importFixture(a.id);
    expect(count('tforce_reps')).toBeGreaterThan(0);
    await request(app).delete('/api/cycles/1').send({ confirm_cycle_id: 1, confirm_season_id: 1 }).expect(200);
    for (const t of ['athletes', 'test_points', 'test_params', 'sessions', 'status_entries', 'tforce_series', 'tforce_reps']) expect(count(t)).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(count('cycles')).toBe(1); // el ciclo 2 sigue
  });
});

/* ============================== Bloque 2: comparación de modelos ============================== */
describe('distribución F (valores críticos tabulados)', () => {
  it.each([
    [4.9646, 1, 10, 0.05],
    [10.128, 1, 3, 0.05],
    [18.513, 1, 2, 0.05],
    [34.116, 1, 3, 0.01],
    [3.4928, 2, 20, 0.05],
    [1, 1, 1, 0.5],
  ])('P(F(%d,%d) ≥ %f) ≈ %f', (F, d1, d2, p) => {
    expect(fDistUpperTail(F, d1, d2)).toBeCloseTo(p, 4);
  });
  it('F = 0 → p = 1', () => expect(fDistUpperTail(0, 1, 5)).toBe(1));
});

describe('comparación lineal / polinómico y criterio de selección', () => {
  it('el ajuste lineal coincide con linearFit (a, b, R²) y el R² ajustado con el cálculo a mano', () => {
    const p = pts([[20, 1.5], [40, 1.3], [60, 1.05], [80, 0.82]]);
    const lf = linearFit(p);
    const lm = linearModel(p)!;
    if (!lf.ok) throw new Error('fit');
    expect(lm.coef[0]).toBeCloseTo(lf.a, 12);
    expect(lm.coef[1]).toBeCloseTo(lf.b, 12);
    expect(lm.r2).toBeCloseTo(lf.r2 as number, 12);
    // R²aj = 1 − (1 − R²)(n − 1)/(n − 2)
    expect(lm.r2adj).toBeCloseTo(1 - ((1 - (lf.r2 as number)) * 3) / 2, 12);
  });

  it('recupera exactamente un polinomio conocido', () => {
    const f = (x: number) => 2 - 0.004 * x - 0.0001 * x * x;
    const pm = polyModel(pts([10, 20, 30, 40, 50, 60].map((x) => [x, f(x)])))!;
    expect(pm.coef[0]).toBeCloseTo(2, 9);
    expect(pm.coef[1]).toBeCloseTo(-0.004, 9);
    expect(pm.coef[2]).toBeCloseTo(-0.0001, 9);
    expect(pm.r2).toBeCloseTo(1, 12);
  });

  it('regla única: casos A–D (sin umbral mínimo de mejora)', () => {
    expect(selectByAdjustedR2(0.91, 0.94)).toBe('poly2'); // A: polinómico mayor
    expect(selectByAdjustedR2(0.95, 0.92)).toBe('linear'); // B: lineal mayor
    expect(selectByAdjustedR2(0.93, 0.93)).toBe('linear'); // C: iguales → lineal
    expect(selectByAdjustedR2(0.92, 0.925)).toBe('poly2'); // D: mejora 0,005 < antiguo umbral 0,05 → polinómico
  });

  it('compareModels aplica exactamente la regla del R² ajustado (sin otros criterios)', () => {
    const noise = [0.01, -0.012, 0.008, -0.006, 0.011, -0.009, 0.004];
    const c = compareModels(pts([20, 30, 40, 50, 60, 70, 80].map((x, i) => [x, 1.8 - 0.012 * x + noise[i]])));
    expect(c.poly).not.toBeNull();
    expect(c.selected).toBe(c.poly!.r2adj! > c.linear!.r2adj! ? 'poly2' : 'linear');
    expect(MODEL_SELECTION).toEqual({ smallSampleDf: 5 }); // ya no existen umbrales de selección
  });

  it('curvatura clara → polinómico (mayor R² ajustado)', () => {
    const noise = [0.004, -0.003, 0.002, -0.004, 0.003, -0.002, 0.001, -0.001];
    const f = (x: number) => 0.3 + 0.0002 * (x - 82) ** 2;
    const c = compareModels(pts([10, 20, 30, 40, 50, 60, 70, 80].map((x, i) => [x, f(x) + noise[i]])));
    expect(c.selected).toBe('poly2');
    expect(c.poly!.r2adj!).toBeGreaterThan(c.linear!.r2adj!);
  });

  it('caso real (test progresivo 07/10): ΔR²aj = 0,018 (< antiguo umbral 0,05) → polinómico', () => {
    const c = compareModels(pts([[20, 1.56], [40, 1.32], [60, 1.10], [80, 0.79], [90, 0.61], [95, 0.44], [100, 0.35]]));
    expect(c.fTest!.p).toBeCloseTo(0.0142, 3);
    expect(c.deltaR2adj!).toBeCloseTo(0.0178, 3);
    expect(c.selected).toBe('poly2');
  });

  it('n = 4 y 4 cargas: el polinómico se compara (ya no exige 5 observaciones ni 4 cargas distintas)', () => {
    const a = compareModels(pts([[20, 1.5], [40, 1.2], [60, 0.95], [80, 0.6]]));
    expect(a.polyNotEvaluated).toBeNull();
    expect(a.selected).toBe(a.poly!.r2adj! > a.linear!.r2adj! ? 'poly2' : 'linear');
    // Cargas duplicadas (3 distintas, 6 observaciones): también se compara.
    const b = compareModels(pts([[20, 1.5], [20, 1.52], [40, 1.2], [40, 1.18], [60, 0.9], [60, 0.92]]));
    expect(b.polyNotEvaluated).toBeNull();
    expect(b.selected).toBe(b.poly!.r2adj! > b.linear!.r2adj! ? 'poly2' : 'linear');
  });

  it('R² ajustado no calculable (n = 3: sin grados de libertad) → se mantiene el tratamiento: lineal', () => {
    const c = compareModels(pts([[20, 1.5], [40, 1.2], [60, 0.8]]));
    expect(c.poly!.r2adj).toBeNull();
    expect(c.selected).toBe('linear');
    expect(c.polyNotEvaluated).toMatch(/R² ajustado no calculable/);
  });

  it('la monotonía ya no condiciona la selección (solo se informa)', () => {
    const f = (x: number) => 0.5 + 0.0004 * (x - 50) ** 2; // U con mínimo en 50 kg
    const noise = [0.003, -0.002, 0.001, -0.003, 0.002, -0.001, 0.002];
    const c = compareModels(pts([20, 30, 40, 50, 60, 70, 80].map((x, i) => [x, f(x) + noise[i]])));
    expect(c.polyDecreasing).toBe(false);
    expect(isDecreasingInRange(c.poly!)).toBe(false);
    expect(c.selected).toBe('poly2');
  });

  it('datos degenerados: velocidades iguales, cargas iguales, valores no numéricos o negativos', () => {
    expect(compareModels(pts([[20, 1], [40, 1], [60, 1], [80, 1], [100, 1]])).reasons[0]).toMatch(/R² no es calculable/);
    expect(compareModels(pts([[50, 1], [50, 0.9], [50, 0.8]])).linear).toBeNull();
    const c = compareModels([
      { load: 20, velocity: 1.5 },
      { load: null, velocity: 1.3 },
      { load: 60, velocity: NaN },
      { load: -10, velocity: 1 },
      { load: 80, velocity: 0.8 },
    ]);
    expect(c.n).toBe(2);
    expect(c.selected).toBe('linear');
  });

  it('el polinomio exacto (SSres = 0): sin prueba F inventada; R²aj = 1 > lineal → polinómico', () => {
    const f = (x: number) => 2 - 0.004 * x - 0.0001 * x * x;
    const c = compareModels(pts([10, 20, 30, 40, 50, 60].map((x) => [x, f(x)])));
    expect(c.fTest).toBeNull();
    expect(c.selected).toBe('poly2');
  });
});

/* ============================== Pérdida de velocidad ============================== */
describe('pérdida de velocidad dentro de la serie', () => {
  it('ejemplo del documento: 1,00 / 0,95 / 0,90 → 0 / 5 / 10 %', () => {
    const r = seriesVelocityLoss([1.0, 0.95, 0.9]);
    expect(r.losses.map((x) => Number(x!.toFixed(10)))).toEqual([0, 5, 10]);
    expect(r.bestIndex).toBe(0);
    expect(r.seriesLoss).toBeCloseTo(10, 10);
    expect(r.lossPerRep).toBeCloseTo(5, 10);
  });
  it('la referencia es la repetición más rápida aunque no sea la primera', () => {
    const r = seriesVelocityLoss([0.97, 1.03, 0.97, 0.9]); // serie real 16/10 64 kg (aprox.)
    expect(r.bestIndex).toBe(1);
    expect(r.losses[1]).toBe(0);
    expect(r.losses[0]).toBeCloseTo(((1.03 - 0.97) / 1.03) * 100, 10);
    expect(r.seriesLoss).toBeCloseTo(((1.03 - 0.9) / 1.03) * 100, 10);
  });
  it('repeticiones no válidas no reciben porcentaje y no sirven de referencia', () => {
    const r = seriesVelocityLoss([null, 0, 0.8, -1, 0.6]);
    expect(r.best).toBe(0.8);
    expect(r.losses).toEqual([null, null, 0, null, expect.closeTo(25, 10)]);
    expect(r.invalidCount).toBe(3);
    expect(seriesVelocityLoss([null, 0]).losses).toEqual([null, null]);
    expect(seriesVelocityLoss([0.9]).lossPerRep).toBeNull();
  });
});

/* ============================== Bloque 3: importación con repeticiones ============================== */
describe('importación T-Force con repeticiones individuales', () => {
  it('guarda todas las repeticiones de las 47 series con su orden, VMP, VMAX y potencia', async () => {
    const parsed = readTForceZip(FIXTURE);
    const totalReps = parsed.series.reduce((t, s) => t + s.reps.length, 0);
    const a = await addAthlete(1, 'squat', 'Luis');
    await importFixture(a.id);
    expect(count('tforce_series')).toBe(47);
    expect(count('tforce_reps')).toBe(totalReps);
    // Cada serie conserva tantas repeticiones como su rep_count, numeradas 1..n.
    const bad = db
      .prepare(
        `SELECT t.id FROM tforce_series t LEFT JOIN tforce_reps r ON r.series_id = t.id GROUP BY t.id
          HAVING COUNT(r.id) <> t.rep_count OR MIN(r.rep_number) <> 1 OR MAX(r.rep_number) <> t.rep_count`,
      )
      .all();
    expect(bad).toEqual([]);
    // Serie de 16 repeticiones del 07/10: valores originales de la hoja SUBIDAS.
    const s16 = parsed.series.find((s) => s.reps.length === 16)!;
    const row = db.prepare("SELECT id FROM tforce_series WHERE series_datetime = '2026-10-07T18:38:08'").get() as { id: number };
    const reps = db.prepare('SELECT * FROM tforce_reps WHERE series_id = ? ORDER BY rep_number').all(row.id) as Array<Record<string, number>>;
    expect(reps.map((r) => r.vmp_ms)).toEqual(s16.reps.map((r) => r.vmp));
    expect(reps.map((r) => r.vmax_ms)).toEqual(s16.reps.map((r) => r.vmax));
    expect(reps.every((r) => r.mean_propulsive_power_w > 0)).toBe(true);
    // Orden de las series dentro de cada sesión: 1..n según la hora del archivo.
    const orders = db.prepare('SELECT session_key, series_order, series_datetime FROM tforce_series ORDER BY session_key, series_datetime').all() as Array<{
      session_key: string;
      series_order: number;
    }>;
    const bySession = new Map<string, number[]>();
    for (const o of orders) bySession.set(o.session_key, [...(bySession.get(o.session_key) ?? []), o.series_order]);
    for (const list of bySession.values()) expect(list).toEqual(list.map((_, i) => i + 1));
  });

  it('detalle de sesión: 3 series principales + aproximaciones, solo VMP en sentadilla y orden real', async () => {
    const a = await addAthlete(1, 'squat', 'Luis');
    await importFixture(a.id);
    const ath = (await request(app).get(`/api/cycles/1/exercises/squat/athletes/${a.id}`).expect(200)).body;
    const s14 = ath.sessions.find((s: { label_or_date: string }) => s.label_or_date === '14/10/2026');
    const d = (await request(app).get(`/api/athletes/${a.id}/sessions/${s14.id}/detail`).expect(200)).body;
    expect(d.has_detail).toBe(true);
    expect(d.velocity_type).toBe('VMP');
    expect(d.order_uncertain).toBe(false);
    expect(d.series).toHaveLength(7);
    expect(d.series.map((s: { series_order: number }) => s.series_order)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const main = d.series.filter((s: { role: string }) => s.role.startsWith('main'));
    expect(main).toHaveLength(3);
    expect(main[0].role).toBe('main-first');
    expect(main.map((s: { reps: unknown[] }) => s.reps.length)).toEqual([8, 8, 8]);
    // La fila resumen procede de la 1.ª serie principal: V1 = máx. y V2 = última repetición de esa serie.
    const v = main[0].reps.map((r: { velocity_ms: number }) => r.velocity_ms);
    expect(Math.max(...v)).toBeCloseTo(s14.v1_ms, 12);
    expect(v[v.length - 1]).toBeCloseTo(s14.v2_ms, 12);
    // Solo se envía la velocidad del ejercicio (VMP), igual a la columna vmp_ms guardada.
    const raw = db.prepare('SELECT vmp_ms FROM tforce_reps WHERE series_id = ? ORDER BY rep_number').all(main[0].id) as Array<{ vmp_ms: number }>;
    expect(v).toEqual(raw.map((r) => r.vmp_ms));
    expect(Object.keys(main[0].reps[0]).sort()).toEqual(['load_kg', 'rep_number', 'velocity_ms']);
  });

  it('remo tumbado: el detalle usa VMAX, nunca VMP', async () => {
    const a = await addAthlete(1, 'row', 'Rita');
    const sid = Number(
      db.prepare(
        `INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime, load_kg, rep_count,
           velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at, series_order)
         VALUES (?, ?, 'row', 'f.xls', 'h', 'k', 'training', '2026-10-01T10:00:00', 30, 2, 'VMAX', 2.1, 2.1, 1.9, 'main-first', 'x', 1)`,
      ).run(a.id, a.person_id).lastInsertRowid,
    );
    db.prepare('INSERT INTO tforce_reps (series_id, rep_number, load_kg, vmp_ms, vmax_ms) VALUES (?, 1, 30, 1.1, 2.1), (?, 2, 30, 1.0, 1.9)').run(sid, sid);
    const ses = Number(
      db.prepare("INSERT INTO sessions (athlete_id, label_or_date, load_kg, v1_ms, v2_ms, position, source, source_series_id) VALUES (?, '01/10/2026', 30, 2.1, 1.9, 1, 'tforce', ?)")
        .run(a.id, sid).lastInsertRowid,
    );
    const d = (await request(app).get(`/api/athletes/${a.id}/sessions/${ses}/detail`).expect(200)).body;
    expect(d.velocity_type).toBe('VMAX');
    expect(d.series[0].reps.map((r: { velocity_ms: number }) => r.velocity_ms)).toEqual([2.1, 1.9]);
    const an = (await request(app).get('/api/analysis/data?exercise=row').expect(200)).body;
    expect(an.velocity_type).toBe('VMAX');
    expect(an.reps.map((r: { velocity_ms: number }) => r.velocity_ms)).toEqual([2.1, 1.9]);
  });

  it('sesiones manuales y sesiones importadas antes de la v2.1 informan de que no tienen detalle', async () => {
    const a = await addAthlete(1, 'squat', 'Luis');
    const manual = (await request(app).post(`/api/athletes/${a.id}/sessions`).send({ label_or_date: 'S1', load_kg: 50, v1_ms: 1, v2_ms: 0.8 }).expect(201)).body;
    const m = (await request(app).get(`/api/athletes/${a.id}/sessions/${manual.id}/detail`).expect(200)).body;
    expect(m).toMatchObject({ has_detail: false, series: [] });
    expect(m.reason).toMatch(/manualmente/);
    await importFixture(a.id);
    db.prepare('DELETE FROM tforce_reps').run(); // simula una importación anterior a la v2.1 (sin repeticiones)
    const ses = db.prepare("SELECT id FROM sessions WHERE source = 'tforce' LIMIT 1").get() as { id: number };
    const old = (await request(app).get(`/api/athletes/${a.id}/sessions/${ses.id}/detail`).expect(200)).body;
    expect(old.has_detail).toBe(false);
    expect(old.reason).toMatch(/antes de la versión 2.1/);
    expect(old.series.length).toBeGreaterThan(0); // las series resumidas siguen ahí
    await request(app).get(`/api/athletes/${a.id}/sessions/99999/detail`).expect(404);
  });

  it('exportar y reconstruir el ciclo conserva las repeticiones', async () => {
    const a = await addAthlete(1, 'squat', 'Luis');
    await importFixture(a.id);
    const n = count('tforce_reps');
    const { data } = exportCycle(db, 1);
    const db2 = openDb(':memory:');
    const cid = restoreCycle(db2, data);
    const n2 = (db2.prepare('SELECT COUNT(*) AS n FROM tforce_reps r JOIN tforce_series t ON t.id = r.series_id JOIN athletes a ON a.id = t.athlete_id WHERE a.cycle_id = ?').get(cid) as { n: number }).n;
    expect(n2).toBe(n);
  });
});

/* ============================== Migración v5 → v6 ============================== */
describe('migración v5 → v6', () => {
  it('conserva las series existentes, calcula su orden, no inventa repeticiones y hace copia de seguridad', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbt-v6-'));
    const file = path.join(dir, 'vbt.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = OFF');
    for (const m of MIGRATIONS.filter((x) => x.version <= 5)) {
      m.up(raw);
      raw.pragma(`user_version = ${m.version}`);
    }
    raw.exec(`
      INSERT INTO seasons (id, year, name, created_at) VALUES (1, 2026, 'Temporada 2026', '2026-01-01');
      INSERT INTO cycles (id, name, created_at, season_id, number) VALUES (1, 'Ciclo 1', '2026-01-01', 1, 1);
      INSERT INTO persons (id, name, created_at) VALUES (1, 'P', 'x');
      INSERT INTO athletes (id, cycle_id, exercise, name, person_id) VALUES (1, 1, 'squat', 'P', 1);
      INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime, load_kg, rep_count,
        velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at) VALUES
        (1, 1, 'squat', 'b.xls', 'h2', 'K', 'training', '2026-10-01T10:05:00', 60, 3, 'VMP', 1, 1, 0.9, 'main', 'x'),
        (1, 1, 'squat', 'a.xls', 'h1', 'K', 'training', '2026-10-01T10:00:00', 40, 3, 'VMP', 1.2, 1.2, 1.1, 'other', 'x'),
        (1, 1, 'squat', 'c.xls', 'h3', 'L', 'training', '2026-10-03T10:00:00', 60, 3, 'VMP', 1, 1, 0.9, 'main', 'x');
    `);
    raw.close();
    const db6 = openDb(file);
    expect(db6.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const rows = db6.prepare('SELECT file_name, series_order FROM tforce_series ORDER BY file_name').all();
    expect(rows).toEqual([
      { file_name: 'a.xls', series_order: 1 },
      { file_name: 'b.xls', series_order: 2 },
      { file_name: 'c.xls', series_order: 1 },
    ]);
    expect((db6.prepare('SELECT COUNT(*) AS n FROM tforce_reps').get() as { n: number }).n).toBe(0);
    expect(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.includes('-v5-'))).toBe(true);
    db6.close();
  });
});

/* ============================== Bloque 4: estadística y análisis ============================== */
describe('estadística descriptiva y regresión', () => {
  it('media, DE muestral y CV con valores conocidos', () => {
    const d = describeStats([2, 4, 4, 4, 5, 5, 7, 9]);
    expect(d.n).toBe(8);
    expect(d.mean).toBe(5);
    expect(d.sd).toBeCloseTo(Math.sqrt(32 / 7), 12); // muestral (n − 1)
    expect(d.cv).toBeCloseTo((Math.sqrt(32 / 7) / 5) * 100, 10);
  });
  it('CV no calculable → null (nunca 0); n = 1 → sin DE', () => {
    expect(describeStats([-1, 1]).cv).toBeNull(); // media 0
    expect(describeStats([0, 0, 0]).cv).toBeNull();
    expect(describeStats([3])).toMatchObject({ n: 1, mean: 3, sd: null, cv: null });
    expect(describeStats([])).toMatchObject({ n: 0, mean: null });
  });
  it('regresión exacta, insuficiente y sin variabilidad en X', () => {
    const r = linearRegression([1, 2, 3, 4], [3, 5, 7, 9]);
    expect(r).toMatchObject({ ok: true, n: 4 });
    if (r.ok) {
      expect(r.a).toBeCloseTo(1, 12);
      expect(r.b).toBeCloseTo(2, 12);
      expect(r.r2).toBeCloseTo(1, 12);
    }
    expect(linearRegression([1, 2], [1, 2])).toMatchObject({ ok: false });
    const flat = linearRegression([5, 5, 5, 5], [1, 2, 3, 4]);
    expect(flat.ok).toBe(false);
    if (!flat.ok) expect(flat.reason).toMatch(/variabilidad/);
    // Y constante: recta horizontal, R² no calculable (null)
    const yc = linearRegression([1, 2, 3], [2, 2, 2]);
    expect(yc).toMatchObject({ ok: true, b: 0, r2: null });
  });
  it('un valor extremo no se elimina automáticamente', () => {
    const r = linearRegression([1, 2, 3, 4, 5], [1, 2, 3, 4, 50]);
    expect(r.n).toBe(5);
  });
});

describe('módulo científico: observaciones, filtros y descartes', () => {
  const athlete = (id: number, person: number, cycle: number, oneRm: number | null) => ({
    athlete_id: id, person_id: person, person_name: `P${person}`, cycle_id: cycle, cycle_name: `C${cycle}`, season_id: 1, season_name: 'T',
    one_rm_pre_kg: oneRm, one_rm_source: null,
  });
  const data: AnalysisData = {
    exercise: 'squat',
    velocity_type: 'VMP',
    athletes: [athlete(1, 1, 1, 100), athlete(2, 2, 1, null)],
    series: [
      { series_id: 10, athlete_id: 1, session_key: 'A', session_kind: 'training', series_datetime: '2026-10-01T10:00:00', series_order: 1, load_kg: 60, rep_count: 3, role: 'main-first', file_name: 'a' },
      { series_id: 11, athlete_id: 2, session_key: 'B', session_kind: 'pre', series_datetime: '2026-10-05T10:00:00', series_order: 1, load_kg: 40, rep_count: 2, role: 'curve', file_name: 'b' },
    ],
    reps: [
      { rep_id: 1, series_id: 10, rep_number: 1, load_kg: 60, velocity_ms: 0.9, power_w: 500 },
      { rep_id: 2, series_id: 10, rep_number: 2, load_kg: 60, velocity_ms: 1.0, power_w: 520 },
      { rep_id: 3, series_id: 10, rep_number: 3, load_kg: 60, velocity_ms: 0.8, power_w: null },
      { rep_id: 4, series_id: 11, rep_number: 1, load_kg: 40, velocity_ms: 1.2, power_w: 400 },
      { rep_id: 5, series_id: 11, rep_number: 2, load_kg: 40, velocity_ms: null, power_w: 390 },
    ],
    sessions: [
      { session_id: 1, athlete_id: 1, label_or_date: '01/10/2026', session_datetime: '2026-10-01T10:00:00', load_kg: 60, v1_ms: 1.0, v2_ms: 0.8, source: 'tforce', session_key: 'A' },
      { session_id: 2, athlete_id: 2, label_or_date: 'Sesión 1', session_datetime: null, load_kg: 50, v1_ms: 1.1, v2_ms: null, source: 'manual', session_key: null },
    ],
  };
  const labels = {};
  const all = { seasonIds: null, cycleIds: null, personIds: null, kinds: null, from: null, to: null };

  it('repeticiones: pérdida respecto a la más rápida de SU serie, %1RM y potencia ausentes con motivo', () => {
    const obs = buildObservations(data, 'rep');
    expect(obs).toHaveLength(5);
    const vl = obs.filter((o) => o.id.startsWith('r') && o.athlete.athlete_id === 1).map((o) => o.values.vl_rep);
    expect((vl as number[]).map((x) => Number(x.toFixed(6)))).toEqual([10, 0, 20]);
    expect(obs[0].values.pct1rm).toBe(60);
    expect(obs[3].values.pct1rm).toEqual({ missing: expect.stringMatching(/1RM/) });
    const ds = selectPairs(obs, 'load', 'velocity', all, labels);
    expect(ds.obs).toHaveLength(4);
    expect(ds.discarded).toEqual([{ reason: expect.stringMatching(/VMP no válida/), count: 1 }]);
    const p = selectPairs(obs, 'velocity', 'power', all, labels);
    expect(p.obs).toHaveLength(3);
  });

  it('series y sesiones: variables de su nivel, sin agregaciones implícitas', () => {
    const s = buildObservations(data, 'series');
    expect(s[0].values.series_velocity).toBe(1.0);
    expect(s[0].values.vl_series).toBeCloseTo(20, 10);
    expect(s[0].values.vl_per_rep).toBeCloseTo(10, 10);
    expect(s[0].values.rep_count).toBe(3);
    const ses = buildObservations(data, 'session');
    expect(ses[0].values).toMatchObject({ load: 60, v1: 1, v2: 0.8, n_series: 1, n_reps: 3 });
    expect(ses[0].values.vl_session).toBeCloseTo(20, 10);
    expect(ses[1].values.n_series).toEqual({ missing: expect.stringMatching(/manual/) });
    expect(ses[1].date).toBeNull();
  });

  it('filtros: deportista, tipo de sesión y fechas (sin fecha → descartada con motivo)', () => {
    const obs = buildObservations(data, 'rep');
    expect(selectPairs(obs, 'load', 'velocity', { ...all, personIds: [1] }, labels).obs).toHaveLength(3);
    expect(selectPairs(obs, 'load', 'velocity', { ...all, kinds: ['pre'] }, labels).obs).toHaveLength(1);
    expect(selectPairs(obs, 'load', 'velocity', { ...all, from: '2026-10-02' }, labels).obs).toHaveLength(1);
    const ses = buildObservations(data, 'session');
    const f = selectPairs(ses, 'load', 'v1', { ...all, from: '2026-01-01' }, labels);
    expect(f.obs).toHaveLength(1);
    expect(f.discarded[0].reason).toMatch(/sin fecha/);
  });

  it('API: datos de análisis de un único ejercicio con el contexto del deportista y el 1RM del Pre-test', async () => {
    const a = await addAthlete(1, 'squat', 'Luis');
    await importFixture(a.id);
    await addAthlete(1, 'bench', 'Otro');
    const r = (await request(app).get('/api/analysis/data?exercise=squat').expect(200)).body;
    expect(r.velocity_type).toBe('VMP');
    expect(r.athletes).toHaveLength(1);
    expect(r.athletes[0].one_rm_pre_kg).toBeGreaterThan(100); // recta del test 07/10 con V1RM 0,32
    expect(r.series).toHaveLength(47);
    expect(r.reps).toHaveLength(count('tforce_reps'));
    expect(r.sessions).toHaveLength(5);
    expect((await request(app).get('/api/analysis/data?exercise=bench').expect(200)).body.reps).toHaveLength(0);
    await request(app).get('/api/analysis/data?exercise=foo').expect(400);
  });
});

/* ============================== Curva con el modelo seleccionado ============================== */
describe('curva carga-velocidad con el modelo seleccionado (1RM, tablas, seguimiento, estado, exportación)', () => {
  // Parábola cóncava decreciente en 20–100 kg con un pequeño ruido → polinómico (mayor R² ajustado).
  const f = (x: number) => 1.8 - 0.006 * x - 0.00008 * x * x;
  const noise = [0.004, -0.003, 0.002, -0.004, 0.003, -0.002];
  const P = pts([20, 35, 50, 65, 80, 100].map((x, i) => [x, f(x) + noise[i]]));

  it('lineal seleccionado: resultados idénticos a las funciones existentes', () => {
    const lin = pts([[40, 1.2], [60, 1.02], [80, 0.86], [100, 0.7], [120, 0.55]]);
    const c = loadVelocityCurve(lin, 0.32);
    const lf = linearFit(lin);
    expect(c.model).toBe(c.comparison.selected);
    if (c.model === 'linear') {
      expect(c.oneRM).toBe(estimateOneRM(lf, 0.32));
      expect(c.table).toEqual(percentTable(lf, c.oneRM));
      expect(c.velocityAt(70)).toBe(lf.ok ? lf.a + lf.b * 70 : null);
      expect(c.statusReference(70)).toEqual(linearStatusReference(lf, 70));
    }
  });

  it('polinómico seleccionado: 1RM = raíz de la rama decreciente; tabla, seguimiento y estado con la parábola', () => {
    const c = loadVelocityCurve(P, 0.32);
    expect(c.model).toBe('poly2');
    expect(c.valid).toBe(true);
    const [a, b, cc] = c.fit!.coef;
    const at = (x: number) => a + b * x + cc * x * x;
    // 1RM: la curva vale V1RM en el 1RM y es decreciente en ese punto.
    expect(at(c.oneRM!)).toBeCloseTo(0.32, 10);
    expect(b + 2 * cc * c.oneRM!).toBeLessThan(0);
    // Sin ruido, la raíz exacta de 1,8 − 0,006x − 0,00008x² = 0,32 es (−0,006 + √0,0005096)/0,00016 ≈ 103,59 kg.
    expect(c.oneRM!).toBeCloseTo(103.6, 0);
    expect(c.table).toHaveLength(9);
    for (const r of c.table) {
      expect(r.load).toBeCloseTo((r.percent / 100) * c.oneRM!, 10);
      expect(r.velocity).toBeCloseTo(at(r.load), 12);
    }
    expect(c.velocityAt(70)).toBeCloseTo(at(70), 12);
    expect(c.statusReference(70)).toEqual({ ok: true, velocity: expect.closeTo(at(70), 12) });
    expect(c.statusReference(110)).toMatchObject({ ok: false, reason: expect.stringMatching(/fuera del rango/) });
  });

  it('polinómico seleccionado no decreciente → curva no válida: sin 1RM, sin tabla, sin referencias (como la recta con pendiente positiva)', () => {
    const g = (x: number) => 0.5 + 0.0004 * (x - 50) ** 2;
    const n2 = [0.003, -0.002, 0.001, -0.003, 0.002, -0.001, 0.002];
    const c = loadVelocityCurve(pts([20, 30, 40, 50, 60, 70, 80].map((x, i) => [x, g(x) + n2[i]])), 0.32);
    expect(c.model).toBe('poly2');
    expect(c.valid).toBe(false);
    expect(c.oneRM).toBeNull();
    expect(c.table).toEqual([]);
    expect(c.velocityAt(50)).toBeNull();
    expect(c.statusReference(50).ok).toBe(false);
    expect(c.warnings).toContain('non-decreasing-poly');
  });

  it('polinómico que no alcanza la V1RM en su rama decreciente → 1RM no estimado', () => {
    // Convexa con vértice en 60 kg y mínimo 0,98 m/s: nunca llega a 0,32 m/s.
    const fit = { model: 'poly2' as const, n: 6, k: 2, coef: [1.7, -0.024, 0.0002], r2: 1, r2adj: 1, sse: 0, see: 0, minLoad: 20, maxLoad: 100 };
    expect(polyLoadAtVelocity(fit, 0.32)).toBeNull();
    // Velocidad alcanzable: raíz de la rama decreciente (izquierda del vértice en 60 kg).
    const x = polyLoadAtVelocity(fit, 1.2)!;
    expect(1.7 - 0.024 * x + 0.0002 * x * x).toBeCloseTo(1.2, 10);
    expect(x).toBeLessThan(60);
  });

  it('exportación y %1RM del análisis usan el mismo modelo seleccionado que la interfaz', async () => {
    const a = await addAthlete(1, 'squat', 'Pablo');
    for (const p of P) await request(app).post(`/api/athletes/${a.id}/tests/pre/points`).send({ load_kg: p.load, velocity_ms: p.velocity }).expect(201);
    const curve = loadVelocityCurve(P, 0.32);
    const { data } = exportCycle(db, 1);
    const files = unzipSync(data);
    const pre = parseCsv(strFromU8(files['pretest.csv'])).find((r) => r.athlete_id === String(a.id))!;
    expect(pre.model).toBe('poly2');
    expect(Number(pre.c)).toBeCloseTo(curve.fit!.coef[2], 12);
    expect(Number(pre.one_rm_estimated_kg)).toBeCloseTo(curve.oneRM!, 9);
    const rows = parseCsv(strFromU8(files['intensity_table.csv'])).filter((r) => r.athlete_id === String(a.id) && r.test === 'pre');
    expect(rows.map((r) => Number(r.velocity_ms))).toEqual(curve.table.map((t) => t.velocity));
    const an = (await request(app).get('/api/analysis/data?exercise=squat').expect(200)).body;
    expect(an.athletes[0].one_rm_pre_kg).toBeCloseTo(curve.oneRM!, 9);
    expect(an.athletes[0].one_rm_source).toMatch(/polinómica/);
  });
});
