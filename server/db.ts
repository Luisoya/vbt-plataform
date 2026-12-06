import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

/**
 * Esquema de partida (versión 1): el de la primera versión de la plataforma.
 * Las bases de datos creadas antes de las migraciones versionadas tienen user_version = 0;
 * este bloque es idempotente y las deja en la versión 1 sin tocar sus datos.
 */
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS cycles (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  created_at TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS athletes (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id INTEGER NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
  exercise TEXT    NOT NULL CHECK (exercise IN ('squat', 'bench', 'row')),
  name     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_athletes_cycle_ex ON athletes(cycle_id, exercise);

CREATE TABLE IF NOT EXISTS test_points (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  test        TEXT    NOT NULL CHECK (test IN ('pre', 'post')),
  load_kg     REAL,
  velocity_ms REAL,
  position    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_points_athlete ON test_points(athlete_id, test);

CREATE TABLE IF NOT EXISTS test_params (
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  test       TEXT    NOT NULL CHECK (test IN ('pre', 'post')),
  v1rm_ms    REAL,
  one_rm_kg  REAL,
  PRIMARY KEY (athlete_id, test)
);

CREATE TABLE IF NOT EXISTS sessions (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  athlete_id            INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  label_or_date         TEXT    NOT NULL DEFAULT '',
  load_kg               REAL,
  first_rep_velocity_ms REAL,
  slowest_rep_velocity_ms REAL,
  position             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_athlete ON sessions(athlete_id);
`;

function hasColumn(db: DB, table: string, col: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col);
}

interface Migration {
  version: number;
  name: string;
  up: (db: DB) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'esquema inicial',
    up: (db) => {
      db.exec(SCHEMA_V1);
      // Columnas añadidas antes de existir las migraciones versionadas.
      if (!hasColumn(db, 'test_params', 'one_rm_kg')) db.exec('ALTER TABLE test_params ADD COLUMN one_rm_kg REAL');
      if (!hasColumn(db, 'sessions', 'slowest_rep_velocity_ms')) db.exec('ALTER TABLE sessions ADD COLUMN slowest_rep_velocity_ms REAL');
    },
  },
  {
    version: 2,
    name: 'temporadas',
    up: (db) => {
      db.exec(`
        CREATE TABLE seasons (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          year       INTEGER NOT NULL UNIQUE,
          name       TEXT    NOT NULL,
          created_at TEXT    NOT NULL
        );
        ALTER TABLE cycles ADD COLUMN season_id INTEGER REFERENCES seasons(id) ON DELETE CASCADE;
        ALTER TABLE cycles ADD COLUMN number INTEGER;
      `);
      // Cada ciclo existente va a la temporada del año en que se creó (todos los actuales: 2026),
      // numerado desde 1 dentro de su temporada en su orden de creación. No se borra ni se recrea ninguno.
      const cycles = db.prepare('SELECT id, created_at FROM cycles ORDER BY id').all() as Array<{ id: number; created_at: string }>;
      const seasonOf = new Map<number, number>();
      const counter = new Map<number, number>();
      const insSeason = db.prepare('INSERT INTO seasons (year, name, created_at) VALUES (?, ?, ?)');
      const upd = db.prepare('UPDATE cycles SET season_id = ?, number = ?, name = ? WHERE id = ?');
      for (const c of cycles) {
        const year = Number(String(c.created_at).slice(0, 4));
        if (!Number.isInteger(year) || year < 2000) throw new Error(`Ciclo ${c.id}: fecha de creación no válida (${c.created_at})`);
        if (!seasonOf.has(year)) seasonOf.set(year, Number(insSeason.run(year, `Temporada ${year}`, c.created_at).lastInsertRowid));
        const sid = seasonOf.get(year)!;
        const n = (counter.get(sid) ?? 0) + 1;
        counter.set(sid, n);
        upd.run(sid, n, `Ciclo de entrenamiento ${n}`, c.id);
      }
      db.exec('CREATE UNIQUE INDEX idx_cycles_season_number ON cycles(season_id, number)');
    },
  },
  {
    version: 3,
    name: 'identidad del deportista',
    up: (db) => {
      db.exec(`
        CREATE TABLE persons (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          name       TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        ALTER TABLE athletes ADD COLUMN person_id INTEGER REFERENCES persons(id);
      `);
      // Una persona por registro existente: no se fusiona a nadie automáticamente.
      const rows = db.prepare('SELECT id, name FROM athletes ORDER BY id').all() as Array<{ id: number; name: string }>;
      const ins = db.prepare('INSERT INTO persons (name, created_at) VALUES (?, ?)');
      const upd = db.prepare('UPDATE athletes SET person_id = ? WHERE id = ?');
      for (const r of rows) upd.run(Number(ins.run(r.name, new Date().toISOString()).lastInsertRowid), r.id);
      db.exec('CREATE UNIQUE INDEX idx_athletes_person ON athletes(cycle_id, exercise, person_id)');
    },
  },
  {
    version: 4,
    name: 'importador T-Force, seguimiento, estado y procedencia',
    up: (db) => {
      db.exec(`
        CREATE TABLE tforce_series (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          athlete_id       INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
          person_id        INTEGER NOT NULL REFERENCES persons(id),
          exercise         TEXT    NOT NULL CHECK (exercise IN ('squat', 'bench', 'row')),
          file_name        TEXT    NOT NULL,
          file_sha256      TEXT    NOT NULL UNIQUE,
          session_key      TEXT    NOT NULL,
          session_kind     TEXT    NOT NULL CHECK (session_kind IN ('pre', 'post', 'training')),
          series_datetime  TEXT    NOT NULL,
          load_kg          REAL    NOT NULL,
          rep_count        INTEGER NOT NULL,
          velocity_type    TEXT    NOT NULL CHECK (velocity_type IN ('VMP', 'VMAX')),
          best_velocity_ms REAL    NOT NULL,
          first_velocity_ms REAL   NOT NULL,
          last_velocity_ms REAL    NOT NULL,
          role             TEXT    NOT NULL,
          imported_at      TEXT    NOT NULL,
          UNIQUE (person_id, exercise, series_datetime, load_kg)
        );
        CREATE INDEX idx_tforce_series_athlete ON tforce_series(athlete_id);

        CREATE TABLE status_entries (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          athlete_id       INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
          session_datetime TEXT    NOT NULL,
          load_kg          REAL    NOT NULL,
          best_velocity_ms REAL    NOT NULL,
          velocity_type    TEXT    NOT NULL CHECK (velocity_type IN ('VMP', 'VMAX')),
          source_series_id INTEGER REFERENCES tforce_series(id) ON DELETE SET NULL,
          UNIQUE (athlete_id, session_datetime, load_kg)
        );

        CREATE TABLE exercise_aliases (
          tforce_name TEXT PRIMARY KEY,
          exercise    TEXT NOT NULL CHECK (exercise IN ('squat', 'bench', 'row'))
        );
        CREATE TABLE person_aliases (
          tforce_name TEXT PRIMARY KEY,
          person_id   INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE
        );

        ALTER TABLE sessions RENAME COLUMN first_rep_velocity_ms TO v1_ms;
        ALTER TABLE sessions RENAME COLUMN slowest_rep_velocity_ms TO v2_ms;
        ALTER TABLE sessions ADD COLUMN session_datetime TEXT;
        ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
        ALTER TABLE sessions ADD COLUMN source_series_id INTEGER REFERENCES tforce_series(id) ON DELETE SET NULL;
        CREATE UNIQUE INDEX idx_sessions_tforce ON sessions(athlete_id, session_datetime) WHERE source = 'tforce';

        ALTER TABLE test_points ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
        ALTER TABLE test_points ADD COLUMN source_series_id INTEGER REFERENCES tforce_series(id) ON DELETE SET NULL;
        ALTER TABLE test_params ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
        ALTER TABLE test_params ADD COLUMN source_detail TEXT;
      `);
      // Alias conocido de la muestra real de T-Force («Sentadilla Completa (multipower)»), normalizado como normKey()
      // de server/tforce.ts: sin tildes, en minúsculas y sin espacios.
      db.prepare('INSERT INTO exercise_aliases (tforce_name, exercise) VALUES (?, ?)').run('sentadillacompleta(multipower)', 'squat');
    },
  },
];

MIGRATIONS.push({
  version: 5,
  name: 'importaciones por deportista (no exclusivas de una persona)',
  up: (db) => {
    // Los duplicados se controlan por registro de deportista (ciclo + ejercicio + persona): reimportar en el mismo
    // deportista no duplica nada, pero los mismos archivos se pueden importar en otro deportista (p. ej., para probar)
    // o de nuevo tras borrar el deportista. Se reconstruye la tabla para cambiar sus restricciones únicas.
    db.exec(`
      CREATE TABLE tforce_series_new (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        athlete_id       INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
        person_id        INTEGER NOT NULL REFERENCES persons(id),
        exercise         TEXT    NOT NULL CHECK (exercise IN ('squat', 'bench', 'row')),
        file_name        TEXT    NOT NULL,
        file_sha256      TEXT    NOT NULL,
        session_key      TEXT    NOT NULL,
        session_kind     TEXT    NOT NULL CHECK (session_kind IN ('pre', 'post', 'training')),
        series_datetime  TEXT    NOT NULL,
        load_kg          REAL    NOT NULL,
        rep_count        INTEGER NOT NULL,
        velocity_type    TEXT    NOT NULL CHECK (velocity_type IN ('VMP', 'VMAX')),
        best_velocity_ms REAL    NOT NULL,
        first_velocity_ms REAL   NOT NULL,
        last_velocity_ms REAL    NOT NULL,
        role             TEXT    NOT NULL,
        imported_at      TEXT    NOT NULL,
        UNIQUE (athlete_id, file_sha256),
        UNIQUE (athlete_id, series_datetime, load_kg)
      );
      INSERT INTO tforce_series_new SELECT id, athlete_id, person_id, exercise, file_name, file_sha256, session_key, session_kind,
        series_datetime, load_kg, rep_count, velocity_type, best_velocity_ms, first_velocity_ms, last_velocity_ms, role, imported_at
        FROM tforce_series;
      DROP TABLE tforce_series;
      ALTER TABLE tforce_series_new RENAME TO tforce_series;
      CREATE INDEX idx_tforce_series_athlete ON tforce_series(athlete_id);

      -- Un mismo nombre de T-Force puede recordarse para varias personas.
      CREATE TABLE person_aliases_new (
        tforce_name TEXT    NOT NULL,
        person_id   INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
        PRIMARY KEY (tforce_name, person_id)
      );
      INSERT INTO person_aliases_new SELECT tforce_name, person_id FROM person_aliases;
      DROP TABLE person_aliases;
      ALTER TABLE person_aliases_new RENAME TO person_aliases;
    `);
  },
});

MIGRATIONS.push({
  version: 6,
  name: 'repeticiones individuales de las series T-Force (v2.1)',
  up: (db) => {
    // Sesión (session_key) → Serie (tforce_series, con su orden) → Repetición (tforce_reps) → Medición (VMP, VMAX, potencia).
    // Se guardan VMP y VMAX en bruto; la variable que se usa la decide SIEMPRE el ejercicio (shared/exercises.ts).
    // Las series importadas antes de esta versión no tienen repeticiones: no se inventan (se muestran «sin detalle»).
    db.exec(`
      CREATE TABLE tforce_reps (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        series_id   INTEGER NOT NULL REFERENCES tforce_series(id) ON DELETE CASCADE,
        rep_number  INTEGER NOT NULL CHECK (rep_number >= 1),
        load_kg     REAL    NOT NULL,
        vmp_ms      REAL,
        vmax_ms     REAL,
        mean_propulsive_power_w REAL,
        UNIQUE (series_id, rep_number)
      );
      CREATE INDEX idx_tforce_reps_series ON tforce_reps(series_id);
      ALTER TABLE tforce_series ADD COLUMN series_order INTEGER;
      ALTER TABLE tforce_series ADD COLUMN source_folder TEXT;
    `);
    // Orden de cada serie dentro de su sesión según la hora del archivo (lo único que T-Force deja en el nombre).
    db.exec(`
      UPDATE tforce_series SET series_order = (
        SELECT COUNT(*) FROM tforce_series t2
         WHERE t2.athlete_id = tforce_series.athlete_id AND t2.session_key = tforce_series.session_key
           AND (t2.series_datetime < tforce_series.series_datetime
                OR (t2.series_datetime = tforce_series.series_datetime AND t2.id <= tforce_series.id))
      );
    `);
  },
});

MIGRATIONS.push({
  version: 7,
  name: 'ejercicio CMJ: registro habitual y CMJ-fatiga',
  up: (db) => {
    // El CMJ es un ejercicio más (athletes.exercise = 'cmj'). SQLite no permite cambiar un CHECK: se reconstruye
    // `athletes` con el mismo patrón que la v5 (tabla nueva + copia de todas las filas con su id + renombrado).
    // Las tablas hijas siguen apuntando a «athletes» por nombre y conservan sus filas (las claves foráneas están
    // desactivadas durante la migración y se comprueban al terminar). `tforce_series` y `exercise_aliases` no se
    // tocan: el CMJ se registra a mano y nunca tiene series T-Force ni alias de importación.
    db.exec(`
      CREATE TABLE athletes_new (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_id  INTEGER NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
        exercise  TEXT    NOT NULL CHECK (exercise IN ('squat', 'bench', 'row', 'cmj')),
        name      TEXT    NOT NULL,
        person_id INTEGER REFERENCES persons(id)
      );
      INSERT INTO athletes_new (id, cycle_id, exercise, name, person_id) SELECT id, cycle_id, exercise, name, person_id FROM athletes;
      DROP TABLE athletes;
      ALTER TABLE athletes_new RENAME TO athletes;
      CREATE INDEX idx_athletes_cycle_ex ON athletes(cycle_id, exercise);
      CREATE UNIQUE INDEX idx_athletes_person ON athletes(cycle_id, exercise, person_id);

      -- Registro habitual: una sesión (fecha) con 3 o 5 saltos (altura en cm, por orden de ejecución).
      CREATE TABLE cmj_sessions (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        athlete_id   INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
        session_date TEXT    NOT NULL,
        position     INTEGER NOT NULL,
        created_at   TEXT    NOT NULL
      );
      CREATE INDEX idx_cmj_sessions_athlete ON cmj_sessions(athlete_id);
      CREATE TABLE cmj_jumps (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  INTEGER NOT NULL REFERENCES cmj_sessions(id) ON DELETE CASCADE,
        jump_number INTEGER NOT NULL CHECK (jump_number BETWEEN 1 AND 5),
        height_cm   REAL    NOT NULL,
        UNIQUE (session_id, jump_number)
      );

      -- CMJ-fatiga: una prueba (fecha) con un salto por instante temporal (tiempos configurables).
      CREATE TABLE cmj_fatigue_tests (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
        test_date  TEXT    NOT NULL,
        position   INTEGER NOT NULL,
        created_at TEXT    NOT NULL
      );
      CREATE INDEX idx_cmj_fatigue_athlete ON cmj_fatigue_tests(athlete_id);
      CREATE TABLE cmj_fatigue_points (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        test_id   INTEGER NOT NULL REFERENCES cmj_fatigue_tests(id) ON DELETE CASCADE,
        time_s    REAL,
        height_cm REAL,
        position  INTEGER NOT NULL
      );
      CREATE INDEX idx_cmj_fatigue_points_test ON cmj_fatigue_points(test_id);
    `);
  },
});

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export interface OpenDbOptions {
  /** Carpeta de copias de seguridad (por defecto, «backups» junto a la BD). */
  backupDir?: string;
}

/**
 * Abre (o crea) la base de datos y aplica las migraciones pendientes.
 * Antes de migrar una BD existente con datos se guarda una copia completa (VACUUM INTO).
 * Si no hay ninguna temporada, crea la del año actual con los ciclos 1 y 2.
 */
export function openDb(file: string, opts: OpenDbOptions = {}): DB {
  const isFile = file !== ':memory:';
  const existed = isFile && fs.existsSync(file);
  if (isFile) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('foreign_keys = ON');

  const current = db.pragma('user_version', { simple: true }) as number;
  const pending = MIGRATIONS.filter((m) => m.version > current);
  if (pending.length > 0) {
    const hasData = (db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'cycles'").get() as { c: number }).c > 0;
    if (existed && hasData) {
      const dir = opts.backupDir ?? path.join(path.dirname(file), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(dir, `${path.basename(file, path.extname(file))}-v${current}-${stamp}.db`);
      db.prepare('VACUUM INTO ?').run(target);
    }
    // Las claves foráneas se comprueban al final de cada migración (no a mitad de un ALTER).
    db.pragma('foreign_keys = OFF');
    try {
      for (const m of pending) {
        db.transaction(() => {
          m.up(db);
          const bad = db.pragma('foreign_key_check') as unknown[];
          if (bad.length > 0) throw new Error(`Migración ${m.version} (${m.name}): integridad referencial rota`);
          db.pragma(`user_version = ${m.version}`);
        })();
      }
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }

  const { c } = db.prepare('SELECT COUNT(*) AS c FROM seasons').get() as { c: number };
  if (c === 0) {
    const now = new Date().toISOString();
    const year = new Date().getFullYear();
    db.transaction(() => {
      const sid = Number(db.prepare('INSERT INTO seasons (year, name, created_at) VALUES (?, ?, ?)').run(year, `Temporada ${year}`, now).lastInsertRowid);
      const ins = db.prepare('INSERT INTO cycles (name, created_at, season_id, number) VALUES (?, ?, ?, ?)');
      ins.run('Ciclo de entrenamiento 1', now, sid, 1);
      ins.run('Ciclo de entrenamiento 2', now, sid, 2);
    })();
  }
  return db;
}
