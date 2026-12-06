/**
 * Pruebas del ejercicio CMJ:
 *  - Cálculos (ejemplos del documento de especificaciones): altura media válida, máxima, SD, CV, historial,
 *    cambio significativo y recuperación de la prueba de fatiga.
 *  - API: alta como un ejercicio más, registro habitual, historial por persona y temporada, CMJ-fatiga, cascadas.
 *  - Análisis científico (niveles Registro habitual / Registro fatiga), exportación con ida y vuelta y migración v6 → v7.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { strFromU8, unzipSync } from 'fflate';
import { MIGRATIONS, openDb, SCHEMA_VERSION, type DB } from '../server/db.ts';
import { createApp } from '../server/app.ts';
import { exportCycle, parseCsv, restoreCycle } from '../server/export.ts';
import { cmjHistory, cmjSessionStats, fatigueReference, recoveryPercent } from '../shared/cmj.ts';
import { buildObservations, groupingVariables, variablesFor, type AnalysisData } from '../shared/analysis.ts';

let db: DB;
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  db = openDb(':memory:');
  app = createApp(db);
});
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

async function addAthlete(cycleId: number, exercise: string, body: Record<string, unknown>) {
  const r = await request(app).post(`/api/cycles/${cycleId}/exercises/${exercise}/athletes`).send(body);
  expect(r.status).toBe(201);
  return r.body as { id: number; person_id: number };
}
async function addSession(athleteId: number, date: string, heights: (number | null)[]) {
  const s = (await request(app).post(`/api/athletes/${athleteId}/cmj/sessions`).send({ session_date: date }).expect(201)).body;
  return (await request(app).patch(`/api/athletes/${athleteId}/cmj/sessions/${s.id}`).send({ heights }).expect(200)).body as { id: number; heights: (number | null)[] };
}
/** Saltos con media válida m y SD 1 (m − 1, m, m + 1). */
const three = (m: number) => [m - 1, m, m + 1];

/* ============================== Cálculos ============================== */
describe('CMJ · registro habitual', () => {
  it('5 saltos: elimina el mayor y el menor (38, 39, 40, 41, 42 → 40 cm); máxima 42; SD muestral; CV', () => {
    const s = cmjSessionStats([38, 39, 40, 41, 42]);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.validMean).toBe(40);
    expect(s.max).toBe(42);
    expect(s.removed).toEqual([38, 42]);
    expect(s.used).toEqual([39, 40, 41]);
    expect(s.sd).toBeCloseTo(1, 12); // √(((−1)² + 0² + 1²)/(3 − 1))
    expect(s.cv).toBeCloseTo(2.5, 12); // 1 / 40 · 100
  });

  it('el orden de los saltos no importa y la máxima usa todos los saltos', () => {
    const s = cmjSessionStats([42, 30, 40, 50, 41]);
    expect(s.ok && s.validMean).toBeCloseTo((41 + 42 + 40) / 3, 12);
    expect(s.ok && s.max).toBe(50);
  });

  it('3 saltos: media directa; otros números de saltos o alturas ≤ 0 no se calculan', () => {
    const s = cmjSessionStats([30, 33, 36, null, null]);
    expect(s.ok && s.validMean).toBe(33);
    expect(s.ok && s.sd).toBeCloseTo(3, 12);
    expect(s.ok && s.cv).toBeCloseTo((3 / 33) * 100, 12);
    expect(cmjSessionStats([30, 31, 32, 33])).toMatchObject({ ok: false, n: 4, reason: expect.stringMatching(/3 o 5/) });
    expect(cmjSessionStats([30, 31])).toMatchObject({ ok: false });
    expect(cmjSessionStats([])).toMatchObject({ ok: false, reason: expect.stringMatching(/sin saltos/) });
    expect(cmjSessionStats([30, 0, 32])).toMatchObject({ ok: false, reason: expect.stringMatching(/no válidas/) });
  });
});

describe('CMJ · historial y cambio significativo', () => {
  it('media y CV históricos incluyen la sesión actual; amarillo > 1 × CV (también bajadas); verde solo subidas > 2 × CV', () => {
    const rows = cmjHistory([
      { id: 1, heights: three(40) }, // CV 2,5 %
      { id: 2, heights: three(46) }, // CV 2,1739 %
      { id: 3, heights: [10, 11, 12, null, 9] }, // 4 saltos: no válida, no entra en el historial
      { id: 4, heights: three(30) }, // CV 3,333 %
      { id: 5, heights: three(39) },
    ]);
    expect(rows[0]).toMatchObject({ historyCount: 1, histMean: 40, diffPct: 0, level: 'insufficient' });
    const cv2 = (2.5 + (1 / 46) * 100) / 2;
    expect(rows[1].histMean).toBe(43);
    expect(rows[1].histCv).toBeCloseTo(cv2, 12);
    expect(rows[1].diffPct).toBeCloseTo(((46 - 43) / 43) * 100, 12); // 6,98 % > 2 × 2,34 % → verde
    expect(rows[1].level).toBe('green');
    expect(rows[2]).toMatchObject({ level: null, histMean: null, historyCount: 2 });
    expect(rows[3].histMean).toBeCloseTo(116 / 3, 12);
    expect(rows[3].diffPct!).toBeLessThan(-2 * rows[3].histCv!); // bajada > 2 × CV → amarillo, nunca verde
    expect(rows[3].level).toBe('yellow');
    // Sesión 5: |dif.| = (39 − 38,75)/38,75 = 0,65 % < CV histórico → variación normal.
    expect(rows[4].histMean).toBeCloseTo(38.75, 12);
    expect(rows[4].level).toBe('none');
  });

  it('subida entre 1 y 2 × CV → amarillo', () => {
    const rows = cmjHistory([{ id: 1, heights: three(40) }, { id: 2, heights: three(42.2) }]);
    const r = rows[1];
    expect(Math.abs(r.diffPct!)).toBeGreaterThan(r.histCv!);
    expect(Math.abs(r.diffPct!)).toBeLessThan(2 * r.histCv!);
    expect(r.level).toBe('yellow');
  });
});

describe('CMJ-fatiga · recuperación', () => {
  it('ejemplo del documento: referencia 40 cm; 5 s → 35 cm = 87,5 %; 10 s → 37 cm = 92,5 %; 15 s → 39 cm = 97,5 %', () => {
    expect(recoveryPercent(35, 40)).toBeCloseTo(87.5, 12);
    expect(recoveryPercent(37, 40)).toBeCloseTo(92.5, 12);
    expect(recoveryPercent(39, 40)).toBeCloseTo(97.5, 12);
    expect(recoveryPercent(null, 40)).toBeNull();
  });

  it('referencia = altura media válida del ÚLTIMO CMJ habitual del mismo día (no la media histórica)', () => {
    const hab = [
      { id: 1, date: '2026-10-01', position: 1, heights: three(30) },
      { id: 2, date: '2026-10-02', position: 2, heights: [38, 39, 40, 41, 42] },
      { id: 3, date: '2026-10-02', position: 3, heights: three(44) },
    ];
    expect(fatigueReference('2026-10-02', hab)).toEqual({ ok: true, height: 44, sessionId: 3 });
    expect(fatigueReference('2026-10-03', hab)).toMatchObject({ ok: false, reason: expect.stringMatching(/ese día/) });
    expect(fatigueReference('2026-10-01', [{ id: 9, date: '2026-10-01', position: 1, heights: [30, 31] }])).toMatchObject({ ok: false });
  });
});

/* ============================== API ============================== */
describe('CMJ · API como un ejercicio más', () => {
  it('alta en el ciclo sin parámetros VBT; el ciclo cuenta los deportistas CMJ', async () => {
    const a = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    expect(count('test_params')).toBe(0);
    expect((await request(app).get('/api/cycles/1').expect(200)).body.counts).toEqual({ squat: 0, bench: 0, row: 0, cmj: 1 });
    expect((await request(app).get('/api/cycles/1/exercises/cmj/athletes').expect(200)).body).toEqual([{ id: a.id, name: 'Ana' }]);
  });

  it('registro habitual: crear, guardar alturas (huecos = null), validar y borrar', async () => {
    const a = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    const s = await addSession(a.id, '2026-10-01', [38, null, 40, 41, 42]);
    expect(s.heights).toEqual([38, null, 40, 41, 42]);
    await request(app).patch(`/api/athletes/${a.id}/cmj/sessions/${s.id}`).send({ heights: [1, 2, 3, 4, 5, 6] }).expect(400);
    await request(app).patch(`/api/athletes/${a.id}/cmj/sessions/${s.id}`).send({ heights: ['x'] }).expect(400);
    await request(app).post(`/api/athletes/${a.id}/cmj/sessions`).send({ session_date: '2026-02-30' }).expect(400);
    await request(app).post(`/api/athletes/${a.id}/cmj/sessions`).send({}).expect(400);
    const d = (await request(app).get(`/api/athletes/${a.id}/cmj`).expect(200)).body;
    expect(d.sessions).toHaveLength(1);
    await request(app).delete(`/api/athletes/${a.id}/cmj/sessions/${s.id}`).expect(204);
    expect(count('cmj_jumps')).toBe(0);
  });

  it('historial: misma persona en todos los ciclos de la temporada, nunca otras temporadas ni otras personas', async () => {
    const a1 = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    const c2 = (await request(app).post('/api/seasons/1/cycles').expect(201)).body;
    const a2 = await addAthlete(c2.id, 'cmj', { person_id: a1.person_id });
    const other = await addAthlete(1, 'cmj', { name: 'Bea', new_person: true });
    const s2026b = (await request(app).post('/api/seasons').send({ year: 2099 }).expect(201)).body;
    const c99 = (await request(app).post(`/api/seasons/${s2026b.id}/cycles`).expect(201)).body;
    const a99 = await addAthlete(c99.id, 'cmj', { person_id: a1.person_id });
    await addSession(a1.id, '2026-10-01', three(40));
    await addSession(a2.id, '2026-11-01', three(46));
    await addSession(other.id, '2026-10-05', three(20));
    await addSession(a99.id, '2099-01-01', three(10));
    const d = (await request(app).get(`/api/athletes/${a2.id}/cmj`).expect(200)).body;
    expect(d.sessions).toHaveLength(1);
    expect(d.history.map((h: { session_date: string }) => h.session_date)).toEqual(['2026-10-01', '2026-11-01']);
    const rows = cmjHistory(d.history.map((h: { id: number; heights: number[] }) => ({ id: h.id, heights: h.heights })));
    expect(rows[1].histMean).toBe(43);
  });

  it('CMJ-fatiga: tiempos por defecto 5/10/15 s, configurables, 1 salto por tiempo; borrado en cascada', async () => {
    const a = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    const t = (await request(app).post(`/api/athletes/${a.id}/cmj/fatigue`).send({ test_date: '2026-10-01' }).expect(201)).body;
    expect(t.points.map((p: { time_s: number }) => p.time_s)).toEqual([5, 10, 15]);
    const t2 = (await request(app).post(`/api/athletes/${a.id}/cmj/fatigue`).send({ test_date: '2026-10-01', times: [3, 6, 30] }).expect(201)).body;
    expect(t2.points.map((p: { time_s: number }) => p.time_s)).toEqual([3, 6, 30]);
    await request(app).post(`/api/athletes/${a.id}/cmj/fatigue`).send({ test_date: '2026-10-01', times: [-1] }).expect(400);
    const p = (await request(app).post(`/api/athletes/${a.id}/cmj/fatigue/${t.id}/points`).send({ time_s: 60 }).expect(201)).body;
    await request(app).patch(`/api/athletes/${a.id}/cmj/fatigue-points/${p.id}`).send({ height_cm: 38.5 }).expect(200);
    await request(app).patch(`/api/athletes/${a.id}/cmj/fatigue-points/${p.id}`).send({ time_s: -2 }).expect(400);
    const d = (await request(app).get(`/api/athletes/${a.id}/cmj`).expect(200)).body;
    expect(d.fatigue[0].points.at(-1)).toMatchObject({ time_s: 60, height_cm: 38.5 });
    await request(app).delete(`/api/athletes/${a.id}/cmj/fatigue/${t.id}`).expect(204);
    expect(count('cmj_fatigue_points')).toBe(3);
    await request(app).delete(`/api/athletes/${a.id}`).expect(204);
    expect(count('cmj_fatigue_tests') + count('cmj_fatigue_points') + count('cmj_sessions')).toBe(0);
  });

  it('separación: rutas CMJ solo para deportistas CMJ; T-Force y detalle de series solo en VBT', async () => {
    const sq = await addAthlete(1, 'squat', { name: 'Luis', new_person: true });
    const cmj = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    await request(app).get(`/api/athletes/${sq.id}/cmj`).expect(400);
    await request(app).post(`/api/athletes/${sq.id}/cmj/sessions`).send({ session_date: '2026-10-01' }).expect(400);
    const prev = await request(app).post(`/api/athletes/${cmj.id}/tforce/preview`).set('Content-Type', 'application/zip').send(Buffer.from([0x50, 0x4b, 3, 4]));
    expect(prev.status).toBe(400);
    expect(prev.body.error).toMatch(/carga-velocidad/);
    const s = await addSession(cmj.id, '2026-10-01', three(40));
    await request(app).patch(`/api/athletes/${sq.id}/cmj/sessions/${s.id}`).send({ heights: [] }).expect(400);
  });

  it('borrar el ciclo informa de los registros CMJ y los elimina sin huérfanos', async () => {
    const a = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    await addSession(a.id, '2026-10-01', three(40));
    await request(app).post(`/api/athletes/${a.id}/cmj/fatigue`).send({ test_date: '2026-10-01' }).expect(201);
    const sum = (await request(app).get('/api/cycles/1/delete-summary').expect(200)).body;
    expect(sum.records).toMatchObject({ cmj_sessions: 1, cmj_fatigue_tests: 1 });
    await request(app).delete('/api/cycles/1').send({ confirm_cycle_id: 1, confirm_season_id: 1 }).expect(200);
    expect(count('cmj_sessions') + count('cmj_jumps') + count('cmj_fatigue_tests') + count('cmj_fatigue_points')).toBe(0);
  });
});

/* ============================== Análisis científico ============================== */
describe('CMJ · análisis científico', () => {
  it('solo variables CMJ (las VBT nunca aparecen) y X según el documento', () => {
    expect(variablesFor('cmj_habitual', 'x').map((v) => v.key)).toEqual(['session_number', 'date']);
    expect(variablesFor('cmj_habitual', 'y').map((v) => v.key)).toEqual(['valid_mean', 'max_height', 'cv_intra', 'diff_hist']);
    expect(variablesFor('cmj_fatigue', 'x').map((v) => v.key)).toEqual(['session_number', 'time_s', 'date']);
    expect(variablesFor('cmj_fatigue', 'y').map((v) => v.key)).toEqual(['height', 'recovery']);
    expect(groupingVariables('session').map((v) => v.key)).toEqual(['session_number']);
  });

  it('observaciones de registro habitual y de fatiga con los datos reales de la API', async () => {
    const a = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    await addSession(a.id, '2026-10-01', [38, 39, 40, 41, 42]);
    await addSession(a.id, '2026-10-03', three(46));
    await addSession(a.id, '2026-10-05', [10, 11]); // no válida
    const t = (await request(app).post(`/api/athletes/${a.id}/cmj/fatigue`).send({ test_date: '2026-10-01' }).expect(201)).body;
    for (const [p, h] of t.points.map((p: { id: number }, i: number) => [p, [35, 37, 39][i]] as const))
      await request(app).patch(`/api/athletes/${a.id}/cmj/fatigue-points/${p.id}`).send({ height_cm: h }).expect(200);
    const data = (await request(app).get('/api/analysis/data?exercise=cmj').expect(200)).body as AnalysisData;
    expect(data.velocity_type).toBeNull();
    expect(data.series).toEqual([]);
    const hab = buildObservations(data, 'cmj_habitual');
    expect(hab.map((o) => o.values.session_number)).toEqual([1, 2, 3]);
    expect(hab[0].values).toMatchObject({ valid_mean: 40, max_height: 42 });
    expect(hab[0].values.cv_intra).toBeCloseTo(2.5, 12);
    expect(hab[0].values.diff_hist).toEqual({ missing: expect.stringMatching(/historial insuficiente/) });
    expect(hab[1].values.diff_hist).toBeCloseTo(((46 - 43) / 43) * 100, 12);
    expect(hab[2].values.valid_mean).toEqual({ missing: expect.stringMatching(/3 o 5/) });
    const fat = buildObservations(data, 'cmj_fatigue');
    expect(fat.map((o) => [o.values.time_s, o.values.height])).toEqual([[5, 35], [10, 37], [15, 39]]);
    expect(fat.map((o) => o.values.recovery as number).map((x) => Number(x.toFixed(6)))).toEqual([87.5, 92.5, 97.5]);
  });
});

/* ============================== Exportación y migración ============================== */
describe('CMJ · exportación y migración', () => {
  it('exportar y reconstruir el ciclo conserva saltos y pruebas de fatiga (con resultados calculados en el CSV)', async () => {
    const a = await addAthlete(1, 'cmj', { name: 'Ana', new_person: true });
    await addSession(a.id, '2026-10-01', [38, 39, 40, 41, 42]);
    const t = (await request(app).post(`/api/athletes/${a.id}/cmj/fatigue`).send({ test_date: '2026-10-01' }).expect(201)).body;
    await request(app).patch(`/api/athletes/${a.id}/cmj/fatigue-points/${t.points[0].id}`).send({ height_cm: 35 }).expect(200);
    const { data } = exportCycle(db, 1);
    const files = unzipSync(data);
    const ses = parseCsv(strFromU8(files['cmj_sessions.csv']));
    expect(ses[0]).toMatchObject({ valid_mean_cm: '40', max_cm: '42', n_jumps: '5', jump1_cm: '38' });
    const fat = parseCsv(strFromU8(files['cmj_fatigue.csv']));
    expect(fat[0]).toMatchObject({ time_s: '5', height_cm: '35', reference_cm: '40', recovery_pct: '87.5' });
    expect(JSON.parse(strFromU8(files['manifest.json'])).counts).toMatchObject({ cmj_sessions: 1, cmj_fatigue_points: 3 });
    const db2 = openDb(':memory:');
    const cycleId = restoreCycle(db2, data);
    const ath = db2.prepare("SELECT id FROM athletes WHERE cycle_id = ? AND exercise = 'cmj'").get(cycleId) as { id: number };
    const jumps = db2.prepare('SELECT j.height_cm FROM cmj_jumps j JOIN cmj_sessions s ON s.id = j.session_id WHERE s.athlete_id = ? ORDER BY j.jump_number').all(ath.id);
    expect(jumps.map((j) => (j as { height_cm: number }).height_cm)).toEqual([38, 39, 40, 41, 42]);
    expect((db2.prepare('SELECT COUNT(*) AS n FROM cmj_fatigue_points').get() as { n: number }).n).toBe(3);
  });

  it('migración v6 → v7: conserva deportistas y todos sus datos, admite CMJ, mantiene las cascadas y hace copia de seguridad', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbt-v7-'));
    const file = path.join(dir, 'vbt.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = OFF');
    for (const m of MIGRATIONS.filter((x) => x.version <= 6)) {
      m.up(raw);
      raw.pragma(`user_version = ${m.version}`);
    }
    raw.exec(`
      INSERT INTO seasons (id, year, name, created_at) VALUES (1, 2026, 'Temporada 2026', '2026-01-01');
      INSERT INTO cycles (id, name, created_at, season_id, number) VALUES (1, 'Ciclo 1', '2026-01-01', 1, 1);
      INSERT INTO persons (id, name, created_at) VALUES (1, 'P', 'x');
      INSERT INTO athletes (id, cycle_id, exercise, name, person_id) VALUES (7, 1, 'squat', 'P', 1);
      INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg) VALUES (7, 'pre', 0.32, NULL);
      INSERT INTO test_points (athlete_id, test, load_kg, velocity_ms, position) VALUES (7, 'pre', 40, 1.1, 1);
      INSERT INTO sessions (athlete_id, label_or_date, load_kg, v1_ms, v2_ms, position) VALUES (7, 's', 60, 1, 0.8, 1);
      INSERT INTO tforce_series (athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind, series_datetime, load_kg, rep_count,
        velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at, series_order) VALUES
        (7, 1, 'squat', 'a.xls', 'h1', 'K', 'training', '2026-10-01T10:00:00', 60, 1, 'VMP', 1, 1, 1, 'main', 'x', 1);
      INSERT INTO tforce_reps (series_id, rep_number, load_kg, vmp_ms, vmax_ms) VALUES (1, 1, 60, 1, 1.5);
    `);
    raw.close();
    const m = openDb(file);
    expect(m.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(7);
    expect(m.prepare('SELECT id, exercise, person_id FROM athletes').all()).toEqual([{ id: 7, exercise: 'squat', person_id: 1 }]);
    const n = (t: string) => (m.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect([n('test_params'), n('test_points'), n('sessions'), n('tforce_series'), n('tforce_reps')]).toEqual([1, 1, 1, 1, 1]);
    expect(m.pragma('foreign_key_check')).toEqual([]);
    m.prepare("INSERT INTO athletes (cycle_id, exercise, name, person_id) VALUES (1, 'cmj', 'P', 1)").run();
    expect(() => m.prepare("INSERT INTO athletes (cycle_id, exercise, name, person_id) VALUES (1, 'foo', 'P', 1)").run()).toThrow();
    m.prepare('DELETE FROM athletes WHERE id = 7').run();
    expect([n('test_params'), n('test_points'), n('sessions'), n('tforce_series'), n('tforce_reps')]).toEqual([0, 0, 0, 0, 0]);
    expect(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.includes('-v6-'))).toBe(true);
    m.close();
  });
});
