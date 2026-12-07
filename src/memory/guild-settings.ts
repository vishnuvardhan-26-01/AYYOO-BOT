import { GUILD_SETTING_DEFAULTS, isRoastLevel } from '../config/defaults.js';
import type { RoastLevel } from '../config/defaults.js';
import type { DatabaseConnection } from './database.js';

export interface GuildSettings {
  readonly guildId: string;
  readonly guildName: string | null;
  readonly observationEnabled: boolean;
  readonly quietMode: boolean;
  readonly roastLevel: RoastLevel;
  readonly brutalRoastEnabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GuildSettingsSnapshot {
  readonly guildId: string;
  readonly guildName: string | null;
  readonly observationEnabled: boolean;
  readonly quietMode: boolean;
  readonly roastLevel: RoastLevel;
  readonly brutalRoastEnabled: boolean;
  readonly persisted: boolean;
}

interface GuildSettingsRow {
  guild_id: string;
  guild_name: string | null;
  observation_enabled: number;
  quiet_mode: number;
  roast_level: number;
  brutal_roast_enabled: number;
  created_at: string;
  updated_at: string;
}

function normalizeRoastLevel(raw: number): RoastLevel {
  return isRoastLevel(raw) ? raw : GUILD_SETTING_DEFAULTS.roastLevel;
}

function toSettings(row: GuildSettingsRow): GuildSettings {
  return {
    guildId: row.guild_id,
    guildName: row.guild_name,
    observationEnabled: row.observation_enabled === 1,
    quietMode: row.quiet_mode === 1,
    roastLevel: normalizeRoastLevel(row.roast_level),
    brutalRoastEnabled: row.brutal_roast_enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Per-server controls. A guild row is created on first write/ensure with observation OFF and roast level 5. */
export class GuildSettingsStore {
  public constructor(private readonly db: DatabaseConnection) {}

  /** Read-only status lookup that never inserts or mutates rows for unconfigured guilds. */
  public peek(guildId: string): GuildSettingsSnapshot {
    const row = this.db
      .prepare('SELECT * FROM guild_settings WHERE guild_id = ?')
      .get(guildId) as GuildSettingsRow | undefined;

    if (!row) {
      return {
        guildId,
        guildName: null,
        observationEnabled: GUILD_SETTING_DEFAULTS.observationEnabled,
        quietMode: GUILD_SETTING_DEFAULTS.quietMode,
        roastLevel: GUILD_SETTING_DEFAULTS.roastLevel,
        brutalRoastEnabled: GUILD_SETTING_DEFAULTS.brutalRoastEnabled,
        persisted: false,
      };
    }

    return {
      guildId: row.guild_id,
      guildName: row.guild_name,
      observationEnabled: row.observation_enabled === 1,
      quietMode: row.quiet_mode === 1,
      roastLevel: normalizeRoastLevel(row.roast_level),
      brutalRoastEnabled: row.brutal_roast_enabled === 1,
      persisted: true,
    };
  }

  public get(guildId: string, guildName?: string): GuildSettings {
    this.ensure(guildId, guildName);

    const row = this.db
      .prepare('SELECT * FROM guild_settings WHERE guild_id = ?')
      .get(guildId) as GuildSettingsRow | undefined;

    if (!row) {
      throw new Error(`guild_settings row for ${guildId} disappeared immediately after insert`);
    }

    return toSettings(row);
  }

  public setObservation(guildId: string, enabled: boolean, guildName?: string): GuildSettings {
    this.ensure(guildId, guildName);
    this.db
      .prepare('UPDATE guild_settings SET observation_enabled = ?, updated_at = ? WHERE guild_id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), guildId);
    return this.get(guildId);
  }

  public setQuietMode(guildId: string, enabled: boolean, guildName?: string): GuildSettings {
    this.ensure(guildId, guildName);
    this.db
      .prepare('UPDATE guild_settings SET quiet_mode = ?, updated_at = ? WHERE guild_id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), guildId);
    return this.get(guildId);
  }

  public setRoastLevel(guildId: string, level: RoastLevel, guildName?: string): GuildSettings {
    if (!isRoastLevel(level)) {
      throw new RangeError(`Unsupported roast level: ${String(level)}. Allowed values are 3, 4, or 5.`);
    }
    this.ensure(guildId, guildName);
    this.db
      .prepare('UPDATE guild_settings SET roast_level = ?, updated_at = ? WHERE guild_id = ?')
      .run(level, new Date().toISOString(), guildId);
    return this.get(guildId);
  }

  public setBrutalRoastEnabled(guildId: string, enabled: boolean, guildName?: string): GuildSettings {
    this.ensure(guildId, guildName);
    this.db
      .prepare('UPDATE guild_settings SET brutal_roast_enabled = ?, updated_at = ? WHERE guild_id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), guildId);
    return this.get(guildId);
  }

  public count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM guild_settings').get() as { count: number };
    return row.count;
  }

  public ensure(guildId: string, guildName?: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO guild_settings
           (guild_id, guild_name, observation_enabled, quiet_mode, roast_level, brutal_roast_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (guild_id) DO NOTHING`,
      )
      .run(
        guildId,
        guildName ?? null,
        GUILD_SETTING_DEFAULTS.observationEnabled ? 1 : 0,
        GUILD_SETTING_DEFAULTS.quietMode ? 1 : 0,
        GUILD_SETTING_DEFAULTS.roastLevel,
        GUILD_SETTING_DEFAULTS.brutalRoastEnabled ? 1 : 0,
        now,
        now,
      );

    if (guildName) {
      // Only fill in a missing name; never overwrite a name we already recorded.
      this.db
        .prepare('UPDATE guild_settings SET guild_name = ? WHERE guild_id = ? AND guild_name IS NULL')
        .run(guildName, guildId);
    }
  }
}
