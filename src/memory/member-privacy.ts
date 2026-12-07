import type { DatabaseConnection } from './database.js';
import type { GuildSettingsStore } from './guild-settings.js';

export interface MemberPrivacyState {
  readonly guildId: string;
  readonly userId: string;
  readonly memoryOptOut: boolean;
  readonly optedOutAt: string | null;
  readonly updatedAt: string | null;
}

interface MemberPrivacyRow {
  guild_id: string;
  user_id: string;
  memory_opt_out: number;
  opted_out_at: string | null;
  updated_at: string;
}

/**
 * Tracks per-guild personal-memory opt-out status controlled interactively via /help.
 * Reads never insert rows; writes run inside transactions.
 */
export class MemberPrivacyStore {
  public constructor(
    private readonly db: DatabaseConnection,
    private readonly guildSettings: GuildSettingsStore,
  ) {}

  public get(guildId: string, userId: string): MemberPrivacyState {
    const row = this.db
      .prepare('SELECT guild_id, user_id, memory_opt_out, opted_out_at, updated_at FROM member_privacy WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId) as MemberPrivacyRow | undefined;

    if (!row) {
      return {
        guildId,
        userId,
        memoryOptOut: false,
        optedOutAt: null,
        updatedAt: null,
      };
    }

    return {
      guildId: row.guild_id,
      userId: row.user_id,
      memoryOptOut: row.memory_opt_out === 1,
      optedOutAt: row.opted_out_at,
      updatedAt: row.updated_at,
    };
  }

  public isOptedOut(guildId: string, userId: string): boolean {
    const row = this.db
      .prepare('SELECT memory_opt_out FROM member_privacy WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId) as { memory_opt_out: number } | undefined;
    return row?.memory_opt_out === 1;
  }

  public optOut(guildId: string, userId: string, guildName?: string): MemberPrivacyState {
    const now = new Date().toISOString();

    const apply = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, guildName);
      this.db
        .prepare(
          `INSERT INTO member_privacy (guild_id, user_id, memory_opt_out, opted_out_at, updated_at)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT (guild_id, user_id) DO UPDATE SET
             memory_opt_out = 1,
             opted_out_at = excluded.opted_out_at,
             updated_at = excluded.updated_at`,
        )
        .run(guildId, userId, now, now);
    });

    apply();
    return this.get(guildId, userId);
  }

  public optIn(guildId: string, userId: string, guildName?: string): MemberPrivacyState {
    const now = new Date().toISOString();

    const apply = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, guildName);
      this.db
        .prepare(
          `INSERT INTO member_privacy (guild_id, user_id, memory_opt_out, opted_out_at, updated_at)
           VALUES (?, ?, 0, NULL, ?)
           ON CONFLICT (guild_id, user_id) DO UPDATE SET
             memory_opt_out = 0,
             opted_out_at = NULL,
             updated_at = excluded.updated_at`,
        )
        .run(guildId, userId, now);
    });

    apply();
    return this.get(guildId, userId);
  }
}
