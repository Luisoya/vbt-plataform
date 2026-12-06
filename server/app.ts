import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DB } from './db.ts';
import { EXERCISES, EXERCISE_KEYS, isExerciseKey, isTestKey, isVbtExerciseKey, type ExerciseKey, type TestKey } from '../shared/exercises.ts';
import { DEFAULT_FATIGUE_TIMES, CMJ_MAX_JUMPS } from '../shared/cmj.ts';
import { markManualEdit, syncTransferFrom, syncTransferInto } from './transfer.ts';
import { confirmImport, ImportError, previewImport, refreshPreview, type Decisions } from './importer.ts';
import { MAX_ZIP_BYTES, normName, ZipRejectedError } from './tforce.ts';
import { exportCycle } from './export.ts';
import { loadVelocityCurve } from '../shared/curve.ts';

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function intParam(v: string | string[] | undefined, name: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Parámetro ${name} no válido`);
  return n;
}

function exerciseParam(v: string | string[] | undefined): ExerciseKey {
  if (!isExerciseKey(v)) throw new HttpError(400, 'Ejercicio no válido');
  return v;
}

function testParam(v: string | string[] | undefined): TestKey {
  if (!isTestKey(v)) throw new HttpError(400, 'Test no válido (pre o post)');
  return v;
}

/** undefined = campo ausente; null = vacío; número finito = valor. Cualquier otro valor → 400. */
function optNumber(body: Record<string, unknown>, key: string): number | null | undefined {
  if (!(key in body)) return undefined;
  const v = body[key];
  if (v === null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  throw new HttpError(400, `Valor numérico no válido en ${key}`);
}

function optString(body: Record<string, unknown>, key: string): string | undefined {
  if (!(key in body)) return undefined;
  const v = body[key];
  if (v === null) return '';
  if (typeof v !== 'string') throw new HttpError(400, `Texto no válido en ${key}`);
  return v;
}

function bodyOf(req: Request): Record<string, unknown> {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

/** Nombre obligatorio para renombrar temporadas y ciclos: texto sin espacios sobrantes, 1–80 caracteres. */
export const MAX_NAME_LENGTH = 80;
function requiredName(body: Record<string, unknown>): string {
  const name = (optString(body, 'name') ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'El nombre es obligatorio');
  if (name.length > MAX_NAME_LENGTH) throw new HttpError(400, `El nombre no puede superar ${MAX_NAME_LENGTH} caracteres`);
  return name;
}

interface AthleteRow {
  id: number;
  cycle_id: number;
  exercise: ExerciseKey;
  name: string;
  person_id: number;
}

export function createApp(db: DB) {
  const app = express();
  app.use(express.json());

  const q = {
    seasons: db.prepare(
      `SELECT s.id, s.year, s.name, s.created_at, (SELECT COUNT(*) FROM cycles c WHERE c.season_id = s.id) AS cycle_count
         FROM seasons s ORDER BY s.year`,
    ),
    season: db.prepare('SELECT id, year, name, created_at FROM seasons WHERE id = ?'),
    cyclesOfSeason: db.prepare(
      `SELECT c.id, c.name, c.number, c.created_at, c.season_id,
              (SELECT COUNT(*) FROM athletes a WHERE a.cycle_id = c.id) AS athlete_count
         FROM cycles c WHERE c.season_id = ? ORDER BY c.number`,
    ),
    allCycles: db.prepare(
      `SELECT c.id, c.name, c.number, c.created_at, c.season_id,
              (SELECT COUNT(*) FROM athletes a WHERE a.cycle_id = c.id) AS athlete_count
         FROM cycles c JOIN seasons s ON s.id = c.season_id ORDER BY s.year, c.number`,
    ),
    cycle: db.prepare('SELECT id, name, number, created_at, season_id FROM cycles WHERE id = ?'),
    nextCycleNumber: db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM cycles WHERE season_id = ?'),
    insertCycle: db.prepare('INSERT INTO cycles (name, created_at, season_id, number) VALUES (?, ?, ?, ?)'),
    countsByExercise: db.prepare('SELECT exercise, COUNT(*) AS n FROM athletes WHERE cycle_id = ? GROUP BY exercise'),
    athletesOf: db.prepare('SELECT id, name FROM athletes WHERE cycle_id = ? AND exercise = ? ORDER BY id'),
    insertAthlete: db.prepare('INSERT INTO athletes (cycle_id, exercise, name, person_id) VALUES (?, ?, ?, ?)'),
    insertParams: db.prepare('INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg) VALUES (?, ?, ?, ?)'),
    athlete: db.prepare('SELECT id, cycle_id, exercise, name, person_id FROM athletes WHERE id = ?'),
    athleteScoped: db.prepare('SELECT id, cycle_id, exercise, name, person_id FROM athletes WHERE id = ? AND cycle_id = ? AND exercise = ?'),
    deleteAthlete: db.prepare('DELETE FROM athletes WHERE id = ?'),
    persons: db.prepare('SELECT id, name FROM persons ORDER BY name COLLATE NOCASE, id'),
    person: db.prepare('SELECT id, name FROM persons WHERE id = ?'),
    insertPerson: db.prepare('INSERT INTO persons (name, created_at) VALUES (?, ?)'),
    points: db.prepare(
      'SELECT id, test, load_kg, velocity_ms, position, source FROM test_points WHERE athlete_id = ? ORDER BY position, id',
    ),
    point: db.prepare('SELECT id, test, load_kg, velocity_ms, position, source FROM test_points WHERE id = ? AND athlete_id = ?'),
    nextPointPos: db.prepare(
      'SELECT COALESCE(MAX(position), 0) + 1 AS p FROM test_points WHERE athlete_id = ? AND test = ?',
    ),
    insertPoint: db.prepare(
      'INSERT INTO test_points (athlete_id, test, load_kg, velocity_ms, position) VALUES (?, ?, ?, ?, ?)',
    ),
    deletePoint: db.prepare('DELETE FROM test_points WHERE id = ? AND athlete_id = ?'),
    params: db.prepare('SELECT test, v1rm_ms, one_rm_kg, source, source_detail FROM test_params WHERE athlete_id = ?'),
    param: db.prepare('SELECT v1rm_ms, one_rm_kg FROM test_params WHERE athlete_id = ? AND test = ?'),
    upsertParams: db.prepare(
      `INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg) VALUES (?, ?, ?, ?)
       ON CONFLICT (athlete_id, test) DO UPDATE SET v1rm_ms = excluded.v1rm_ms, one_rm_kg = excluded.one_rm_kg`,
    ),
    sessions: db.prepare(
      `SELECT id, label_or_date, load_kg, v1_ms, v2_ms, position, session_datetime, source
         FROM sessions WHERE athlete_id = ? ORDER BY position, id`,
    ),
    session: db.prepare(
      'SELECT id, label_or_date, load_kg, v1_ms, v2_ms, position, session_datetime, source FROM sessions WHERE id = ? AND athlete_id = ?',
    ),
    nextSessionPos: db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM sessions WHERE athlete_id = ?'),
    insertSession: db.prepare(
      'INSERT INTO sessions (athlete_id, label_or_date, load_kg, v1_ms, v2_ms, position) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id = ? AND athlete_id = ?'),
    status: db.prepare(
      'SELECT id, session_datetime, load_kg, best_velocity_ms, velocity_type FROM status_entries WHERE athlete_id = ? ORDER BY session_datetime, load_kg',
    ),
  };

  function requireSeason(id: number) {
    const s = q.season.get(id) as { id: number; year: number; name: string; created_at: string } | undefined;
    if (!s) throw new HttpError(404, 'Temporada no encontrada');
    return s;
  }

  function requireCycle(id: number) {
    const c = q.cycle.get(id) as { id: number; name: string; number: number; created_at: string; season_id: number } | undefined;
    if (!c) throw new HttpError(404, 'Ciclo no encontrado');
    return c;
  }

  function requireAthlete(id: number): AthleteRow {
    const a = q.athlete.get(id) as AthleteRow | undefined;
    if (!a) throw new HttpError(404, 'Deportista no encontrado');
    return a;
  }

  function cycleDto(id: number) {
    const c = requireCycle(id);
    const season = requireSeason(c.season_id);
    const rows = q.countsByExercise.all(c.id) as Array<{ exercise: ExerciseKey; n: number }>;
    const counts = Object.fromEntries(EXERCISE_KEYS.map((k) => [k, rows.find((r) => r.exercise === k)?.n ?? 0]));
    return { ...c, season, counts };
  }

  function athleteDetail(a: AthleteRow) {
    const pts = q.points.all(a.id) as Array<{ id: number; test: TestKey; load_kg: number | null; velocity_ms: number | null; position: number; source: string }>;
    const params = q.params.all(a.id) as Array<{ test: TestKey; v1rm_ms: number | null; one_rm_kg: number | null; source: string; source_detail: string | null }>;
    const test = (t: TestKey) => {
      const p = params.find((x) => x.test === t);
      return {
        points: pts.filter((x) => x.test === t),
        v1rm_ms: p?.v1rm_ms ?? null,
        one_rm_kg: p?.one_rm_kg ?? null,
        source: p?.source ?? 'manual',
        source_detail: p?.source_detail ? JSON.parse(p.source_detail) : null,
      };
    };
    return {
      ...a,
      tests: { pre: test('pre'), post: test('post') },
      sessions: q.sessions.all(a.id),
      status: q.status.all(a.id),
    };
  }

  /** Tras editar a mano un test: procedencia «manual» y, si es el Post-test, propagación al ciclo siguiente. */
  function afterTestEdit(athleteId: number, test: TestKey) {
    markManualEdit(db, athleteId, test);
    if (test === 'post') syncTransferFrom(db, athleteId);
  }

  /* ---------- Temporadas ---------- */
  app.get('/api/seasons', (_req, res) => {
    res.json(q.seasons.all());
  });

  app.post('/api/seasons', (req, res) => {
    const y = optNumber(bodyOf(req), 'year');
    const last = (db.prepare('SELECT MAX(year) AS y FROM seasons').get() as { y: number | null }).y;
    const year = y ?? (last != null ? last + 1 : new Date().getFullYear());
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError(400, 'Año de temporada no válido');
    if (db.prepare('SELECT 1 FROM seasons WHERE year = ?').get(year)) throw new HttpError(409, `La Temporada ${year} ya existe`);
    const info = db.prepare('INSERT INTO seasons (year, name, created_at) VALUES (?, ?, ?)').run(year, `Temporada ${year}`, new Date().toISOString());
    res.status(201).json(requireSeason(Number(info.lastInsertRowid)));
  });

  app.get('/api/seasons/:seasonId', (req, res) => {
    const s = requireSeason(intParam(req.params.seasonId, 'seasonId'));
    res.json({ ...s, cycles: q.cyclesOfSeason.all(s.id) });
  });

  /** Renombrar una temporada: solo cambia el nombre (el año y sus ciclos no se modifican). */
  app.patch('/api/seasons/:seasonId', (req, res) => {
    const s = requireSeason(intParam(req.params.seasonId, 'seasonId'));
    const name = requiredName(bodyOf(req));
    db.prepare('UPDATE seasons SET name = ? WHERE id = ?').run(name, s.id);
    res.json(requireSeason(s.id));
  });

  function seasonDeleteSummary(seasonId: number) {
    const s = requireSeason(seasonId);
    const n = (sql: string) => (db.prepare(sql).get(seasonId) as { n: number }).n;
    const ath = 'SELECT a.id FROM athletes a JOIN cycles c ON c.id = a.cycle_id WHERE c.season_id = ?';
    return {
      season: s,
      cycles: n('SELECT COUNT(*) AS n FROM cycles WHERE season_id = ?'),
      athletes: n(`SELECT COUNT(*) AS n FROM (${ath})`),
      records: {
        test_points: n(`SELECT COUNT(*) AS n FROM test_points WHERE athlete_id IN (${ath})`),
        sessions: n(`SELECT COUNT(*) AS n FROM sessions WHERE athlete_id IN (${ath})`),
        status_entries: n(`SELECT COUNT(*) AS n FROM status_entries WHERE athlete_id IN (${ath})`),
        imported_series: n(`SELECT COUNT(*) AS n FROM tforce_series WHERE athlete_id IN (${ath})`),
        cmj_sessions: n(`SELECT COUNT(*) AS n FROM cmj_sessions WHERE athlete_id IN (${ath})`),
        cmj_fatigue_tests: n(`SELECT COUNT(*) AS n FROM cmj_fatigue_tests WHERE athlete_id IN (${ath})`),
      },
    };
  }

  app.get('/api/seasons/:seasonId/delete-summary', (req, res) => {
    res.json(seasonDeleteSummary(intParam(req.params.seasonId, 'seasonId')));
  });

  /** Borrado de una temporada con todos sus ciclos (en cascada). Exige confirmar explícitamente su id y su año. */
  app.delete('/api/seasons/:seasonId', (req, res) => {
    const id = intParam(req.params.seasonId, 'seasonId');
    const s = requireSeason(id);
    const b = bodyOf(req);
    if (b.confirm_season_id !== s.id || b.confirm_year !== s.year)
      throw new HttpError(400, 'Confirmación no válida: indica la temporada y el año que se van a eliminar');
    const summary = seasonDeleteSummary(id);
    db.transaction(() => {
      // Ciclos explícitamente (cascada a deportistas → puntos, parámetros, sesiones, estado y series) y después la temporada.
      db.prepare('DELETE FROM cycles WHERE season_id = ?').run(id);
      db.prepare('DELETE FROM seasons WHERE id = ?').run(id);
    })();
    res.json({ deleted: summary });
  });

  /** Crear ciclo: numeración propia de cada temporada (1, 2, 3…). */
  app.post('/api/seasons/:seasonId/cycles', (req, res) => {
    const s = requireSeason(intParam(req.params.seasonId, 'seasonId'));
    const id = db.transaction(() => {
      const { n } = q.nextCycleNumber.get(s.id) as { n: number };
      return Number(q.insertCycle.run(`Ciclo de entrenamiento ${n}`, new Date().toISOString(), s.id, n).lastInsertRowid);
    })();
    res.status(201).json(cycleDto(id));
  });

  /* ---------- Ciclos ---------- */
  app.get('/api/cycles', (_req, res) => {
    res.json(q.allCycles.all());
  });

  app.get('/api/cycles/:cycleId', (req, res) => {
    res.json(cycleDto(intParam(req.params.cycleId, 'cycleId')));
  });

  /** Renombrar un ciclo: solo cambia el nombre (número, temporada, deportistas y datos no se modifican). */
  app.patch('/api/cycles/:cycleId', (req, res) => {
    const c = requireCycle(intParam(req.params.cycleId, 'cycleId'));
    const name = requiredName(bodyOf(req));
    db.prepare('UPDATE cycles SET name = ? WHERE id = ?').run(name, c.id);
    res.json(cycleDto(c.id));
  });

  function deleteSummary(cycleId: number) {
    const c = cycleDto(cycleId);
    const n = (sql: string) => (db.prepare(sql).get(cycleId) as { n: number }).n;
    const sub = 'SELECT id FROM athletes WHERE cycle_id = ?';
    return {
      cycle: { id: c.id, name: c.name, number: c.number },
      season: c.season,
      athletes: n('SELECT COUNT(*) AS n FROM athletes WHERE cycle_id = ?'),
      records: {
        test_points: n(`SELECT COUNT(*) AS n FROM test_points WHERE athlete_id IN (${sub})`),
        sessions: n(`SELECT COUNT(*) AS n FROM sessions WHERE athlete_id IN (${sub})`),
        status_entries: n(`SELECT COUNT(*) AS n FROM status_entries WHERE athlete_id IN (${sub})`),
        imported_series: n(`SELECT COUNT(*) AS n FROM tforce_series WHERE athlete_id IN (${sub})`),
        cmj_sessions: n(`SELECT COUNT(*) AS n FROM cmj_sessions WHERE athlete_id IN (${sub})`),
        cmj_fatigue_tests: n(`SELECT COUNT(*) AS n FROM cmj_fatigue_tests WHERE athlete_id IN (${sub})`),
      },
    };
  }

  app.get('/api/cycles/:cycleId/delete-summary', (req, res) => {
    res.json(deleteSummary(intParam(req.params.cycleId, 'cycleId')));
  });

  /** Borrado en cascada. Exige confirmar explícitamente el id del ciclo y de su temporada (sin acciones ambiguas). */
  app.delete('/api/cycles/:cycleId', (req, res) => {
    const id = intParam(req.params.cycleId, 'cycleId');
    const c = requireCycle(id);
    const b = bodyOf(req);
    if (b.confirm_cycle_id !== c.id || b.confirm_season_id !== c.season_id)
      throw new HttpError(400, 'Confirmación no válida: indica el ciclo y la temporada que se van a eliminar');
    const summary = deleteSummary(id);
    db.prepare('DELETE FROM cycles WHERE id = ?').run(id); // cascada: deportistas → puntos, parámetros, sesiones, estado y series
    res.json({ deleted: summary });
  });

  app.get('/api/cycles/:cycleId/export', (req, res) => {
    const c = requireCycle(intParam(req.params.cycleId, 'cycleId'));
    const { fileName, data } = exportCycle(db, c.id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(Buffer.from(data));
  });

  /* ---------- Personas (identidad estable del deportista) ---------- */
  app.get('/api/persons', (_req, res) => {
    res.json(q.persons.all());
  });

  /* ---------- Deportistas (siempre dentro de un ciclo y un ejercicio) ---------- */
  app.get('/api/cycles/:cycleId/exercises/:exercise/athletes', (req, res) => {
    const c = requireCycle(intParam(req.params.cycleId, 'cycleId'));
    const ex = exerciseParam(req.params.exercise);
    res.json(q.athletesOf.all(c.id, ex));
  });

  /**
   * Alta de un deportista en un ciclo y ejercicio: con `person_id` (persona existente) o con `name`.
   * Si el nombre coincide con una persona existente y no se indica `new_person: true`, responde 409 con las
   * candidatas para que el usuario confirme si es la misma persona (nunca se fusiona sin confirmación).
   */
  app.post('/api/cycles/:cycleId/exercises/:exercise/athletes', (req, res) => {
    const c = requireCycle(intParam(req.params.cycleId, 'cycleId'));
    const ex = exerciseParam(req.params.exercise);
    const b = bodyOf(req);
    const personId = optNumber(b, 'person_id');
    let person: { id: number; name: string } | undefined;
    if (personId != null) {
      person = q.person.get(personId) as { id: number; name: string } | undefined;
      if (!person) throw new HttpError(404, 'Persona no encontrada');
    } else {
      const name = (optString(b, 'name') ?? '').trim();
      if (!name) throw new HttpError(400, 'El nombre es obligatorio');
      if (b.new_person !== true) {
        const candidates = (q.persons.all() as Array<{ id: number; name: string }>).filter((p) => normName(p.name) === normName(name));
        if (candidates.length) throw new HttpError(409, 'Ya existe una persona con ese nombre', { candidates });
      }
      person = { id: Number(q.insertPerson.run(name, new Date().toISOString()).lastInsertRowid), name };
    }
    if (db.prepare('SELECT 1 FROM athletes WHERE cycle_id = ? AND exercise = ? AND person_id = ?').get(c.id, ex, person.id))
      throw new HttpError(409, `${person.name} ya está en este ciclo y ejercicio`);
    const a = db.transaction(() => {
      const id = Number(q.insertAthlete.run(c.id, ex, person!.name, person!.id).lastInsertRowid);
      // El CMJ no tiene tests carga-velocidad: sin parámetros V1RM/1RM ni transferencia Post-test → Pre-test.
      if (isVbtExerciseKey(ex)) {
        // Pre y post tienen parámetros independientes; V1RM por defecto según el ejercicio (null en remo tumbado).
        q.insertParams.run(id, 'pre', EXERCISES[ex].defaultV1rm, null);
        q.insertParams.run(id, 'post', EXERCISES[ex].defaultV1rm, null);
        // Transferencia automática desde el Post-test del ciclo anterior (misma temporada), si existe.
        syncTransferInto(db, id);
      }
      return requireAthlete(id);
    })();
    res.status(201).json(athleteDetail(a));
  });

  app.get('/api/cycles/:cycleId/exercises/:exercise/athletes/:athleteId', (req, res) => {
    const cycleId = intParam(req.params.cycleId, 'cycleId');
    const ex = exerciseParam(req.params.exercise);
    const a = q.athleteScoped.get(intParam(req.params.athleteId, 'athleteId'), cycleId, ex) as AthleteRow | undefined;
    if (!a) throw new HttpError(404, 'Deportista no encontrado en este ciclo y ejercicio');
    res.json(athleteDetail(a));
  });

  app.delete('/api/athletes/:athleteId', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    q.deleteAthlete.run(a.id); // cascada: puntos, parámetros, sesiones, estado y series importadas
    res.status(204).end();
  });

  /* ---------- Puntos del test ---------- */
  app.post('/api/athletes/:athleteId/tests/:test/points', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const test = testParam(req.params.test);
    const b = bodyOf(req);
    const load = optNumber(b, 'load_kg') ?? null;
    const vel = optNumber(b, 'velocity_ms') ?? null;
    const p = db.transaction(() => {
      const { p: pos } = q.nextPointPos.get(a.id, test) as { p: number };
      const info = q.insertPoint.run(a.id, test, load, vel, pos);
      afterTestEdit(a.id, test);
      return q.point.get(Number(info.lastInsertRowid), a.id);
    })();
    res.status(201).json(p);
  });

  app.patch('/api/athletes/:athleteId/points/:pointId', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const id = intParam(req.params.pointId, 'pointId');
    const cur = q.point.get(id, a.id) as { test: TestKey; load_kg: number | null; velocity_ms: number | null } | undefined;
    if (!cur) throw new HttpError(404, 'Punto no encontrado para este deportista');
    const b = bodyOf(req);
    const load = optNumber(b, 'load_kg');
    const vel = optNumber(b, 'velocity_ms');
    db.transaction(() => {
      db.prepare("UPDATE test_points SET load_kg = ?, velocity_ms = ?, source = 'manual' WHERE id = ? AND athlete_id = ?").run(
        load === undefined ? cur.load_kg : load,
        vel === undefined ? cur.velocity_ms : vel,
        id,
        a.id,
      );
      afterTestEdit(a.id, cur.test);
    })();
    res.json(q.point.get(id, a.id));
  });

  app.delete('/api/athletes/:athleteId/points/:pointId', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const id = intParam(req.params.pointId, 'pointId');
    const cur = q.point.get(id, a.id) as { test: TestKey } | undefined;
    if (!cur) throw new HttpError(404, 'Punto no encontrado para este deportista');
    db.transaction(() => {
      q.deletePoint.run(id, a.id);
      afterTestEdit(a.id, cur.test);
    })();
    res.status(204).end();
  });

  /* ---------- Parámetros del test (V1RM y 1RM medido); solo se modifican los campos enviados ---------- */
  app.put('/api/athletes/:athleteId/tests/:test/params', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const test = testParam(req.params.test);
    const b = bodyOf(req);
    const v1rm = optNumber(b, 'v1rm_ms');
    const oneRm = optNumber(b, 'one_rm_kg');
    const cur = (q.param.get(a.id, test) as { v1rm_ms: number | null; one_rm_kg: number | null } | undefined) ?? {
      v1rm_ms: null,
      one_rm_kg: null,
    };
    const next = {
      v1rm_ms: v1rm === undefined ? cur.v1rm_ms : v1rm,
      one_rm_kg: oneRm === undefined ? cur.one_rm_kg : oneRm,
    };
    db.transaction(() => {
      q.upsertParams.run(a.id, test, next.v1rm_ms, next.one_rm_kg);
      afterTestEdit(a.id, test);
    })();
    res.json({ test, ...next });
  });

  /* ---------- Sesiones de seguimiento (V1 = rep. más rápida, V2 = última rep. de la serie principal) ---------- */
  app.post('/api/athletes/:athleteId/sessions', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const b = bodyOf(req);
    const label = optString(b, 'label_or_date') ?? '';
    const load = optNumber(b, 'load_kg') ?? null;
    const v1 = optNumber(b, 'v1_ms') ?? null;
    const v2 = optNumber(b, 'v2_ms') ?? null;
    const s = db.transaction(() => {
      const { p: pos } = q.nextSessionPos.get(a.id) as { p: number };
      const info = q.insertSession.run(a.id, label, load, v1, v2, pos);
      return q.session.get(Number(info.lastInsertRowid), a.id);
    })();
    res.status(201).json(s);
  });

  app.patch('/api/athletes/:athleteId/sessions/:sessionId', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const id = intParam(req.params.sessionId, 'sessionId');
    const cur = q.session.get(id, a.id) as
      | { label_or_date: string; load_kg: number | null; v1_ms: number | null; v2_ms: number | null }
      | undefined;
    if (!cur) throw new HttpError(404, 'Sesión no encontrada para este deportista');
    const b = bodyOf(req);
    const label = optString(b, 'label_or_date');
    const load = optNumber(b, 'load_kg');
    const v1 = optNumber(b, 'v1_ms');
    const v2 = optNumber(b, 'v2_ms');
    db.prepare('UPDATE sessions SET label_or_date = ?, load_kg = ?, v1_ms = ?, v2_ms = ? WHERE id = ? AND athlete_id = ?').run(
      label === undefined ? cur.label_or_date : label,
      load === undefined ? cur.load_kg : load,
      v1 === undefined ? cur.v1_ms : v1,
      v2 === undefined ? cur.v2_ms : v2,
      id,
      a.id,
    );
    res.json(q.session.get(id, a.id));
  });

  /**
   * Detalle de una sesión del seguimiento (v2.1, carga diferida al desplegarla): todas sus series en orden real
   * con sus repeticiones. Solo se envía la velocidad del ejercicio (VMP en sentadilla y banca, VMAX en remo).
   */
  app.get('/api/athletes/:athleteId/sessions/:sessionId/detail', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const id = intParam(req.params.sessionId, 'sessionId');
    const s = db.prepare('SELECT id, source, source_series_id FROM sessions WHERE id = ? AND athlete_id = ?').get(id, a.id) as
      | { id: number; source: string; source_series_id: number | null }
      | undefined;
    if (!s) throw new HttpError(404, 'Sesión no encontrada para este deportista');
    if (!isVbtExerciseKey(a.exercise)) throw new HttpError(400, 'El detalle de series solo existe en los ejercicios de carga-velocidad');
    const vt = EXERCISES[a.exercise].velocityVariable;
    const none = (reason: string) => res.json({ session_id: s.id, velocity_type: vt, has_detail: false, reason, order_uncertain: false, series: [] });
    if (s.source !== 'tforce') return none('Sesión registrada manualmente: solo se conservan los valores resumidos (carga, V1 y V2).');
    const ref = s.source_series_id
      ? (db.prepare('SELECT session_key FROM tforce_series WHERE id = ? AND athlete_id = ?').get(s.source_series_id, a.id) as { session_key: string } | undefined)
      : undefined;
    if (!ref) return none('No se encuentran las series de origen de esta sesión importada.');
    const series = db
      .prepare(
        `SELECT id, series_order, series_datetime, file_name, source_folder, load_kg, rep_count, role, session_kind
           FROM tforce_series WHERE athlete_id = ? AND session_key = ? ORDER BY series_datetime, id`,
      )
      .all(a.id, ref.session_key) as Array<Record<string, unknown> & { id: number; series_datetime: string }>;
    const repsQ = db.prepare(
      `SELECT rep_number, load_kg, ${vt === 'VMP' ? 'vmp_ms' : 'vmax_ms'} AS velocity_ms FROM tforce_reps WHERE series_id = ? ORDER BY rep_number`,
    );
    const out = series.map((x, i) => {
      const reps = repsQ.all(x.id) as Array<{ rep_number: number; load_kg: number; velocity_ms: number | null }>;
      return { ...x, series_order: (x.series_order as number | null) ?? i + 1, has_reps: reps.length > 0, reps };
    });
    const hasDetail = out.some((x) => x.has_reps);
    const datetimes = series.map((x) => x.series_datetime);
    res.json({
      session_id: s.id,
      velocity_type: vt,
      has_detail: hasDetail,
      reason: hasDetail ? null : 'Sesión importada antes de la versión 2.1: solo se conservan los valores resumidos de cada serie (sin repeticiones individuales).',
      // El orden se determina por la hora del archivo; si dos series comparten hora exacta, no se puede asegurar.
      order_uncertain: new Set(datetimes).size !== datetimes.length,
      series: out,
    });
  });

  app.delete('/api/athletes/:athleteId/sessions/:sessionId', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    const info = q.deleteSession.run(intParam(req.params.sessionId, 'sessionId'), a.id);
    if (info.changes === 0) throw new HttpError(404, 'Sesión no encontrada para este deportista');
    res.status(204).end();
  });

  /* ---------- CMJ: registro habitual (3 o 5 saltos) y CMJ-fatiga (1 salto por instante temporal) ----------
   * Solo se guardan los datos medidos (fechas, alturas y tiempos). Altura media válida, máxima, SD, CV, historial,
   * cambio significativo y recuperación se calculan siempre con shared/cmj.ts (interfaz, exportación y análisis).
   */
  function requireCmjAthlete(id: number): AthleteRow {
    const a = requireAthlete(id);
    if (a.exercise !== 'cmj') throw new HttpError(400, 'Este deportista no pertenece al ejercicio CMJ');
    return a;
  }

  /** Fecha obligatoria «AAAA-MM-DD» válida. */
  function dateField(body: Record<string, unknown>, key: string, required: boolean): string | undefined {
    if (!(key in body)) {
      if (required) throw new HttpError(400, `La fecha (${key}) es obligatoria`);
      return undefined;
    }
    const v = body[key];
    const m = typeof v === 'string' ? v.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
    const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
    if (!m || !d || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) throw new HttpError(400, `Fecha no válida en ${key} (AAAA-MM-DD)`);
    return v as string;
  }

  function cmjSessionsOf(athleteId: number) {
    const rows = db.prepare('SELECT id, session_date, position FROM cmj_sessions WHERE athlete_id = ? ORDER BY session_date, position, id').all(athleteId) as Array<{
      id: number;
      session_date: string;
      position: number;
    }>;
    return rows.map((r) => ({ ...r, heights: cmjHeights(r.id) }));
  }

  function cmjHeights(sessionId: number): (number | null)[] {
    const heights: (number | null)[] = Array(CMJ_MAX_JUMPS).fill(null);
    for (const j of db.prepare('SELECT jump_number, height_cm FROM cmj_jumps WHERE session_id = ?').all(sessionId) as Array<{ jump_number: number; height_cm: number }>)
      heights[j.jump_number - 1] = j.height_cm;
    return heights;
  }

  function cmjFatigueOf(athleteId: number) {
    const tests = db.prepare('SELECT id, test_date, position FROM cmj_fatigue_tests WHERE athlete_id = ? ORDER BY test_date, position, id').all(athleteId) as Array<{
      id: number;
      test_date: string;
      position: number;
    }>;
    const pq = db.prepare('SELECT id, time_s, height_cm, position FROM cmj_fatigue_points WHERE test_id = ? ORDER BY position, id');
    return tests.map((t) => ({ ...t, points: pq.all(t.id) as Array<{ id: number; time_s: number | null; height_cm: number | null; position: number }> }));
  }

  function requireCmjSession(athleteId: number, sessionId: number) {
    const s = db.prepare('SELECT id, session_date, position FROM cmj_sessions WHERE id = ? AND athlete_id = ?').get(sessionId, athleteId) as
      | { id: number; session_date: string; position: number }
      | undefined;
    if (!s) throw new HttpError(404, 'Registro CMJ no encontrado para este deportista');
    return s;
  }

  function requireFatigueTest(athleteId: number, testId: number) {
    const t = db.prepare('SELECT id, test_date, position FROM cmj_fatigue_tests WHERE id = ? AND athlete_id = ?').get(testId, athleteId) as
      | { id: number; test_date: string; position: number }
      | undefined;
    if (!t) throw new HttpError(404, 'Prueba de fatiga no encontrada para este deportista');
    return t;
  }

  /** Tiempo (s) opcional: número finito ≥ 0 o vacío. */
  function timeField(body: Record<string, unknown>): number | null | undefined {
    const t = optNumber(body, 'time_s');
    if (t != null && t < 0) throw new HttpError(400, 'El tiempo no puede ser negativo');
    return t;
  }

  /**
   * Datos CMJ de un deportista: sus registros habituales y pruebas de fatiga + el historial de la MISMA persona en la
   * temporada actual (todos sus ciclos), que es la base del CV histórico y del cambio significativo.
   */
  app.get('/api/athletes/:athleteId/cmj', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const c = requireCycle(a.cycle_id);
    const season = requireSeason(c.season_id);
    const history = (
      db
        .prepare(
          `SELECT cs.id, cs.athlete_id, cs.session_date, cs.position, c.id AS cycle_id, c.name AS cycle_name, c.number AS cycle_number
             FROM cmj_sessions cs JOIN athletes a ON a.id = cs.athlete_id JOIN cycles c ON c.id = a.cycle_id
            WHERE a.person_id = ? AND a.exercise = 'cmj' AND c.season_id = ?
            ORDER BY cs.session_date, c.number, cs.position, cs.id`,
        )
        .all(a.person_id, season.id) as Array<{ id: number }>
    ).map((h) => ({ ...h, heights: cmjHeights(h.id) }));
    res.json({
      athlete_id: a.id,
      person_id: a.person_id,
      cycle: { id: c.id, name: c.name, number: c.number },
      season: { id: season.id, name: season.name },
      sessions: cmjSessionsOf(a.id),
      history,
      fatigue: cmjFatigueOf(a.id),
    });
  });

  app.post('/api/athletes/:athleteId/cmj/sessions', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const date = dateField(bodyOf(req), 'session_date', true)!;
    const id = db.transaction(() => {
      const { p } = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM cmj_sessions WHERE athlete_id = ?').get(a.id) as { p: number };
      return Number(
        db.prepare('INSERT INTO cmj_sessions (athlete_id, session_date, position, created_at) VALUES (?, ?, ?, ?)').run(a.id, date, p, new Date().toISOString())
          .lastInsertRowid,
      );
    })();
    res.status(201).json({ ...requireCmjSession(a.id, id), heights: cmjHeights(id) });
  });

  /** Modifica la fecha y/o las alturas (array de hasta 5 valores; null = salto no registrado). */
  app.patch('/api/athletes/:athleteId/cmj/sessions/:sessionId', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const s = requireCmjSession(a.id, intParam(req.params.sessionId, 'sessionId'));
    const b = bodyOf(req);
    const date = dateField(b, 'session_date', false);
    let heights: (number | null)[] | undefined;
    if ('heights' in b) {
      const h = b.heights;
      if (!Array.isArray(h) || h.length > CMJ_MAX_JUMPS || !h.every((x) => x === null || (typeof x === 'number' && Number.isFinite(x))))
        throw new HttpError(400, `Alturas no válidas: hasta ${CMJ_MAX_JUMPS} números o vacíos`);
      heights = h as (number | null)[];
    }
    db.transaction(() => {
      if (date !== undefined) db.prepare('UPDATE cmj_sessions SET session_date = ? WHERE id = ?').run(date, s.id);
      if (heights) {
        db.prepare('DELETE FROM cmj_jumps WHERE session_id = ?').run(s.id);
        const ins = db.prepare('INSERT INTO cmj_jumps (session_id, jump_number, height_cm) VALUES (?, ?, ?)');
        heights.forEach((x, i) => x !== null && ins.run(s.id, i + 1, x));
      }
    })();
    res.json({ ...requireCmjSession(a.id, s.id), heights: cmjHeights(s.id) });
  });

  app.delete('/api/athletes/:athleteId/cmj/sessions/:sessionId', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const s = requireCmjSession(a.id, intParam(req.params.sessionId, 'sessionId'));
    db.prepare('DELETE FROM cmj_sessions WHERE id = ?').run(s.id); // cascada: saltos
    res.status(204).end();
  });

  /** Nueva prueba de fatiga con sus tiempos (por defecto 5, 10 y 15 s), sin alturas. */
  app.post('/api/athletes/:athleteId/cmj/fatigue', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const b = bodyOf(req);
    const date = dateField(b, 'test_date', true)!;
    let times: number[] = [...DEFAULT_FATIGUE_TIMES];
    if ('times' in b) {
      const t = b.times;
      if (!Array.isArray(t) || t.length === 0 || t.length > 30 || !t.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0))
        throw new HttpError(400, 'Tiempos no válidos: entre 1 y 30 números ≥ 0 (s)');
      times = t as number[];
    }
    const id = db.transaction(() => {
      const { p } = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM cmj_fatigue_tests WHERE athlete_id = ?').get(a.id) as { p: number };
      const tid = Number(
        db.prepare('INSERT INTO cmj_fatigue_tests (athlete_id, test_date, position, created_at) VALUES (?, ?, ?, ?)').run(a.id, date, p, new Date().toISOString())
          .lastInsertRowid,
      );
      const ins = db.prepare('INSERT INTO cmj_fatigue_points (test_id, time_s, height_cm, position) VALUES (?, ?, NULL, ?)');
      times.forEach((t, i) => ins.run(tid, t, i + 1));
      return tid;
    })();
    res.status(201).json(cmjFatigueOf(a.id).find((t) => t.id === id));
  });

  app.patch('/api/athletes/:athleteId/cmj/fatigue/:testId', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const t = requireFatigueTest(a.id, intParam(req.params.testId, 'testId'));
    const date = dateField(bodyOf(req), 'test_date', false);
    if (date !== undefined) db.prepare('UPDATE cmj_fatigue_tests SET test_date = ? WHERE id = ?').run(date, t.id);
    res.json(cmjFatigueOf(a.id).find((x) => x.id === t.id));
  });

  app.delete('/api/athletes/:athleteId/cmj/fatigue/:testId', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const t = requireFatigueTest(a.id, intParam(req.params.testId, 'testId'));
    db.prepare('DELETE FROM cmj_fatigue_tests WHERE id = ?').run(t.id); // cascada: puntos
    res.status(204).end();
  });

  /** Añade un instante temporal a una prueba (protocolo configurable). */
  app.post('/api/athletes/:athleteId/cmj/fatigue/:testId/points', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const t = requireFatigueTest(a.id, intParam(req.params.testId, 'testId'));
    const time = timeField(bodyOf(req)) ?? null;
    const { p } = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM cmj_fatigue_points WHERE test_id = ?').get(t.id) as { p: number };
    const id = Number(db.prepare('INSERT INTO cmj_fatigue_points (test_id, time_s, height_cm, position) VALUES (?, ?, NULL, ?)').run(t.id, time, p).lastInsertRowid);
    res.status(201).json(db.prepare('SELECT id, time_s, height_cm, position FROM cmj_fatigue_points WHERE id = ?').get(id));
  });

  function requireFatiguePoint(athleteId: number, pointId: number) {
    const p = db
      .prepare(
        `SELECT p.id, p.time_s, p.height_cm, p.position FROM cmj_fatigue_points p JOIN cmj_fatigue_tests t ON t.id = p.test_id
          WHERE p.id = ? AND t.athlete_id = ?`,
      )
      .get(pointId, athleteId) as { id: number; time_s: number | null; height_cm: number | null; position: number } | undefined;
    if (!p) throw new HttpError(404, 'Instante de la prueba de fatiga no encontrado para este deportista');
    return p;
  }

  app.patch('/api/athletes/:athleteId/cmj/fatigue-points/:pointId', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const p = requireFatiguePoint(a.id, intParam(req.params.pointId, 'pointId'));
    const b = bodyOf(req);
    const time = timeField(b);
    const height = optNumber(b, 'height_cm');
    db.prepare('UPDATE cmj_fatigue_points SET time_s = ?, height_cm = ? WHERE id = ?').run(
      time === undefined ? p.time_s : time,
      height === undefined ? p.height_cm : height,
      p.id,
    );
    res.json(requireFatiguePoint(a.id, p.id));
  });

  app.delete('/api/athletes/:athleteId/cmj/fatigue-points/:pointId', (req, res) => {
    const a = requireCmjAthlete(intParam(req.params.athleteId, 'athleteId'));
    const p = requireFatiguePoint(a.id, intParam(req.params.pointId, 'pointId'));
    db.prepare('DELETE FROM cmj_fatigue_points WHERE id = ?').run(p.id);
    res.status(204).end();
  });

  /* ---------- Importación T-Force (único punto de entrada, desde la ficha del deportista) ---------- */
  app.post(
    '/api/athletes/:athleteId/tforce/preview',
    express.raw({ type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'], limit: MAX_ZIP_BYTES }),
    (req, res) => {
      const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, 'Selecciona un archivo .zip');
      res.json(previewImport(db, a.id, new Uint8Array(req.body)));
    },
  );

  app.post('/api/athletes/:athleteId/tforce/preview/:token', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    res.json(refreshPreview(db, a.id, String(req.params.token), bodyOf(req) as Decisions));
  });

  app.post('/api/athletes/:athleteId/tforce/confirm/:token', (req, res) => {
    const a = requireAthlete(intParam(req.params.athleteId, 'athleteId'));
    res.json(confirmImport(db, a.id, String(req.params.token), bodyOf(req) as Decisions));
  });

  /* ---------- Análisis científico (v2.1) ----------
   * Devuelve los datos REALES de un único ejercicio (nunca se mezclan ejercicios): deportistas con su contexto
   * (persona, ciclo, temporada y 1RM del Pre-test), series y repeticiones importadas de T-Force, y sesiones del
   * seguimiento (importadas y manuales). Solo se envía la velocidad del ejercicio (VMP o VMAX). Los cálculos
   * estadísticos se hacen en el cliente con shared/stats.ts, sobre estos datos y sin modificarlos.
   */
  app.get('/api/analysis/data', (req, res) => {
    const ex = exerciseParam(req.query.exercise as string | undefined);
    if (!isVbtExerciseKey(ex)) {
      // CMJ: deportistas con su contexto, registros habituales (saltos) y pruebas de fatiga. Sin datos VBT.
      const athletes = db
        .prepare(
          `SELECT a.id AS athlete_id, a.person_id, p.name AS person_name, c.id AS cycle_id, c.name AS cycle_name,
                  s.id AS season_id, s.name AS season_name, NULL AS one_rm_pre_kg, NULL AS one_rm_source
             FROM athletes a JOIN persons p ON p.id = a.person_id JOIN cycles c ON c.id = a.cycle_id JOIN seasons s ON s.id = c.season_id
            WHERE a.exercise = ? ORDER BY s.year, c.number, p.name`,
        )
        .all(ex);
      const ids = (athletes as Array<{ athlete_id: number }>).map((a) => a.athlete_id);
      return res.json({
        exercise: ex,
        velocity_type: null,
        athletes,
        series: [],
        reps: [],
        sessions: [],
        cmj_sessions: ids.flatMap((id) => cmjSessionsOf(id).map((s) => ({ session_id: s.id, athlete_id: id, session_date: s.session_date, position: s.position, heights: s.heights }))),
        cmj_fatigue: ids.flatMap((id) =>
          cmjFatigueOf(id).map((t) => ({
            test_id: t.id,
            athlete_id: id,
            test_date: t.test_date,
            position: t.position,
            points: t.points.map((p) => ({ time_s: p.time_s, height_cm: p.height_cm })),
          })),
        ),
      });
    }
    const vt = EXERCISES[ex].velocityVariable;
    const athletes = db
      .prepare(
        `SELECT a.id AS athlete_id, a.person_id, p.name AS person_name, c.id AS cycle_id, c.name AS cycle_name,
                s.id AS season_id, s.name AS season_name
           FROM athletes a JOIN persons p ON p.id = a.person_id JOIN cycles c ON c.id = a.cycle_id JOIN seasons s ON s.id = c.season_id
          WHERE a.exercise = ? ORDER BY s.year, c.number, p.name`,
      )
      .all(ex) as Array<Record<string, unknown> & { athlete_id: number }>;
    const withRm = athletes.map((a) => {
      const prm = db.prepare("SELECT v1rm_ms, one_rm_kg FROM test_params WHERE athlete_id = ? AND test = 'pre'").get(a.athlete_id) as
        | { v1rm_ms: number | null; one_rm_kg: number | null }
        | undefined;
      let oneRm: number | null = null;
      let src: string | null = null;
      if (EXERCISES[ex].model === 'row-fixed') {
        oneRm = prm?.one_rm_kg ?? null;
        src = oneRm != null ? '1RM medido del Pre-test' : null;
      } else {
        const pts = db.prepare("SELECT load_kg, velocity_ms FROM test_points WHERE athlete_id = ? AND test = 'pre'").all(a.athlete_id) as Array<{
          load_kg: number | null;
          velocity_ms: number | null;
        }>;
        // Misma curva polinómica que la ficha del Pre-test (shared/curve.ts).
        const curve = loadVelocityCurve(pts.map((p) => ({ load: p.load_kg, velocity: p.velocity_ms })), prm?.v1rm_ms ?? null);
        oneRm = curve.oneRM;
        src = oneRm != null ? `1RM estimado con la curva polinómica del Pre-test y V1RM = ${prm?.v1rm_ms} m/s` : null;
      }
      return { ...a, one_rm_pre_kg: oneRm, one_rm_source: src };
    });
    const series = db
      .prepare(
        `SELECT t.id AS series_id, t.athlete_id, t.session_key, t.session_kind, t.series_datetime, t.series_order, t.load_kg, t.rep_count,
                t.role, t.file_name
           FROM tforce_series t JOIN athletes a ON a.id = t.athlete_id WHERE a.exercise = ? ORDER BY t.series_datetime, t.id`,
      )
      .all(ex);
    const reps = db
      .prepare(
        `SELECT r.id AS rep_id, r.series_id, r.rep_number, r.load_kg, ${vt === 'VMP' ? 'r.vmp_ms' : 'r.vmax_ms'} AS velocity_ms
           FROM tforce_reps r JOIN tforce_series t ON t.id = r.series_id JOIN athletes a ON a.id = t.athlete_id
          WHERE a.exercise = ? ORDER BY r.series_id, r.rep_number`,
      )
      .all(ex);
    const sessions = db
      .prepare(
        `SELECT s.id AS session_id, s.athlete_id, s.label_or_date, s.session_datetime, s.load_kg, s.v1_ms, s.v2_ms, s.source,
                (SELECT t.session_key FROM tforce_series t WHERE t.id = s.source_series_id) AS session_key
           FROM sessions s JOIN athletes a ON a.id = s.athlete_id WHERE a.exercise = ? ORDER BY s.athlete_id, s.position, s.id`,
      )
      .all(ex);
    res.json({ exercise: ex, velocity_type: vt, athletes: withRm, series, reps, sessions, cmj_sessions: [], cmj_fatigue: [] });
  });

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Ruta no encontrada')));

  /* ---------- Cliente compilado (producción) ---------- */
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dist = path.join(here, '..', 'dist');
  app.use(express.static(dist));
  app.get('/*splat', (_req, res, next) => {
    const index = path.join(dist, 'index.html');
    if (!fs.existsSync(index)) return next(new HttpError(404, 'Cliente no compilado (ejecuta npm run build)'));
    res.sendFile(index);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) });
    if (err instanceof ImportError) return res.status(err.status).json({ error: err.message });
    if (err instanceof ZipRejectedError) return res.status(400).json({ error: err.message });
    if ((err as { type?: string })?.type === 'entity.too.large')
      return res.status(413).json({ error: `El archivo supera el tamaño máximo (${MAX_ZIP_BYTES / 1024 / 1024} MB)` });
    if (err instanceof SyntaxError) return res.status(400).json({ error: 'JSON no válido' });
    console.error(err);
    res.status(500).json({ error: 'Error interno del servidor' });
  });

  return app;
}
