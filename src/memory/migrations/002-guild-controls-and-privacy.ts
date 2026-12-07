import type { Migration } from './index.js';

/**
 * Phase 2A schema additions:
 *  - command_audit : actor_authority and source attribution
 *  - guild_settings: server-wide roast_level (3=Savage, 4=Brutal, 5=Unhinged; default 5)
 *  - guild_channels: allowlist-only channel observation set
 *  - member_privacy: per-guild personal-memory opt-out state (controlled via /help)
 */
export const guildControlsAndPrivacyMigration: Migration = {
  version: 2,
  name: 'guild_controls_and_privacy',
  up: `
    ALTER TABLE command_audit
      ADD COLUMN actor_authority TEXT NOT NULL DEFAULT 'guild_admin';

    ALTER TABLE command_audit
      ADD COLUMN source TEXT NOT NULL DEFAULT 'guild_slash';

    ALTER TABLE guild_settings
      ADD COLUMN roast_level INTEGER NOT NULL DEFAULT 5 CHECK (roast_level IN (3, 4, 5));

    CREATE TABLE guild_channels (
      guild_id   TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      added_by   TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (guild_id, channel_id)
    );

    CREATE TABLE member_privacy (
      guild_id       TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
      user_id        TEXT NOT NULL,
      memory_opt_out INTEGER NOT NULL DEFAULT 0 CHECK (memory_opt_out IN (0, 1)),
      opted_out_at   TEXT,
      updated_at     TEXT NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
  `,
};
