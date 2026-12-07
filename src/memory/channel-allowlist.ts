import type { DatabaseConnection } from './database.js';
import type { GuildSettingsStore } from './guild-settings.js';

export interface AllowedChannel {
  readonly guildId: string;
  readonly channelId: string;
  readonly addedBy: string;
  readonly createdAt: string;
}

interface ChannelRow {
  guild_id: string;
  channel_id: string;
  added_by: string;
  created_at: string;
}

/**
 * Explicit allowlist-only channel observation rules.
 * When empty, passive observation is inactive in every channel.
 */
export class ChannelAllowlistStore {
  public constructor(
    private readonly db: DatabaseConnection,
    private readonly guildSettings: GuildSettingsStore,
  ) {}

  public list(guildId: string): AllowedChannel[] {
    const rows = this.db
      .prepare('SELECT guild_id, channel_id, added_by, created_at FROM guild_channels WHERE guild_id = ? ORDER BY created_at ASC, channel_id ASC')
      .all(guildId) as ChannelRow[];

    return rows.map((row) => ({
      guildId: row.guild_id,
      channelId: row.channel_id,
      addedBy: row.added_by,
      createdAt: row.created_at,
    }));
  }

  public count(guildId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM guild_channels WHERE guild_id = ?')
      .get(guildId) as { count: number };
    return row.count;
  }

  public isAllowed(guildId: string, channelId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS present FROM guild_channels WHERE guild_id = ? AND channel_id = ?')
      .get(guildId, channelId) as { present: number } | undefined;
    return row?.present === 1;
  }

  public add(
    guildId: string,
    channelId: string,
    addedBy: string,
    guildName?: string,
  ): { readonly added: boolean; readonly channels: readonly AllowedChannel[] } {
    const apply = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, guildName);
      const result = this.db
        .prepare(
          `INSERT INTO guild_channels (guild_id, channel_id, added_by, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (guild_id, channel_id) DO NOTHING`,
        )
        .run(guildId, channelId, addedBy, new Date().toISOString());

      return result.changes > 0;
    });

    const added = apply();
    return { added, channels: this.list(guildId) };
  }

  public remove(
    guildId: string,
    channelId: string,
  ): { readonly removed: boolean; readonly channels: readonly AllowedChannel[] } {
    const result = this.db
      .prepare('DELETE FROM guild_channels WHERE guild_id = ? AND channel_id = ?')
      .run(guildId, channelId);
    return { removed: result.changes > 0, channels: this.list(guildId) };
  }

  public clear(guildId: string): number {
    const result = this.db.prepare('DELETE FROM guild_channels WHERE guild_id = ?').run(guildId);
    return result.changes;
  }
}
