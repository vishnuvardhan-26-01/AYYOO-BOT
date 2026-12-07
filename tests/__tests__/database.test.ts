import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  closeDatabase,
  currentSchemaVersion,
  listTables,
  openDatabase,
  runMigrations,
} from '../../src/memory/database.js';
import { initialMigration } from '../../src/memory/migrations/001-initial.js';
import { guildControlsAndPrivacyMigration } from '../../src/memory/migrations/002-guild-controls-and-privacy.js';
import { statsAndCooldownsMigration } from '../../src/memory/migrations/003-stats-and-cooldowns.js';
import type { Migration } from '../../src/memory/migrations/index.js';

interface CountRow {
  count: number;
}

describe('openDatabase', () => {
  it('creates a SQLite database in memory', () => {
    const db = openDatabase({ path: ':memory:' });

    expect(listTables(db)).toContain('schema_migrations');

    closeDatabase(db);
  });

  it('creates the directory for a file-based database when none exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-db-'));
    const file = join(dir, 'nested', 'deep', 'ayyoo.db');

    const db = openDatabase({ path: file });
    expect(listTables(db)).toContain('schema_migrations');
    closeDatabase(db);

    rmSync(dir, { recursive: true, force: true });
  });

  it('enables WAL mode and foreign keys on a file database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-wal-'));
    const file = join(dir, 'wal-test.db');

    const db = openDatabase({ path: file });

    const journalMode = db.pragma('journal_mode', { simple: true });
    const foreignKeys = db.pragma('foreign_keys', { simple: true });

    expect(journalMode).toBe('wal');
    expect(foreignKeys).toBe(1);

    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('migrations', () => {
  it('runs migrations 001 through 004 in order and reaches schema version 4', () => {
    const db = openDatabase({ path: ':memory:' });

    expect(currentSchemaVersion(db)).toBe(4);
    expect(listTables(db)).toContain('guild_settings');
    expect(listTables(db)).toContain('bot_state');
    expect(listTables(db)).toContain('command_audit');
    expect(listTables(db)).toContain('guild_channels');
    expect(listTables(db)).toContain('member_privacy');
    expect(listTables(db)).toContain('activity_statistics');
    expect(listTables(db)).toContain('cooldowns');
    expect(listTables(db)).toContain('autonomous_rate_events');
    expect(listTables(db)).toContain('guild_command_cooldowns');

    closeDatabase(db);
  });

  it('is idempotent: re-running migrations adds no duplicate rows', () => {
    const db = openDatabase({ path: ':memory:' });

    expect(currentSchemaVersion(db)).toBe(4);

    runMigrations(db);
    runMigrations(db);
    runMigrations(db);

    const row = db
      .prepare('SELECT COUNT(*) AS count FROM schema_migrations')
      .get() as CountRow;

    expect(currentSchemaVersion(db)).toBe(4);
    expect(row.count).toBe(4);

    closeDatabase(db);
  });

  it('upgrades a seeded v1 database cleanly to current schema while preserving existing rows and defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-upgrade-'));
    const file = join(dir, 'v1.db');
    const v1Db = new Database(file);
    v1Db.pragma('foreign_keys = ON');

    runMigrations(v1Db, [initialMigration]);
    expect(currentSchemaVersion(v1Db)).toBe(1);

    const now = new Date().toISOString();
    v1Db
      .prepare(
        'INSERT INTO guild_settings (guild_id, guild_name, observation_enabled, quiet_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('11111111111111111111', 'Legacy Guild', 1, 0, now, now);
    v1Db
      .prepare('INSERT INTO command_audit (guild_id, actor_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('11111111111111111111', 'admin1', 'observation.enable', null, now);
    v1Db.close();

    const upgraded = openDatabase({ path: file });
    expect(currentSchemaVersion(upgraded)).toBe(4);

    const guild = upgraded
      .prepare('SELECT guild_name, observation_enabled, roast_level, brutal_roast_enabled FROM guild_settings WHERE guild_id = ?')
      .get('11111111111111111111') as {
      guild_name: string;
      observation_enabled: number;
      roast_level: number;
      brutal_roast_enabled: number;
    };
    expect(guild.guild_name).toBe('Legacy Guild');
    expect(guild.observation_enabled).toBe(1);
    expect(guild.roast_level).toBe(5);
    expect(guild.brutal_roast_enabled).toBe(0);

    const audit = upgraded
      .prepare('SELECT actor_authority, source FROM command_audit WHERE actor_id = ?')
      .get('admin1') as { actor_authority: string; source: string };
    expect(audit.actor_authority).toBe('guild_admin');
    expect(audit.source).toBe('guild_slash');

    closeDatabase(upgraded);
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects duplicate or out-of-order migration versions', () => {
    const db = new Database(':memory:');
    expect(() => runMigrations(db, [guildControlsAndPrivacyMigration, initialMigration])).toThrow(/ascending/i);
    expect(() =>
      runMigrations(db, [
        initialMigration,
        { version: 1, name: 'duplicate', up: 'CREATE TABLE x (id INTEGER);' },
      ]),
    ).toThrow(/duplicate/i);
    db.close();
  });

  it('rolls back partial DDL atomically when a migration fails mid-execution', () => {
    const db = openDatabase({ path: ':memory:' });
    const badMigration: Migration = {
      version: 5,
      name: 'broken_migration',
      up: `
        CREATE TABLE temp_should_rollback (id INTEGER PRIMARY KEY);
        INSERT INTO nonexistent_table (id) VALUES (1);
      `,
    };

    expect(() =>
      runMigrations(db, [initialMigration, guildControlsAndPrivacyMigration, statsAndCooldownsMigration, badMigration]),
    ).toThrow();
    expect(currentSchemaVersion(db)).toBe(4);
    expect(listTables(db)).not.toContain('temp_should_rollback');

    closeDatabase(db);
  });

  it('enforces foreign keys and ON DELETE CASCADE on guild_channels and member_privacy', () => {
    const db = openDatabase({ path: ':memory:' });
    const now = new Date().toISOString();

    expect(() =>
      db
        .prepare('INSERT INTO guild_channels (guild_id, channel_id, added_by, created_at) VALUES (?, ?, ?, ?)')
        .run('missing-guild', 'ch1', 'u1', now),
    ).toThrow();

    expect(() =>
      db
        .prepare('INSERT INTO member_privacy (guild_id, user_id, memory_opt_out, updated_at) VALUES (?, ?, ?, ?)')
        .run('missing-guild', 'u1', 1, now),
    ).toThrow();

    db.prepare('INSERT INTO guild_settings (guild_id, created_at, updated_at) VALUES (?, ?, ?)').run(
      'g1',
      now,
      now,
    );
    db.prepare('INSERT INTO guild_channels (guild_id, channel_id, added_by, created_at) VALUES (?, ?, ?, ?)').run(
      'g1',
      'ch1',
      'u1',
      now,
    );
    db.prepare('INSERT INTO member_privacy (guild_id, user_id, memory_opt_out, updated_at) VALUES (?, ?, ?, ?)').run(
      'g1',
      'u1',
      1,
      now,
    );

    db.prepare('DELETE FROM guild_settings WHERE guild_id = ?').run('g1');

    const chCount = db.prepare('SELECT COUNT(*) AS count FROM guild_channels').get() as CountRow;
    const privCount = db.prepare('SELECT COUNT(*) AS count FROM member_privacy').get() as CountRow;
    expect(chCount.count).toBe(0);
    expect(privCount.count).toBe(0);

    closeDatabase(db);
  });

  it('enforces roast_level values 3, 4, 5 with default 5', () => {
    const db = openDatabase({ path: ':memory:' });
    const now = new Date().toISOString();

    db.prepare('INSERT INTO guild_settings (guild_id, created_at, updated_at) VALUES (?, ?, ?)').run(
      '11111111111111111111',
      now,
      now,
    );
    const row = db
      .prepare('SELECT roast_level FROM guild_settings WHERE guild_id = ?')
      .get('11111111111111111111') as { roast_level: number };
    expect(row.roast_level).toBe(5);

    expect(() =>
      db
        .prepare('INSERT INTO guild_settings (guild_id, roast_level, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('22222222222222222222', 2, now, now),
    ).toThrow();

    closeDatabase(db);
  });

  it('persists schema and data across a close and reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-persist-'));
    const file = join(dir, 'persistent.db');

    const first = openDatabase({ path: file });
    expect(currentSchemaVersion(first)).toBe(4);
    first
      .prepare(
        "INSERT INTO bot_state (key, value, updated_at) VALUES ('persisted', 'yes', datetime('now'))",
      )
      .run();
    closeDatabase(first);

    const reopened = openDatabase({ path: file });
    expect(currentSchemaVersion(reopened)).toBe(4);
    expect(listTables(reopened)).toContain('guild_settings');
    expect(listTables(reopened)).toContain('autonomous_rate_events');

    const kept = reopened
      .prepare("SELECT value FROM bot_state WHERE key = 'persisted'")
      .get() as { value: string };
    expect(kept.value).toBe('yes');

    closeDatabase(reopened);
    rmSync(dir, { recursive: true, force: true });
  });
});
