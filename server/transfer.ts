/**
 * Transferencia automática Post-test (ciclo N) → Pre-test (ciclo siguiente) y procedencia de los tests.
 *
 * Reglas:
 *  - Solo dentro de la MISMA temporada, misma persona (person_id) y mismo ejercicio.
 *  - «Ciclo siguiente» = el ciclo de la temporada con el número inmediatamente superior en el que exista esa persona.
 *  - Solo si el Pre-test de destino está vacío. Si tiene datos propios (manuales o importados) no se toca.
 *  - Un Pre-test que procede de una transferencia y que el usuario no ha editado sigue ligado a su origen:
 *    si el Post-test de origen se completa o corrige, la copia se actualiza. En cuanto el usuario edita ese
 *    Pre-test, pasa a ser manual y ya nunca se modifica automáticamente.
 *  - Idempotente: si la copia ya es igual al origen no se escribe nada.
 * Las curvas, el 1RM estimado y las tablas se recalculan a partir de los puntos y parámetros copiados,
 * por lo que coinciden exactamente con los del Post-test de origen.
 */
import type { DB } from './db.ts';
import type { TestKey } from '../shared/exercises.ts';

interface AthleteCtx {
  id: number;
  person_id: number;
  exercise: string;
  cycle_id: number;
  season_id: number;
  number: number;
}

interface ParamsRow {
  v1rm_ms: number | null;
  one_rm_kg: number | null;
  source: string;
  source_detail: string | null;
}

function ctx(db: DB, athleteId: number): AthleteCtx | undefined {
  return db
    .prepare(
      `SELECT a.id, a.person_id, a.exercise, a.cycle_id, c.season_id, c.number
         FROM athletes a JOIN cycles c ON c.id = a.cycle_id WHERE a.id = ?`,
    )
    .get(athleteId) as AthleteCtx | undefined;
}

function params(db: DB, athleteId: number, test: TestKey): ParamsRow {
  return (
    (db.prepare('SELECT v1rm_ms, one_rm_kg, source, source_detail FROM test_params WHERE athlete_id = ? AND test = ?').get(athleteId, test) as
      | ParamsRow
      | undefined) ?? { v1rm_ms: null, one_rm_kg: null, source: 'manual', source_detail: null }
  );
}

function points(db: DB, athleteId: number, test: TestKey) {
  return db
    .prepare('SELECT load_kg, velocity_ms FROM test_points WHERE athlete_id = ? AND test = ? ORDER BY position, id')
    .all(athleteId, test) as Array<{ load_kg: number | null; velocity_ms: number | null }>;
}

/** Un test está vacío si no tiene ningún par con datos ni 1RM medido (la V1RM por defecto no cuenta como dato). */
export function isTestEmpty(db: DB, athleteId: number, test: TestKey): boolean {
  const hasPoint = points(db, athleteId, test).some((p) => p.load_kg != null || p.velocity_ms != null);
  return !hasPoint && params(db, athleteId, test).one_rm_kg == null;
}

/** Marca un test como editado a mano (conserva en el detalle de dónde venía). */
export function markManualEdit(db: DB, athleteId: number, test: TestKey) {
  const p = params(db, athleteId, test);
  if (p.source === 'manual') return;
  const detail = JSON.stringify({ previous_source: p.source, previous_detail: p.source_detail ? JSON.parse(p.source_detail) : null, edited_at: new Date().toISOString() });
  db.prepare("UPDATE test_params SET source = 'manual', source_detail = ? WHERE athlete_id = ? AND test = ?").run(detail, athleteId, test);
}

function previousInSeason(db: DB, a: AthleteCtx) {
  return db
    .prepare(
      `SELECT a.id FROM athletes a JOIN cycles c ON c.id = a.cycle_id
        WHERE a.person_id = ? AND a.exercise = ? AND c.season_id = ? AND c.number < ?
        ORDER BY c.number DESC LIMIT 1`,
    )
    .get(a.person_id, a.exercise, a.season_id, a.number) as { id: number } | undefined;
}

function nextInSeason(db: DB, a: AthleteCtx) {
  return db
    .prepare(
      `SELECT a.id FROM athletes a JOIN cycles c ON c.id = a.cycle_id
        WHERE a.person_id = ? AND a.exercise = ? AND c.season_id = ? AND c.number > ?
        ORDER BY c.number ASC LIMIT 1`,
    )
    .get(a.person_id, a.exercise, a.season_id, a.number) as { id: number } | undefined;
}

export type TransferResult = 'no-source' | 'kept-own-data' | 'source-empty' | 'unchanged' | 'transferred' | 'cleared';

/** Rellena (o actualiza, si sigue ligado) el Pre-test de `destAthleteId` con el Post-test del ciclo anterior. */
export function syncTransferInto(db: DB, destAthleteId: number): TransferResult {
  const dest = ctx(db, destAthleteId);
  if (!dest) return 'no-source';
  const prev = previousInSeason(db, dest);
  if (!prev) return 'no-source';
  const src = ctx(db, prev.id)!;

  const destParams = params(db, dest.id, 'pre');
  const linked = destParams.source === 'transfer';
  if (!linked && !isTestEmpty(db, dest.id, 'pre')) return 'kept-own-data';

  const srcParams = params(db, src.id, 'post');
  const srcPoints = points(db, src.id, 'post');
  if (isTestEmpty(db, src.id, 'post')) {
    if (!linked) return 'source-empty';
    // El origen se ha vaciado: la copia ligada también (y deja de estar ligada).
    db.prepare('DELETE FROM test_points WHERE athlete_id = ? AND test = ?').run(dest.id, 'pre');
    db.prepare("UPDATE test_params SET one_rm_kg = NULL, source = 'manual', source_detail = NULL WHERE athlete_id = ? AND test = 'pre'").run(dest.id);
    return 'cleared';
  }

  const destPoints = points(db, dest.id, 'pre');
  const same =
    linked &&
    destParams.v1rm_ms === srcParams.v1rm_ms &&
    destParams.one_rm_kg === srcParams.one_rm_kg &&
    destPoints.length === srcPoints.length &&
    destPoints.every((p, i) => p.load_kg === srcPoints[i].load_kg && p.velocity_ms === srcPoints[i].velocity_ms);
  if (same) return 'unchanged';

  const srcCycle = db.prepare('SELECT number FROM cycles WHERE id = ?').get(src.cycle_id) as { number: number };
  const detail = JSON.stringify({
    from_athlete_id: src.id,
    from_cycle_id: src.cycle_id,
    from_cycle_number: srcCycle.number,
    season_id: src.season_id,
    from_test: 'post',
    transferred_at: new Date().toISOString(),
  });
  db.prepare('DELETE FROM test_points WHERE athlete_id = ? AND test = ?').run(dest.id, 'pre');
  const ins = db.prepare(
    "INSERT INTO test_points (athlete_id, test, load_kg, velocity_ms, position, source) VALUES (?, 'pre', ?, ?, ?, 'transfer')",
  );
  srcPoints.forEach((p, i) => ins.run(dest.id, p.load_kg, p.velocity_ms, i + 1));
  db.prepare(
    `INSERT INTO test_params (athlete_id, test, v1rm_ms, one_rm_kg, source, source_detail) VALUES (?, 'pre', ?, ?, 'transfer', ?)
     ON CONFLICT (athlete_id, test) DO UPDATE SET v1rm_ms = excluded.v1rm_ms, one_rm_kg = excluded.one_rm_kg,
       source = 'transfer', source_detail = excluded.source_detail`,
  ).run(dest.id, srcParams.v1rm_ms, srcParams.one_rm_kg, detail);
  return 'transferred';
}

/** Tras cambiar el Post-test de `srcAthleteId`, propaga al ciclo siguiente de la misma temporada (si procede). */
export function syncTransferFrom(db: DB, srcAthleteId: number): TransferResult {
  const src = ctx(db, srcAthleteId);
  if (!src) return 'no-source';
  const next = nextInSeason(db, src);
  if (!next) return 'no-source';
  return syncTransferInto(db, next.id);
}
