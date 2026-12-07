import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { migrations } from './migrations/index.js';
import type { Migration } from './migrations/index.js';

export type DatabaseConnection = InstanceType<typeof Database>;

export interface OpenDatabaseOptions {
  /** Path to the SQLite file, or ':memory:' for tests. */
  readonly path: string;
}

/**
 * Opens (creating if needed) the database, applies PRAGMAs and pending migrations.
 * Directory creation is automatic so a fresh clone can start with no manual setup.
 */
export function openDatabase(options: OpenDatabaseOptions): DatabaseConnection {
  const inMemory = options.path === ':memory:';
  const filePath = inMemory ? options.path : resolve(options.path);

  if (!inMemory) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  runMigrations(db);
  return db;
}

interface MigrationRow {
  version: number;
}

function validateMigrations(list: readonly Migration[]): void {
  const seen = new Set<number>();
  let previous = 0;

  for (const migration of list) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`Invalid migration version ${String(migration.version)} (${migration.name})`);
    }
    if (seen.has(migration.version)) {
      throw new Error(`Duplicate migration version ${migration.version} (${migration.name})`);
    }
    if (migration.version <= previous) {
      throw new Error(
        `Migrations must be strictly ascending: version ${migration.version} (${migration.name}) follows ${previous}`,
      );
    }
    seen.add(migration.version);
    previous = migration.version;
  }
}

/**
 * Validates migration ordering/uniqueness and applies every migration whose
 * version is not recorded yet. Running twice is a no-op.
 */
export function runMigrations(db: DatabaseConnection, migrationList: readonly Migration[] = migrations): void {
  validateMigrations(migrationList);

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db.prepare('SELECT version FROM schema_migrations').all() as MigrationRow[];
  const applied = new Set(appliedRows.map((row) => row.version));

  const record = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');

  for (const migration of migrationList) {
    if (applied.has(migration.version)) continue;

    const apply = db.transaction(() => {
      db.exec(migration.up);
      record.run(migration.version, migration.name, new Date().toISOString());
    });

    apply();
  }
}

export function currentSchemaVersion(db: DatabaseConnection): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number } | undefined;
  return row?.version ?? 0;
}

export function listTables(db: DatabaseConnection): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/** Flushes WAL frames cleanly (for single-file manual backups) before closing the database. */
export function closeDatabase(db: DatabaseConnection): void {
  if (db.open) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint failures on read-only/closing handles.
    }
    db.close();
  }
}
