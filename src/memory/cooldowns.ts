import type { DatabaseConnection } from './database.js';
import type { GuildSettingsStore } from './guild-settings.js';

/**
 * Permitted persistent cooldown prefixes.
 * Per-user cooldowns MUST stay strictly in volatile RAM and never touch SQLite.
 */
export const CHANNEL_COOLDOWN_KINDS = [
  'auto_channel',
  'auto_check',
  'safety_channel',
  'mention_channel',
  'cmd_channel',
] as const;

export type ChannelCooldownKind = (typeof CHANNEL_COOLDOWN_KINDS)[number];

const KIND_SET = new Set<string>(CHANNEL_COOLDOWN_KINDS);
const SAFE_TARGET_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function formatChannelCooldownKey(kind: ChannelCooldownKind, channelId: string): string {
  if (!KIND_SET.has(kind)) {
    throw new RangeError(`Unsupported cooldown kind: ${String(kind)}. User-scoped cooldowns are forbidden in SQLite.`);
  }
  if (!SAFE_TARGET_ID.test(channelId)) {
    throw new RangeError(`Invalid channel identifier for persistent cooldown: ${String(channelId)}`);
  }
  return `${kind}:${channelId}`;
}

export interface SetCooldownOptions {
  readonly nowMs?: number;
  readonly guildName?: string;
  /** When true, preserves an existing longer expiration timestamp rather than shortening it. */
  readonly preserveLonger?: boolean;
}

interface CooldownRow {
  expires_at: number;
}

/**
 * Durable channel-level and safety-hush cooldown store.
 * Reads never insert rows; writes ensure parent guild_settings inside transactions.
 */
export class CooldownStore {
  public constructor(
    private readonly db: DatabaseConnection,
    private readonly guildSettings: GuildSettingsStore,
  ) {}

  public getExpiresAt(guildId: string, kind: ChannelCooldownKind, channelId: string): number | null {
    const scopeKey = formatChannelCooldownKey(kind, channelId);
    const row = this.db
      .prepare('SELECT expires_at FROM cooldowns WHERE guild_id = ? AND scope_key = ?')
      .get(guildId, scopeKey) as CooldownRow | undefined;
    return row ? row.expires_at : null;
  }

  public isActive(guildId: string, kind: ChannelCooldownKind, channelId: string, nowMs = Date.now()): boolean {
    const expiresAt = this.getExpiresAt(guildId, kind, channelId);
    return expiresAt !== null && expiresAt > nowMs;
  }

  public remainingMs(guildId: string, kind: ChannelCooldownKind, channelId: string, nowMs = Date.now()): number {
    const expiresAt = this.getExpiresAt(guildId, kind, channelId);
    if (expiresAt === null) return 0;
    return Math.max(0, expiresAt - nowMs);
  }

  public set(
    guildId: string,
    kind: ChannelCooldownKind,
    channelId: string,
    durationMs: number,
    options: SetCooldownOptions = {},
  ): number {
    const scopeKey = formatChannelCooldownKey(kind, channelId);
    const nowMs = options.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid cooldown clock timestamp: ${String(nowMs)}`);
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new RangeError(`Cooldown durationMs must be a positive number; received ${String(durationMs)}`);
    }

    const nextExpiresAt = Math.trunc(nowMs + durationMs);
    const updatedAt = new Date(Math.trunc(nowMs)).toISOString();

    const apply = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, options.guildName);
      const conflictUpdate = options.preserveLonger
        ? 'expires_at = MAX(cooldowns.expires_at, excluded.expires_at), updated_at = excluded.updated_at'
        : 'expires_at = excluded.expires_at, updated_at = excluded.updated_at';

      this.db
        .prepare(
          `INSERT INTO cooldowns (guild_id, scope_key, expires_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (guild_id, scope_key) DO UPDATE SET ${conflictUpdate}`,
        )
        .run(guildId, scopeKey, nextExpiresAt, updatedAt);

      const saved = this.db
        .prepare('SELECT expires_at FROM cooldowns WHERE guild_id = ? AND scope_key = ?')
        .get(guildId, scopeKey) as CooldownRow;
      return saved.expires_at;
    });

    return apply();
  }

  public clear(guildId: string, kind: ChannelCooldownKind, channelId: string): boolean {
    const scopeKey = formatChannelCooldownKey(kind, channelId);
    const result = this.db
      .prepare('DELETE FROM cooldowns WHERE guild_id = ? AND scope_key = ?')
      .run(guildId, scopeKey);
    return result.changes > 0;
  }

  /** Removes every persistent channel/safety cooldown attached to a removed channel. */
  public clearChannel(guildId: string, channelId: string): number {
    if (!SAFE_TARGET_ID.test(channelId)) {
      throw new RangeError(`Invalid channel identifier for cooldown cleanup: ${String(channelId)}`);
    }
    const suffix = `%:${channelId}`;
    const result = this.db
      .prepare('DELETE FROM cooldowns WHERE guild_id = ? AND scope_key LIKE ?')
      .run(guildId, suffix);
    return result.changes;
  }

  /** Removes expired cooldown rows at or before `nowMs - graceMs`. */
  public purgeExpired(nowMs = Date.now(), graceMs = 0): number {
    if (!Number.isFinite(nowMs) || nowMs < 0 || !Number.isFinite(graceMs) || graceMs < 0) {
      throw new RangeError('purgeExpired arguments must be non-negative finite numbers');
    }
    const cutoff = Math.trunc(nowMs - graceMs);
    const result = this.db.prepare('DELETE FROM cooldowns WHERE expires_at <= ?').run(cutoff);
    return result.changes;
  }
}
