import type { Migration } from './index.js';

/**
 * Phase 1 tables only:
 *  - guild_settings : per-server observation/quiet controls
 *  - bot_state      : global kill switch and other durable flags
 *  - command_audit  : who changed which control, when
 *
 * Commentary, memory, statistics and voice tables arrive with the phases that use them.
 */
export const initialMigration: Migration = {
  version: 1,
  name: 'initial',
  up: `
    CREATE TABLE guild_settings (
      guild_id            TEXT PRIMARY KEY,
      guild_name          TEXT,
      observation_enabled INTEGER NOT NULL DEFAULT 0 CHECK (observation_enabled IN (0, 1)),
      quiet_mode          INTEGER NOT NULL DEFAULT 0 CHECK (quiet_mode IN (0, 1)),
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );

    CREATE TABLE bot_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE command_audit (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id   TEXT,
      actor_id   TEXT NOT NULL,
      action     TEXT NOT NULL,
      detail     TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX idx_command_audit_created_at ON command_audit (created_at DESC);
    CREATE INDEX idx_command_audit_guild ON command_audit (guild_id, created_at DESC);
  `,
};
