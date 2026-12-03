import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { MIGRATIONS, openDb, SCHEMA_VERSION, type DB } from '../server/db.ts';
import { createApp } from '../server/app.ts';
import { normKey, readTForceZip, ZipRejectedError } from '../server/tforce.ts';
import { exportCycle, parseCsv, restoreCycle } from '../server/export.ts';
import { statusDifferencePercent } from '../shared/calc.ts';
import { loadVelocityCurve } from '../shared/curve.ts';
import { intensityFit, INTENSITY_PERCENTS, rowRegressionReference } from '../shared/intensityTable.ts';

const FIXTURE = new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'Luis_de_Oya.zip')));

let db: DB;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  db = openDb(':memory:');
  app = createApp(db);
});

async function addAthlete(cycleId: number, exercise: string, body: Record<string, unknown>) {
  const r = await request(app).post(`/api/cycles/${cycleId}/exercises/${exercise}/athletes`).send(body);
  expect(r.status).toBe(201);
  return r.body as { id: number; person_id: number };
}
const detail = async (cycleId: number, ex: string, id: number) => (await request(app).get(`/api/cycles/${cycleId}/exercises/${ex}/athletes/${id}`).expect(200)).body;
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/* ============================== Migración ============================== */

describe('migración de una BD de la versión anterior', () => {
  it('conserva todos los datos, asigna los ciclos a la Temporada 2026, crea personas y hace copia de seguridad', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbt-mig-'));
    const file = path.join(dir, 'vbt.db');
    // BD con el esquema original (antes de one_rm_kg y de la columna de la última repetición).
    const old = new Database(file);
    old.exec(`
      CREATE TABLE cycles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE athletes (id INTEGER PRIMARY KEY AUTOINCREMENT, cycle_id INTEGER NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
        exercise TEXT NOT NULL CHECK (exercise IN ('squat','bench','row')), name TEXT NOT NULL);
      CREATE TABLE test_points (id INTEGER PRIMARY KEY AUTOINCREMENT, athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
        test TEXT NOT NULL CHECK (test IN ('pre','post')), load_kg REAL, velocity_ms REAL, position INTEGER NOT NULL);
      CREATE TABLE test_params (athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE, test TEXT NOT NULL, v1rm_ms REAL, PRIMARY KEY (athlete_id, test));
      CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
        label_or_date TEXT NOT NULL DEFAULT '', load_kg REAL, first_rep_velocity_ms REAL, position INTEGER NOT NULL);
      INSERT INTO cycles VALUES (1,'Ciclo de entrenamiento 1','2026-11-18T12:52:25.382Z'), (2,'Ciclo de entrenamiento 2','2026-11-18T12:52:25.383Z'),
        (3,'Ciclo de entrenamiento 3','2026-11-18T16:08:23.230Z');
      INSERT INTO athletes VALUES (1,1,'squat','Carmen'), (2,1,'squat','Luis'), (4,1,'row','Carmen');
      INSERT INTO test_points (athlete_id,test,load_kg,velocity_ms,position) VALUES (1,'pre',14,1.5,1),(1,'pre',20,1.34,2),(4,'pre',20,1.6,1);
      INSERT INTO test_params VALUES (1,'pre',0.32),(1,'post',0.32),(4,'pre',NULL);
      INSERT INTO sessions (athlete_id,label_or_date,load_kg,first_rep_velocity_ms,position) VALUES (1,'Sesión 1',38,1.05,1);
    `);
    old.close();

    const m = openDb(file);
    expect(m.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(m.prepare('SELECT id, year, name FROM seasons').all()).toEqual([{ id: 1, year: 2026, name: 'Temporada 2026' }]);
    expect(m.prepare('SELECT id, name, season_id, number FROM cycles ORDER BY id').all()).toEqual([
      { id: 1, name: 'Ciclo de entrenamiento 1', season_id: 1, number: 1 },
      { id: 2, name: 'Ciclo de entrenamiento 2', season_id: 1, number: 2 },
      { id: 3, name: 'Ciclo de entrenamiento 3', season_id: 1, number: 3 },
    ]);
    const ath = m.prepare('SELECT a.id, a.name, p.name AS pn FROM athletes a JOIN persons p ON p.id = a.person_id ORDER BY a.id').all();
    expect(ath).toEqual([
      { id: 1, name: 'Carmen', pn: 'Carmen' },
      { id: 2, name: 'Luis', pn: 'Luis' },
      { id: 4, name: 'Carmen', pn: 'Carmen' },
    ]);
    // Sin fusiones automáticas: los dos registros «Carmen» quedan como personas distintas.
    expect((m.prepare('SELECT COUNT(DISTINCT person_id) AS n FROM athletes').get() as { n: number }).n).toBe(3);
    expect(m.prepare('SELECT athlete_id, test, load_kg, velocity_ms FROM test_points ORDER BY id').all()).toEqual([
      { athlete_id: 1, test: 'pre', load_kg: 14, velocity_ms: 1.5 },
      { athlete_id: 1, test: 'pre', load_kg: 20, velocity_ms: 1.34 },
      { athlete_id: 4, test: 'pre', load_kg: 20, velocity_ms: 1.6 },
    ]);
    expect(m.prepare('SELECT label_or_date, load_kg, v1_ms, v2_ms, source FROM sessions').all()).toEqual([
      { label_or_date: 'Sesión 1', load_kg: 38, v1_ms: 1.05, v2_ms: null, source: 'manual' },
    ]);
    expect(m.pragma('foreign_key_check')).toEqual([]);
    m.close();
    const backups = fs.readdirSync(path.join(dir, 'backups'));
    expect(backups).toHaveLength(1);
    const bk = new Database(path.join(dir, 'backups', backups[0]), { readonly: true });
    expect((bk.prepare('SELECT COUNT(*) AS n FROM test_points').get() as { n: number }).n).toBe(3);
    bk.close();
    // Reabrir no vuelve a migrar ni a copiar.
    openDb(file).close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('migración v4 → v5 (importaciones por deportista)', () => {
  it('conserva las series importadas y los alias, y permite el mismo archivo en otro deportista', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbt-v5-'));
    const file = path.join(dir, 'vbt.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = OFF');
    for (const m of MIGRATIONS.filter((x) => x.version <= 4)) m.up(raw);
    raw.pragma('user_version = 4');
    raw.exec(`
      INSERT INTO seasons (id, year, name, created_at) VALUES (1, 2026, 'Temporada 2026', '2026-11-18');
      INSERT INTO cycles (id, name, created_at, season_id, number) VALUES (1, 'Ciclo de entrenamiento 1', '2026-11-18', 1, 1);
      INSERT INTO persons (id, name, created_at) VALUES (1, 'Luis', 'x'), (2, 'Luis', 'x');
      INSERT INTO athletes (id, cycle_id, exercise, name, person_id) VALUES (1, 1, 'squat', 'Luis', 1), (2, 1, 'bench', 'Luis', 2);
      INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime,
        load_kg, rep_count, velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at)
        VALUES (1, 1, 'squat', 'a.xls', 'abc', 'k', 'training', '2026-10-14T09:22:29', 20, 5, 'VMP', 1.53, 1.52, 1.51, 'other', 'x');
      INSERT INTO person_aliases (tforce_name, person_id) VALUES ('luisdeoya', 1);
    `);
    raw.close();
    const m = openDb(file);
    expect(m.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(m.prepare('SELECT athlete_id, file_sha256, best_velocity_ms FROM tforce_series').all()).toEqual([{ athlete_id: 1, file_sha256: 'abc', best_velocity_ms: 1.53 }]);
    // El mismo archivo ya puede estar en otro deportista; en el mismo, no.
    const ins = m.prepare(`INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime,
        load_kg, rep_count, velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at)
        VALUES (?, ?, 'squat', 'a.xls', 'abc', 'k', 'training', '2026-10-14T09:22:29', 20, 5, 'VMP', 1.53, 1.52, 1.51, 'other', 'x')`);
    expect(() => ins.run(2, 2)).not.toThrow();
    expect(() => ins.run(1, 1)).toThrow(/UNIQUE/);
    // Un nombre de T-Force puede recordarse para varias personas.
    m.prepare('INSERT INTO person_aliases (tforce_name, person_id) VALUES (?, ?)').run('luisdeoya', 2);
    expect(m.prepare('SELECT COUNT(*) AS n FROM person_aliases').get()).toEqual({ n: 2 });
    expect(m.pragma('foreign_key_check')).toEqual([]);
    m.close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/* ============================== Temporadas y ciclos ============================== */

describe('temporadas y ciclos', () => {
  it('numeración independiente por temporada y separación entre temporadas', async () => {
    const year = new Date().getFullYear();
    const s2 = (await request(app).post('/api/seasons').send({ year: year + 1 }).expect(201)).body;
    expect(s2.name).toBe(`Temporada ${year + 1}`);
    await request(app).post('/api/seasons').send({ year: year + 1 }).expect(409);
    const c1 = (await request(app).post(`/api/seasons/${s2.id}/cycles`).expect(201)).body;
    const c2 = (await request(app).post(`/api/seasons/${s2.id}/cycles`).expect(201)).body;
    const c3 = (await request(app).post('/api/seasons/1/cycles').expect(201)).body;
    expect([c1.number, c2.number, c3.number]).toEqual([1, 2, 3]);
    expect(c1.name).toBe('Ciclo de entrenamiento 1');
    const seasons = (await request(app).get('/api/seasons')).body;
    expect(seasons.map((s: { cycle_count: number }) => s.cycle_count)).toEqual([3, 2]);
    expect((await request(app).get(`/api/seasons/${s2.id}`)).body.cycles.map((c: { id: number }) => c.id)).toEqual([c1.id, c2.id]);
    const cy = (await request(app).get(`/api/cycles/${c2.id}`)).body;
    expect(cy.season).toMatchObject({ id: s2.id, year: year + 1 });
  });

  it('eliminar temporada: exige confirmación explícita, borra sus ciclos en cascada y no toca otras temporadas', async () => {
    const year = new Date().getFullYear();
    const s2 = (await request(app).post('/api/seasons').send({ year: year + 1 }).expect(201)).body;
    const c = (await request(app).post(`/api/seasons/${s2.id}/cycles`).expect(201)).body;
    const a = await addAthlete(c.id, 'squat', { name: 'Ana', new_person: true });
    await request(app).post(`/api/athletes/${a.id}/tests/pre/points`).send({ load_kg: 40, velocity_ms: 1.2 }).expect(201);
    await request(app).post(`/api/athletes/${a.id}/sessions`).send({ label_or_date: 'S1', load_kg: 50, v1_ms: 1 }).expect(201);
    const keep = await addAthlete(1, 'squat', { person_id: a.person_id });
    const sum = (await request(app).get(`/api/seasons/${s2.id}/delete-summary`)).body;
    expect(sum).toMatchObject({ cycles: 1, athletes: 1, records: { test_points: 1, sessions: 1 }, season: { id: s2.id, year: year + 1 } });
    await request(app).delete(`/api/seasons/${s2.id}`).send({}).expect(400);
    await request(app).delete(`/api/seasons/${s2.id}`).send({ confirm_season_id: s2.id, confirm_year: year }).expect(400);
    await request(app).delete(`/api/seasons/${s2.id}`).send({ confirm_season_id: s2.id, confirm_year: year + 1 }).expect(200);
    await request(app).get(`/api/seasons/${s2.id}`).expect(404);
    await request(app).get(`/api/cycles/${c.id}`).expect(404);
    for (const t of ['test_points', 'test_params', 'sessions', 'status_entries', 'tforce_series'])
      expect((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE athlete_id NOT IN (SELECT id FROM athletes)`).get() as { n: number }).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM cycles WHERE season_id NOT IN (SELECT id FROM seasons)').get() as { n: number }).n).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect((await detail(1, 'squat', keep.id)).name).toBe('Ana');
    expect((await request(app).get('/api/seasons')).body).toHaveLength(1);
  });

  it('eliminar ciclo: exige confirmación explícita y borra en cascada sin huérfanos', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Ana', new_person: true });
    await request(app).post(`/api/athletes/${a.id}/tests/pre/points`).send({ load_kg: 40, velocity_ms: 1.2 }).expect(201);
    await request(app).post(`/api/athletes/${a.id}/sessions`).send({ label_or_date: 'S1', load_kg: 50, v1_ms: 1 }).expect(201);
    const keep = await addAthlete(2, 'squat', { person_id: a.person_id });
    const sum = (await request(app).get('/api/cycles/1/delete-summary')).body;
    expect(sum).toMatchObject({ athletes: 1, records: { test_points: 1, sessions: 1 }, season: { id: 1 } });
    await request(app).delete('/api/cycles/1').send({}).expect(400);
    await request(app).delete('/api/cycles/1').send({ confirm_cycle_id: 1, confirm_season_id: 99 }).expect(400);
    await request(app).delete('/api/cycles/1').send({ confirm_cycle_id: 1, confirm_season_id: 1 }).expect(200);
    await request(app).get('/api/cycles/1').expect(404);
    for (const t of ['test_points', 'test_params', 'sessions', 'status_entries', 'tforce_series'])
      expect((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE athlete_id NOT IN (SELECT id FROM athletes)`).get() as { n: number }).n).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // El resto de ciclos y la persona siguen intactos; los ciclos no se renumeran.
    expect((await detail(2, 'squat', keep.id)).name).toBe('Ana');
    expect((await request(app).get('/api/cycles/2')).body.number).toBe(2);
    expect((await request(app).post('/api/seasons/1/cycles').expect(201)).body.number).toBe(3);
  });
});

/* ============================== Identidad del deportista ============================== */

describe('identidad del deportista (person_id)', () => {
  it('un nombre ya existente pide confirmación; con person_id se reutiliza la persona', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Ana López', new_person: true });
    const r = await request(app).post('/api/cycles/2/exercises/squat/athletes').send({ name: 'ana lopez' });
    expect(r.status).toBe(409);
    expect(r.body.candidates).toEqual([{ id: a.person_id, name: 'Ana López' }]);
    const b = await addAthlete(2, 'squat', { person_id: a.person_id });
    expect(b.person_id).toBe(a.person_id);
    await request(app).post('/api/cycles/2/exercises/squat/athletes').send({ person_id: a.person_id }).expect(409);
    const c = await addAthlete(2, 'bench', { name: 'Ana López', new_person: true });
    expect(c.person_id).not.toBe(a.person_id);
  });
});

/* ============================== Transferencia Post → Pre ============================== */

describe('transferencia automática Post-test → Pre-test del ciclo siguiente', () => {
  async function postTest(id: number) {
    await request(app).post(`/api/athletes/${id}/tests/post/points`).send({ load_kg: 40, velocity_ms: 1.25 }).expect(201);
    await request(app).post(`/api/athletes/${id}/tests/post/points`).send({ load_kg: 60, velocity_ms: 1.0 }).expect(201);
    await request(app).put(`/api/athletes/${id}/tests/post/params`).send({ v1rm_ms: 0.3 }).expect(200);
  }

  it('al añadir la persona al ciclo siguiente (creado después), con procedencia', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Ana', new_person: true });
    await postTest(a.id);
    const c3 = (await request(app).post('/api/seasons/1/cycles').expect(201)).body;
    const b = await addAthlete(c3.id, 'squat', { person_id: a.person_id });
    // El ciclo siguiente a 1 en el que está Ana es el 3 (no está en el 2).
    const d = await detail(c3.id, 'squat', b.id);
    expect(d.tests.pre.points.map((p: { load_kg: number; velocity_ms: number }) => [p.load_kg, p.velocity_ms])).toEqual([[40, 1.25], [60, 1.0]]);
    expect(d.tests.pre.v1rm_ms).toBe(0.3);
    expect(d.tests.pre.source).toBe('transfer');
    expect(d.tests.pre.source_detail).toMatchObject({ from_athlete_id: a.id, from_cycle_id: 1, from_cycle_number: 1, from_test: 'post' });
  });

  it('cuando el Post-test se completa con la persona ya en el ciclo siguiente; idempotente', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Ana', new_person: true });
    const b = await addAthlete(2, 'squat', { person_id: a.person_id });
    expect((await detail(2, 'squat', b.id)).tests.pre.points).toHaveLength(0);
    await postTest(a.id);
    const d1 = await detail(2, 'squat', b.id);
    expect(d1.tests.pre.points).toHaveLength(2);
    const before = count('test_points');
    // Repetir la operación no duplica nada.
    await request(app).put(`/api/athletes/${a.id}/tests/post/params`).send({ v1rm_ms: 0.3 }).expect(200);
    expect(count('test_points')).toBe(before);
    expect((await detail(2, 'squat', b.id)).tests.pre.points).toHaveLength(2);
  });

  it('nunca sobrescribe un Pre-test con datos propios (ni tras editar una copia transferida)', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Ana', new_person: true });
    const b = await addAthlete(2, 'squat', { person_id: a.person_id });
    await request(app).post(`/api/athletes/${b.id}/tests/pre/points`).send({ load_kg: 30, velocity_ms: 1.4 }).expect(201);
    await postTest(a.id);
    const d = await detail(2, 'squat', b.id);
    expect(d.tests.pre.points.map((p: { load_kg: number }) => p.load_kg)).toEqual([30]);
    expect(d.tests.pre.source).toBe('manual');

    // Copia transferida editada por el usuario → deja de estar ligada.
    const x = await addAthlete(1, 'bench', { name: 'Leo', new_person: true });
    await postTest(x.id);
    const y = await addAthlete(2, 'bench', { person_id: x.person_id });
    const p = (await detail(2, 'bench', y.id)).tests.pre.points[0];
    await request(app).patch(`/api/athletes/${y.id}/points/${p.id}`).send({ velocity_ms: 1.3 }).expect(200);
    await request(app).post(`/api/athletes/${x.id}/tests/post/points`).send({ load_kg: 80, velocity_ms: 0.7 }).expect(201);
    const dy = await detail(2, 'bench', y.id);
    expect(dy.tests.pre.points).toHaveLength(2);
    expect(dy.tests.pre.source).toBe('manual');
    expect(dy.tests.pre.source_detail.previous_source).toBe('transfer');
  });

  it('nunca entre temporadas ni entre ejercicios', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Ana', new_person: true });
    await postTest(a.id);
    const s2 = (await request(app).post('/api/seasons').send({}).expect(201)).body;
    const c = (await request(app).post(`/api/seasons/${s2.id}/cycles`).expect(201)).body;
    const other = await addAthlete(c.id, 'squat', { person_id: a.person_id });
    expect((await detail(c.id, 'squat', other.id)).tests.pre.points).toHaveLength(0);
    const bench = await addAthlete(2, 'bench', { person_id: a.person_id });
    expect((await detail(2, 'bench', bench.id)).tests.pre.points).toHaveLength(0);
  });
});

/* ============================== Importador T-Force ============================== */

describe('lectura del ZIP real de T-Force', () => {
  it('6 sesiones, 47 series; solo SUBIDAS (velocidades positivas)', () => {
    const r = readTForceZip(FIXTURE);
    expect(r.series).toHaveLength(47);
    expect(r.issues).toEqual([]);
    expect(new Set(r.series.map((s) => s.folder)).size).toBe(6);
    const s100 = r.series.find((s) => s.fileName.includes('_100,00kg_'))!;
    // En BAJADAS la Vel. Máxima de esta repetición es −1,093; en SUBIDAS, +0,748.
    expect(s100.reps).toHaveLength(1);
    expect(s100.reps[0].vmax).toBeCloseTo(0.7483, 4);
    expect(s100.reps[0].vmp).toBeCloseTo(0.3458, 4);
    expect(r.series.every((s) => s.reps.every((x) => x.load > 0 && (x.vmp ?? 1) > 0 && (x.vmax ?? 1) > 0))).toBe(true);
  });

  it('el alias de serie de la muestra está guardado con la misma normalización que usa el importador', () => {
    const row = db.prepare('SELECT tforce_name, exercise FROM exercise_aliases').get() as { tforce_name: string; exercise: string };
    expect(row).toEqual({ tforce_name: normKey('Sentadilla Completa (multipower)'), exercise: 'squat' });
  });

  it('rechaza ZIP manipulados (zip-slip, rutas absolutas), mal formados y vacíos', () => {
    const xls = new Uint8Array([1, 2, 3]);
    expect(() => readTForceZip(zipSync({ '../evil.xls': xls }))).toThrow(ZipRejectedError);
    expect(() => readTForceZip(zipSync({ 'a/../../evil.xls': xls }))).toThrow(/ruta peligrosa/);
    expect(() => readTForceZip(zipSync({ '/etc/evil.xls': xls }))).toThrow(/ruta peligrosa/);
    expect(() => readTForceZip(new Uint8Array([0x50, 0x4b, 3, 4, 9, 9, 9]))).toThrow(/dañado|mal formado/);
    expect(() => readTForceZip(new Uint8Array([1, 2, 3]))).toThrow(/no es un ZIP/);
    expect(() => readTForceZip(new Uint8Array())).toThrow(/vacío/);
  });

  it('archivos corruptos o con carga manipulada se informan y no se importan', () => {
    const real = unzipSync(FIXTURE);
    const name = Object.keys(real).find((k) => k.endsWith('_20,00kg_071026_180347.xls'))!;
    const zip = zipSync({
      'S/Luis_De_Oya_EJ_Sentadilla Completa (multipower)_40,00kg_071026_180701.xls': new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0]),
      'S/Luis_De_Oya_EJ_Sentadilla Completa (multipower)_25,00kg_071026_180347.xls': real[name],
      'S/notas.txt': new Uint8Array([65]),
    });
    const r = readTForceZip(zip);
    expect(r.issues.find((i) => i.path.includes('40,00kg'))).toMatchObject({ level: 'error' });
    const mism = r.series.find((s) => s.fileName.includes('25,00kg'))!;
    expect(mism.loadMismatch).toBe(true);
    expect(r.issues.find((i) => i.path.includes('25,00kg'))?.message).toMatch(/no coincide/);
    expect(r.ignored).toEqual(['S/notas.txt']);
  });
});

describe('importación T-Force en la ficha del deportista', () => {
  async function setup() {
    const a = await addAthlete(1, 'squat', { name: 'Luis', new_person: true });
    const prev = (await request(app).post(`/api/athletes/${a.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
    return { a, prev };
  }

  it('vista previa: clasificación, curva del 07/10, exclusión del 62,5 × 16 y ambigüedad del 23/10', async () => {
    const { prev } = await setup();
    expect(prev.totals).toEqual({ sessions: 6, series: 47 });
    expect(prev.personCheck).toMatchObject({ ok: false, needsConfirm: true });
    const byDate = Object.fromEntries(prev.sessions.map((s: { date: string }) => [s.date, s]));
    expect(Object.keys(byDate)).toEqual(['2026-10-07', '2026-10-14', '2026-10-16', '2026-10-20', '2026-10-23', '2026-10-30']);
    const t = byDate['2026-10-07'];
    expect(t.classification).toBe('test');
    expect(t.suggestedKind).toBe('pre');
    expect(t.test.curve.map((c: { load: number; velocity: number }) => [c.load, Math.round(c.velocity * 1000) / 1000])).toEqual([
      [20, 1.56], [40, 1.322], [60, 1.099], [80, 0.788], [90, 0.606], [95, 0.44], [100, 0.346],
    ]);
    expect(t.test.excluded).toEqual(['2026-10-07T18:38:08']);
    expect(t.series.find((s: { load: number }) => s.load === 62.5).role).toBe('excluida de la curva');
    for (const d of ['2026-10-14', '2026-10-16', '2026-10-20', '2026-10-23', '2026-10-30']) {
      expect(byDate[d].classification).toBe('training');
      expect(byDate[d].suggestedKind).toBe('training');
    }
    expect(byDate['2026-10-23'].training.ambiguous).toBe(true);
    expect(byDate['2026-10-23'].training.message).toMatch(/4 series/);
    expect(byDate['2026-10-23'].training.proposal.series).toEqual(['2026-10-23T09:29:00', '2026-10-23T09:32:35', '2026-10-23T09:36:43']);
    expect(byDate['2026-10-14'].training.ambiguous).toBe(false);
  });

  it('confirmar: Pre-test, seguimiento (V1/V2 esperados), estado del deportista; reimportar no crea nada', async () => {
    const { a, prev } = await setup();
    const sessions = Object.fromEntries(prev.sessions.map((s: { key: string; date: string; training: { proposal: { series: string[] } } }) => [
      s.key,
      s.date === '2026-10-23' ? { action: 'import', kind: 'training', mainSeries: s.training.proposal.series } : { action: 'import' },
    ]));
    // Sin confirmar la identidad (archivos de «Luis_De_Oya», ficha «Luis») no se guarda nada.
    await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${prev.token}`).send({ sessions }).expect(409);
    expect(count('tforce_series')).toBe(0);
    const res = (await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${prev.token}`).send({ personConfirmed: true, sessions }).expect(200)).body;
    expect(res.imported).toHaveLength(6);

    const d = await detail(1, 'squat', a.id);
    expect(d.tests.pre.source).toBe('tforce');
    expect(d.tests.pre.points.map((p: { load_kg: number; velocity_ms: number }) => [p.load_kg, Math.round(p.velocity_ms * 1000) / 1000])).toEqual([
      [20, 1.56], [40, 1.322], [60, 1.099], [80, 0.788], [90, 0.606], [95, 0.44], [100, 0.346],
    ]);
    expect(d.tests.post.points).toHaveLength(0);
    const tr = d.sessions.map((s: { label_or_date: string; load_kg: number; v1_ms: number; v2_ms: number }) => [
      s.label_or_date, s.load_kg, Math.round(s.v1_ms * 1000) / 1000, Math.round(s.v2_ms * 1000) / 1000,
    ]);
    expect(tr).toEqual([
      ['14/10/2026', 62.5, 1.073, 0.722],
      ['16/10/2026', 64, 1.08, 0.87],
      ['20/10/2026', 66, 1.056, 0.679],
      ['23/10/2026', 62.5, 1.046, 0.839],
      ['30/10/2026', 70, 1.023, 0.843],
    ]);
    // Estado: una entrada por carga y sesión de entrenamiento, con la mejor velocidad.
    const st14 = d.status.filter((e: { session_datetime: string }) => e.session_datetime.startsWith('2026-10-14'));
    expect(st14.map((e: { load_kg: number; best_velocity_ms: number }) => [e.load_kg, Math.round(e.best_velocity_ms * 1000) / 1000])).toEqual([
      [20, 1.531], [35, 1.455], [50, 1.241], [57.5, 1.157], [62.5, 1.073],
    ]);
    expect(d.status.every((e: { velocity_type: string }) => e.velocity_type === 'VMP')).toBe(true);
    expect(count('tforce_series')).toBe(47);

    // Reimportar el mismo ZIP: todo figura como ya importado y no se crea ningún registro.
    const totals = ['tforce_series', 'test_points', 'sessions', 'status_entries'].map(count);
    const again = (await request(app).post(`/api/athletes/${a.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
    expect(again.personCheck.ok).toBe(true); // la identidad se recordó
    expect(again.sessions.every((s: { alreadyImported: boolean }) => s.alreadyImported)).toBe(true);
    const all = Object.fromEntries(again.sessions.map((s: { key: string }) => [s.key, { action: 'import' }]));
    await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${again.token}`).send({ sessions: all }).expect(409);
    const skip = (await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${again.token}`).send({}).expect(200)).body;
    expect(skip.imported).toHaveLength(0);
    expect(['tforce_series', 'test_points', 'sessions', 'status_entries'].map(count)).toEqual(totals);
  });

  it('23/10 ambiguo: sin confirmar la serie principal no se guarda; un test con el Pre-test lleno pide confirmación', async () => {
    const { a, prev } = await setup();
    const s23 = prev.sessions.find((s: { date: string }) => s.date === '2026-10-23');
    const r = await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${prev.token}`).send({ personConfirmed: true, sessions: { [s23.key]: { action: 'import' } } });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/serie principal/);
    expect(count('tforce_series')).toBe(0);

    // Con el Pre-test ya lleno, el test se propone como Post-test y se pide confirmación.
    await request(app).post(`/api/athletes/${a.id}/tests/pre/points`).send({ load_kg: 30, velocity_ms: 1.4 }).expect(201);
    const p2 = (await request(app).post(`/api/athletes/${a.id}/tforce/preview/${prev.token}`).send({}).expect(200)).body;
    const t = p2.sessions.find((s: { date: string }) => s.date === '2026-10-07');
    expect(t.suggestedKind).toBe('post');
    expect(t.allowedKinds).not.toContain('pre');
    expect(t.confirmations.join(' ')).toMatch(/Post-test/);
    const bad = await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${prev.token}`).send({ personConfirmed: true, sessions: { [t.key]: { action: 'import', kind: 'pre' } } });
    expect(bad.status).toBe(409);
    expect((await detail(1, 'squat', a.id)).tests.pre.points.map((p: { load_kg: number }) => p.load_kg)).toEqual([30]);
  });

  it('los mismos datos se pueden importar en otro deportista con el mismo nombre y de nuevo tras borrar el deportista', async () => {
    const importAll = async (athleteId: number) => {
      const p = (await request(app).post(`/api/athletes/${athleteId}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
      expect(p.personCheck).toMatchObject({ needsConfirm: true });
      expect(p.sessions.some((s: { alreadyImported: boolean }) => s.alreadyImported)).toBe(false);
      const sessions = Object.fromEntries(p.sessions.map((s: { key: string; date: string; training: { proposal: { series: string[] } } }) => [
        s.key,
        s.date === '2026-10-23' ? { action: 'import', mainSeries: s.training.proposal.series } : { action: 'import' },
      ]));
      return (await request(app).post(`/api/athletes/${athleteId}/tforce/confirm/${p.token}`).send({ personConfirmed: true, sessions }).expect(200)).body;
    };
    const a = await addAthlete(1, 'squat', { name: 'Luis', new_person: true });
    expect((await importAll(a.id)).imported).toHaveLength(6);
    // Otro deportista con el mismo nombre (otra persona, p. ej., para probar): se vuelve a preguntar y se importa.
    const b = await addAthlete(2, 'squat', { name: 'Luis', new_person: true });
    expect((await importAll(b.id)).imported).toHaveLength(6);
    expect(count('tforce_series')).toBe(94);
    // Borrar el deportista y volver a importar los mismos archivos.
    await request(app).delete(`/api/athletes/${a.id}`).expect(204);
    expect(count('tforce_series')).toBe(47);
    const a2 = await addAthlete(1, 'squat', { person_id: a.person_id });
    const p = (await request(app).post(`/api/athletes/${a2.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
    expect(p.personCheck.ok).toBe(true); // misma persona: su confirmación se recordó
    expect(p.sessions.every((s: { alreadyImported: boolean }) => !s.alreadyImported)).toBe(true);
    // En b, que ya los tiene, siguen sin duplicarse.
    const pb = (await request(app).post(`/api/athletes/${b.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE)).expect(200)).body;
    expect(pb.sessions.every((s: { alreadyImported: boolean }) => s.alreadyImported)).toBe(true);
  });

  it('ejercicio desconocido: se pregunta y se recuerda; rechaza archivos de varios deportistas', async () => {
    const real = unzipSync(FIXTURE);
    const name = Object.keys(real).find((k) => k.endsWith('_20,00kg_071026_180347.xls'))!;
    const zip = zipSync({ 'X/Luis_EJ_Remo Tumbado Polea_20,00kg_071026_180347.xls': real[name] });
    const a = await addAthlete(1, 'squat', { name: 'Luis', new_person: true });
    const p = (await request(app).post(`/api/athletes/${a.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(zip)).expect(200)).body;
    expect(p.unknownExercises).toEqual(['Remo Tumbado Polea']);
    expect(p.sessions[0].blocked).toMatch(/desconocido/);
    const p2 = (await request(app).post(`/api/athletes/${a.id}/tforce/preview/${p.token}`).send({ exerciseAliases: { 'Remo Tumbado Polea': 'row' } }).expect(200)).body;
    expect(p2.sessions[0]).toMatchObject({ exercise: 'row', velocityType: 'VMAX', willCreateAthlete: true, blocked: null });
    expect(p2.sessions[0].series[0].best).toBeCloseTo(2.421, 3); // VMAX, no VMP
    await request(app)
      .post(`/api/athletes/${a.id}/tforce/confirm/${p.token}`)
      .send({ exerciseAliases: { 'Remo Tumbado Polea': 'row' }, sessions: { [p2.sessions[0].key]: { action: 'import', kind: 'training' } } })
      .expect(200);
    expect(db.prepare('SELECT exercise FROM exercise_aliases WHERE tforce_name = ?').get('remotumbadopolea')).toEqual({ exercise: 'row' });
    const rowAth = db.prepare("SELECT id, person_id FROM athletes WHERE cycle_id = 1 AND exercise = 'row'").get() as { id: number; person_id: number };
    expect(rowAth.person_id).toBe(a.person_id);

    const multi = zipSync({
      'X/Luis_EJ_Sentadilla Completa (multipower)_20,00kg_071026_180347.xls': real[name],
      'X/Pepe_EJ_Sentadilla Completa (multipower)_20,00kg_071026_180348.xls': real[name],
    });
    const pm = (await request(app).post(`/api/athletes/${a.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(multi)).expect(200)).body;
    expect(pm.personCheck).toMatchObject({ ok: false, needsConfirm: false });
    expect(pm.personCheck.message).toMatch(/varios deportistas/);
  });

  it('ZIP manipulado por la API → 400 con mensaje claro', async () => {
    const a = await addAthlete(1, 'squat', { name: 'Luis', new_person: true });
    const r = await request(app).post(`/api/athletes/${a.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(zipSync({ '../x.xls': new Uint8Array([1]) })));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/ruta peligrosa/);
  });
});

/* ============================== Estado del deportista ============================== */

describe('estado del deportista: referencia y diferencia porcentual', () => {
  it('ejemplo: Pre-test 0,72 m/s y hoy 0,79 m/s → +9,7 %', () => {
    expect(Math.round(statusDifferencePercent(0.79, 0.72)! * 10) / 10).toBe(9.7);
    expect(statusDifferencePercent(null, 0.72)).toBeNull();
  });

  it('«sin referencia» fuera del rango del Pre-test (sentadilla/banca: cargas; remo: %1RM de su regresión individual)', () => {
    const curve = loadVelocityCurve([{ load: 40, velocity: 1.2 }, { load: 60, velocity: 1.0 }, { load: 80, velocity: 0.75 }], 0.32);
    expect(curve.statusReference(60)).toEqual({ ok: true, velocity: expect.closeTo(1.0, 10) });
    expect(curve.statusReference(85)).toMatchObject({ ok: false, reason: expect.stringMatching(/fuera del rango/) });
    expect(loadVelocityCurve([], 0.32).statusReference(60)).toMatchObject({ ok: false, reason: expect.stringMatching(/no hay Pre-test/) });
    // Remo: regresión VMAX = 3,6 − 0,045·% + 0,00015·%² del Pre-test (1RM medido 90 kg, observado 30–70 % 1RM).
    const v = (pc: number) => 3.6 - 0.045 * pc + 0.00015 * pc * pc;
    const row = intensityFit([27, 36, 45, 54, 63].map((kg) => ({ load: kg, velocity: v((100 * kg) / 90) })), 90);
    expect(rowRegressionReference(row, 45, 'observed')).toEqual({ ok: true, velocity: expect.closeTo(v(50), 10) });
    expect(rowRegressionReference(row, 72, 'observed')).toMatchObject({ ok: false, reason: expect.stringMatching(/fuera del rango del Pre-test/) });
    expect(rowRegressionReference(row, 72, 'up-to-100')).toEqual({ ok: true, velocity: expect.closeTo(v(80), 10) });
    expect(rowRegressionReference(row, 95, 'up-to-100')).toMatchObject({ ok: false, reason: expect.stringMatching(/fuera del rango 0–100/) });
    expect(rowRegressionReference(intensityFit([{ load: 45, velocity: 1.8 }], null), 45, 'observed')).toMatchObject({ ok: false, reason: expect.stringMatching(/1RM/) });
  });
});

/* ============================== Exportación ============================== */

describe('exportar ciclo', () => {
  async function populated() {
    const a = await addAthlete(1, 'squat', { name: 'Luis', new_person: true });
    const prev = (await request(app).post(`/api/athletes/${a.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from(FIXTURE))).body;
    const sessions = Object.fromEntries(prev.sessions.map((s: { key: string; date: string; training: { proposal: { series: string[] } } }) => [
      s.key,
      s.date === '2026-10-23' ? { action: 'import', mainSeries: s.training.proposal.series } : { action: 'import' },
    ]));
    await request(app).post(`/api/athletes/${a.id}/tforce/confirm/${prev.token}`).send({ personConfirmed: true, sessions }).expect(200);
    const r = await addAthlete(1, 'row', { name: 'Eva', new_person: true });
    await request(app).post(`/api/athletes/${r.id}/tests/pre/points`).send({ load_kg: 45, velocity_ms: 1.8 }).expect(201);
    await request(app).put(`/api/athletes/${r.id}/tests/pre/params`).send({ one_rm_kg: 90 }).expect(200);
    await request(app).post(`/api/athletes/${r.id}/sessions`).send({ label_or_date: 'S, "1"', load_kg: 50, v1_ms: 1.7, v2_ms: 1.4 }).expect(201);
  }

  it('ZIP válido con manifiesto y CSV completos (por la API)', async () => {
    await populated();
    const r = await request(app).get('/api/cycles/1/export').buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    const files = unzipSync(new Uint8Array(r.body as Buffer));
    const manifest = JSON.parse(strFromU8(files['manifest.json']));
    expect(manifest).toMatchObject({ format: 'vbt-cycle-export', format_version: 1, cycle: { id: 1, number: 1 }, season: { year: new Date().getFullYear() } });
    expect(manifest.formulas.row.model).toBe('row-pct1rm-poly2');
    expect(manifest.intensity_percents).toEqual([...INTENSITY_PERCENTS]);
    for (const f of manifest.files) expect(files[f]).toBeDefined();
    expect(parseCsv(strFromU8(files['loads_velocities.csv']))).toHaveLength(47);
    expect(parseCsv(strFromU8(files['athletes.csv']))).toHaveLength(2);
    const pre = parseCsv(strFromU8(files['pretest.csv']));
    expect(pre.find((x) => x.model === 'row-pct1rm-poly2')).toMatchObject({ one_rm_kg: '90' });
    const tracking = parseCsv(strFromU8(files['tracking.csv']));
    expect(tracking.find((x) => x.label_or_date === 'S, "1"')).toMatchObject({ v1_ms: '1.7', v2_ms: '1.4' });
    // Sentadilla (7 pares, 1RM estimado): 30–90 %. Remo con 1 solo par: sin tabla (mínimo 3 pares).
    expect(parseCsv(strFromU8(files['intensity_table.csv'])).filter((x) => x.test === 'pre').map((x) => x.percent)).toEqual(
      INTENSITY_PERCENTS.map(String),
    );
  });

  it('ida y vuelta: exportar y reconstruir en una BD temporal da los mismos datos', async () => {
    await populated();
    const zip1 = exportCycle(db, 1).data;
    const tmp = openDb(':memory:');
    const newId = restoreCycle(tmp, zip1);
    const zip2 = exportCycle(tmp, newId).data;
    const f1 = unzipSync(zip1);
    const f2 = unzipSync(zip2);
    // Los ids cambian en la BD nueva: se comparan los datos con las relaciones resueltas.
    const canon = (files: Record<string, Uint8Array>) => {
      const ath = new Map(parseCsv(strFromU8(files['athletes.csv'])).map((a) => [a.athlete_id, `${a.person_name}|${a.exercise}`]));
      const series = new Map(parseCsv(strFromU8(files['loads_velocities.csv'])).map((s) => [s.series_id, s.file_sha256]));
      const out: Record<string, string[]> = {};
      for (const name of Object.keys(files).filter((n) => n.endsWith('.csv'))) {
        out[name] = parseCsv(strFromU8(files[name]))
          .map((r) => {
            const o: Record<string, string> = { ...r };
            for (const k of ['point_id', 'session_id', 'entry_id', 'series_id', 'person_id']) delete o[k];
            if ('athlete_id' in o) o.athlete_id = ath.get(o.athlete_id) ?? '?';
            if (o.source_series_id) o.source_series_id = series.get(o.source_series_id) ?? '?';
            return JSON.stringify(o);
          })
          .sort();
      }
      return out;
    };
    expect(canon(f2)).toEqual(canon(f1));
    const m2 = JSON.parse(strFromU8(f2['manifest.json']));
    const m1 = JSON.parse(strFromU8(f1['manifest.json']));
    expect(m2.counts).toEqual(m1.counts);
    tmp.close();
  });
});
