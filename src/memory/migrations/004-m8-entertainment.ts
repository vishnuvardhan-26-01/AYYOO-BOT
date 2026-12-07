import type { Migration } from './index.js';

/**
 * Phase 2B Milestone M8 schema additions:
 *  - guild_settings.brutal_roast_enabled : guild-owner controlled toggle (disabled by default)
 *  - guild_command_cooldowns             : persistent server-wide command cooldowns (/roast, /brutal-roast)
 *
 * Privacy invariants preserved at schema level:
 *  - zero user_id columns
 *  - zero Discord message content or prompt columns
 *  - server-wide cooldowns stay isolated from M1–M7 channel cooldowns and ordinary conversation
 */
export const m8EntertainmentMigration: Migration = {
  version: 4,
  name: 'm8_entertainment',
  up: `
    ALTER TABLE guild_settings
      ADD COLUMN brutal_roast_enabled INTEGER NOT NULL DEFAULT 0 CHECK (brutal_roast_enabled IN (0, 1));

    CREATE TABLE guild_command_cooldowns (
      guild_id    TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
      command_key TEXT NOT NULL CHECK (command_key IN ('roast', 'brutal_roast')),
      expires_at  INTEGER NOT NULL CHECK (expires_at >= 0),
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (guild_id, command_key)
    );

    CREATE INDEX idx_guild_command_cooldowns_expires ON guild_command_cooldowns (expires_at);
  `,
};
