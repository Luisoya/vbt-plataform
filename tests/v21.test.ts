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
import { seriesVelocityLoss } from '../shared/calc.ts';
import { intensityTable } from '../shared/intensityTable.ts';
import { loadVelocityCurve } from '../shared/curve.ts';
import { strFromU8, unzipSync } from 'fflate';
import { describe as describeStats, groupTrend, linearRegression } from '../shared/stats.ts';
import { buildObservations, selectPairs, VARIABLES, type AnalysisData } from '../shared/analysis.ts';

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

describe('módulo científico: niveles Sesión / Todas las series / Serie 1-3', () => {
  const athlete = (id: number, person: number, cycle: number, oneRm: number | null) => ({
    athlete_id: id, person_id: person, person_name: `P${person}`, cycle_id: cycle, cycle_name: `C${cycle}`, season_id: 1, season_name: 'T',
    one_rm_pre_kg: oneRm, one_rm_source: null,
  });
  const ser = (series_id: number, athlete_id: number, session_key: string, kind: 'pre' | 'post' | 'training', dt: string, load: number, role: string, rep_count: number) => ({
    series_id, athlete_id, session_key, session_kind: kind, series_datetime: dt, series_order: null, load_kg: load, rep_count, role, file_name: `${series_id}`,
  });
  let rid = 0;
  const reps = (series_id: number, load: number, vs: (number | null)[]) => vs.map((v, i) => ({ rep_id: ++rid, series_id, rep_number: i + 1, load_kg: load, velocity_ms: v }));
  const data: AnalysisData = {
    exercise: 'squat',
    velocity_type: 'VMP',
    athletes: [athlete(1, 1, 1, 100), athlete(2, 2, 1, null)],
    series: [
      // Sesión A (01/10): aproximación + 3 series efectivas.
      ser(10, 1, 'A', 'training', '2026-10-01T10:00:00', 40, 'other', 2),
      ser(11, 1, 'A', 'training', '2026-10-01T10:05:00', 60, 'main-first', 3),
      ser(12, 1, 'A', 'training', '2026-10-01T10:10:00', 60, 'main', 2),
      ser(13, 1, 'A', 'training', '2026-10-01T10:15:00', 60, 'main', 1),
      // Sesión C (30/09): importada sin serie principal (no figura en el seguimiento).
      ser(20, 1, 'C', 'training', '2026-09-30T10:00:00', 50, 'other', 2),
      // Pre-test de otro deportista: no entra en ningún nivel.
      ser(30, 2, 'B', 'pre', '2026-10-05T10:00:00', 40, 'curve', 2),
    ],
    reps: [
      ...reps(10, 40, [1.2, 1.1]),
      ...reps(11, 60, [0.9, 1.0, 0.8]),
      ...reps(12, 60, [0.85, 0.8]),
      ...reps(13, 60, [0.8]),
      ...reps(20, 50, [1.0, null]),
      ...reps(30, 40, [1.3, 1.2]),
    ],
    sessions: [
      { session_id: 1, athlete_id: 1, label_or_date: '01/10/2026', session_datetime: '2026-10-01T10:00:00', load_kg: 60, v1_ms: 1.0, v2_ms: 0.8, source: 'tforce', session_key: 'A' },
      { session_id: 2, athlete_id: 2, label_or_date: 'Sesión 1', session_datetime: null, load_kg: 50, v1_ms: 1.1, v2_ms: null, source: 'manual', session_key: null },
    ],
    cmj_sessions: [],
    cmj_fatigue: [],
  };
  const labels = {};
  const all = { seasonIds: null, cycleIds: null, personIds: null, from: null, to: null };
  const byId = (level: Parameters<typeof buildObservations>[1]) => Object.fromEntries(buildObservations(data, level).map((o) => [o.id.split(':')[1], o.values]));

  it('solo sesiones de entrenamiento; Nº de sesión cronológico por deportista; sin fecha → sin número', () => {
    const obs = buildObservations(data, 'session');
    expect(obs).toHaveLength(3); // A, C y la manual; el Pre-test B no aparece
    const v = byId('session');
    expect(v.key20.session_number).toBe(1); // C (30/09) antes que A (01/10)
    expect(v.ses1.session_number).toBe(2);
    expect(v.ses2.session_number).toEqual({ missing: expect.stringMatching(/sin fecha/) });
    expect(VARIABLES.some((x) => x.key === 'power')).toBe(false);
  });

  it('Sesión: aproximaciones + series efectivas (velocidad media e intensidad media de todas las repeticiones)', () => {
    const v = byId('session').ses1;
    expect(v.mean_velocity).toBeCloseTo((1.2 + 1.1 + 0.9 + 1.0 + 0.8 + 0.85 + 0.8 + 0.8) / 8, 12);
    expect(v.mean_intensity).toBeCloseTo((40 * 2 + 60 * 6) / 8, 12); // %RM = 100·carga/1RM (1RM = 100)
    expect(v).toMatchObject({ n_reps: 8, n_series: 4, load: 60, pct1rm: 60, v1: 1, v2: 0.8 });
    expect(v.vl_session).toBeCloseTo(20, 10);
    // Sesión C: una repetición sin velocidad válida no entra en la media.
    expect(byId('session').key20.mean_velocity).toBe(1.0);
  });

  it('Todas las series: solo las 3 series efectivas', () => {
    const v = byId('all_series').ses1;
    expect(v.mean_velocity).toBeCloseTo((0.9 + 1.0 + 0.8 + 0.85 + 0.8 + 0.8) / 6, 12);
    expect(v.mean_intensity).toBeCloseTo(60, 12);
    expect(v.n_reps).toBe(6);
    expect(byId('all_series').key20.mean_velocity).toEqual({ missing: expect.stringMatching(/series efectivas/) });
  });

  it('Serie 1 / 2 / 3: cada serie efectiva por orden cronológico', () => {
    expect(byId('series1').ses1.mean_velocity).toBeCloseTo(0.9, 12);
    const s2 = byId('series2').ses1;
    expect(s2.mean_velocity).toBeCloseTo(0.825, 12);
    expect(s2.series_velocity).toBe(0.85);
    expect(s2.vl_series).toBeCloseTo(((0.85 - 0.8) / 0.85) * 100, 10);
    expect(byId('series3').ses1).toMatchObject({ mean_velocity: 0.8, n_reps: 1, load: 60 });
    expect(byId('series3').ses2.mean_velocity).toEqual({ missing: expect.stringMatching(/manual/) });
  });

  it('sin 1RM del Pre-test → intensidad media ausente con motivo (nunca 0)', () => {
    const d2: AnalysisData = { ...data, athletes: [athlete(1, 1, 1, null), athlete(2, 2, 1, null)] };
    const v = Object.fromEntries(buildObservations(d2, 'all_series').map((o) => [o.id.split(':')[1], o.values]));
    expect(v.ses1.mean_intensity).toEqual({ missing: expect.stringMatching(/1RM/) });
  });

  it('filtros: deportista y fechas (sin fecha → descartada con motivo)', () => {
    const obs = buildObservations(data, 'session');
    expect(selectPairs(obs, 'session_number', 'mean_velocity', { ...all, personIds: [1] }, labels).obs).toHaveLength(2);
    const f = selectPairs(obs, 'load', 'v1', { ...all, from: '2026-10-01' }, labels);
    expect(f.obs).toHaveLength(1);
    expect(f.discarded[0].reason).toMatch(/sin fecha/);
  });

  it('media grupal y banda ±1 DE por Nº de sesión (ejemplo del documento: 38, 40, 42 → 40)', () => {
    const t = groupTrend([
      { subject: 1, x: 1, y: 38 },
      { subject: 2, x: 1, y: 40 },
      { subject: 3, x: 1, y: 42 },
      { subject: 1, x: 2, y: 40 },
      { subject: 1, x: 2, y: 44 }, // mismo sujeto y X → se promedia (42) antes de la media grupal
      { subject: 2, x: 2, y: 40 },
      { subject: 3, x: 3, y: 50 },
    ]);
    expect(t.group[0]).toMatchObject({ x: 1, n: 3, mean: 40, sd: 2, lower: 38, upper: 42 });
    expect(t.group[1]).toMatchObject({ x: 2, n: 2, mean: 41 });
    expect(t.group[2]).toMatchObject({ x: 3, n: 1, mean: 50, sd: null, lower: null, upper: null });
    expect(t.subjects.get(1)).toEqual([{ x: 1, y: 38, n: 1 }, { x: 2, y: 42, n: 2 }]);
  });

  it('API: datos reales de un único ejercicio (sin potencia) y niveles con el ZIP real', async () => {
    const a = await addAthlete(1, 'squat', 'Luis');
    await importFixture(a.id);
    await addAthlete(1, 'bench', 'Otro');
    const r = (await request(app).get('/api/analysis/data?exercise=squat').expect(200)).body as AnalysisData;
    expect(r.velocity_type).toBe('VMP');
    expect(r.athletes).toHaveLength(1);
    expect(r.athletes[0].one_rm_pre_kg).toBeGreaterThan(100);
    expect(r.series).toHaveLength(47);
    expect(r.reps).toHaveLength(count('tforce_reps'));
    expect(Object.keys(r.reps[0])).not.toContain('power_w');
    expect(r.sessions).toHaveLength(5);
    expect(r.cmj_sessions).toEqual([]);
    const ses = buildObservations(r, 'session');
    expect(ses.map((o) => o.values.session_number).sort()).toEqual([1, 2, 3, 4, 5]); // el Pre-test no cuenta
    // Todas las series = las 3 series efectivas de cada sesión: VMP media de sus repeticiones, calculada aparte con SQL.
    const first = ses.find((o) => o.values.session_number === 1)!;
    const expected = db
      .prepare(
        `SELECT AVG(r.vmp_ms) AS v FROM tforce_reps r JOIN tforce_series t ON t.id = r.series_id
          WHERE t.session_kind = 'training' AND t.role IN ('main-first', 'main')
            AND t.session_key = (SELECT session_key FROM tforce_series WHERE session_kind = 'training' ORDER BY series_datetime LIMIT 1)`,
      )
      .get() as { v: number };
    const allS = buildObservations(r, 'all_series').find((o) => o.values.session_number === 1)!;
    expect(allS.values.mean_velocity).toBeCloseTo(expected.v, 12);
    expect(first.values.n_series).toBeGreaterThan(3);
    expect((await request(app).get('/api/analysis/data?exercise=bench').expect(200)).body.reps).toHaveLength(0);
    await request(app).get('/api/analysis/data?exercise=foo').expect(400);
  });
});

/* ============================== Curva con el modelo seleccionado ============================== */
describe('curva carga-velocidad polinómica (1RM, seguimiento, estado, exportación)', () => {
  // Parábola cóncava decreciente en 20–100 kg con un pequeño ruido.
  const f = (x: number) => 1.8 - 0.006 * x - 0.00008 * x * x;
  const noise = [0.004, -0.003, 0.002, -0.004, 0.003, -0.002];
  const P = pts([20, 35, 50, 65, 80, 100].map((x, i) => [x, f(x) + noise[i]]));

  it('1RM = raíz de la rama decreciente; seguimiento y estado con la parábola', () => {
    const c = loadVelocityCurve(P, 0.32);
    expect(c.valid).toBe(true);
    const [a, b, cc] = c.fit!.coef;
    const at = (x: number) => a + b * x + cc * x * x;
    // 1RM: la curva vale V1RM en el 1RM y es decreciente en ese punto.
    expect(at(c.oneRM!)).toBeCloseTo(0.32, 10);
    expect(b + 2 * cc * c.oneRM!).toBeLessThan(0);
    // Sin ruido, la raíz exacta de 1,8 − 0,006x − 0,00008x² = 0,32 es (−0,006 + √0,0005096)/0,00016 ≈ 103,59 kg.
    expect(c.oneRM!).toBeCloseTo(103.6, 0);
    expect(c.velocityAt(70)).toBeCloseTo(at(70), 12);
    expect(c.statusReference(70)).toEqual({ ok: true, velocity: expect.closeTo(at(70), 12) });
    expect(c.statusReference(110)).toMatchObject({ ok: false, reason: expect.stringMatching(/fuera del rango/) });
  });

  it('curva no decreciente (parábola con vértice dentro del rango) → no válida: sin 1RM ni referencias', () => {
    const g = (x: number) => 0.5 + 0.0004 * (x - 50) ** 2;
    const n2 = [0.003, -0.002, 0.001, -0.003, 0.002, -0.001, 0.002];
    const c = loadVelocityCurve(pts([20, 30, 40, 50, 60, 70, 80].map((x, i) => [x, g(x) + n2[i]])), 0.32);
    expect(c.valid).toBe(false);
    expect(c.oneRM).toBeNull();
    expect(c.velocityAt(50)).toBeNull();
    expect(c.statusReference(50).ok).toBe(false);
    expect(c.warnings).toContain('non-decreasing-poly');
  });

  it('exportación y %1RM del análisis usan la misma curva polinómica que la interfaz', async () => {
    const a = await addAthlete(1, 'squat', 'Pablo');
    for (const p of P) await request(app).post(`/api/athletes/${a.id}/tests/pre/points`).send({ load_kg: p.load, velocity_ms: p.velocity }).expect(201);
    const curve = loadVelocityCurve(P, 0.32);
    const { data } = exportCycle(db, 1);
    const files = unzipSync(data);
    const pre = parseCsv(strFromU8(files['pretest.csv'])).find((r) => r.athlete_id === String(a.id))!;
    expect(pre.model).toBe('poly2');
    expect(Number(pre.c)).toBeCloseTo(curve.fit!.coef[2], 12);
    expect(Number(pre.r2_adj)).toBeCloseTo(curve.fit!.r2adj!, 12);
    // Sin columnas de la antigua comparación lineal / polinómica.
    expect(Object.keys(pre).some((k) => k.startsWith('compared_') || k === 'best_model_by_criterion')).toBe(false);
    expect(Number(pre.one_rm_estimated_kg)).toBeCloseTo(curve.oneRM!, 9);
    const rows = parseCsv(strFromU8(files['intensity_table.csv'])).filter((r) => r.athlete_id === String(a.id) && r.test === 'pre');
    // Tabla de intensidades: método V ~ %1RM con el 1RM estimado por la curva polinómica.
    expect(rows.map((r) => Number(r.velocity_ms))).toEqual(intensityTable(P, curve.oneRM).rows.map((t) => t.velocity));
    const an = (await request(app).get('/api/analysis/data?exercise=squat').expect(200)).body;
    expect(an.athletes[0].one_rm_pre_kg).toBeCloseTo(curve.oneRM!, 9);
    expect(an.athletes[0].one_rm_source).toMatch(/polinómica/);
  });
});
