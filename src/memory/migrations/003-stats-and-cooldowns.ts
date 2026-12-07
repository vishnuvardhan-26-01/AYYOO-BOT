import type { Migration } from './index.js';

/**
 * Phase 2B Milestone M1 schema additions:
 *  - activity_statistics   : aggregated daily guild-level integer telemetry counters
 *  - cooldowns             : channel/safety cooldown timestamps (never user IDs)
 *  - autonomous_rate_events: crash-safe rolling 60-minute autonomous send limiter (20/hr cap)
 *
 * Privacy invariants enforced at schema level:
 *  - zero user_id columns
 *  - zero Discord message content columns
 *  - cooldowns.scope_key restricted strictly to approved channel/safety prefixes
 */
export const statsAndCooldownsMigration: Migration = {
  version: 3,
  name: 'stats_and_cooldowns',
  up: `
    CREATE TABLE activity_statistics (
      guild_id    TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
      metric_date TEXT NOT NULL,
      metric_key  TEXT NOT NULL,
      count       INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (guild_id, metric_date, metric_key)
    );

    CREATE INDEX idx_activity_statistics_date ON activity_statistics (metric_date);

    CREATE TABLE cooldowns (
      guild_id   TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
      scope_key  TEXT NOT NULL CHECK (
        scope_key GLOB 'auto_channel:?*' OR
        scope_key GLOB 'auto_check:?*' OR
        scope_key GLOB 'safety_channel:?*' OR
        scope_key GLOB 'mention_channel:?*' OR
        scope_key GLOB 'cmd_channel:?*'
      ),
      expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (guild_id, scope_key)
    );

    CREATE INDEX idx_cooldowns_expires ON cooldowns (expires_at);

    CREATE TABLE autonomous_rate_events (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id        TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
      channel_id      TEXT NOT NULL,
      reserved_at_ms  INTEGER NOT NULL CHECK (reserved_at_ms >= 0),
      delivered_at_ms INTEGER CHECK (delivered_at_ms IS NULL OR delivered_at_ms >= 0),
      event_at_ms     INTEGER NOT NULL CHECK (event_at_ms >= 0),
      status          TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'ambiguous')),
      error_code      TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );

    CREATE INDEX idx_auto_rate_guild_time ON autonomous_rate_events (guild_id, event_at_ms);
    CREATE INDEX idx_auto_rate_status_time ON autonomous_rate_events (status, event_at_ms);
  `,
};
