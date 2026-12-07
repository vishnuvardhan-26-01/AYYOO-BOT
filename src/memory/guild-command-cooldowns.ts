import type { DatabaseConnection } from './database.js';
import type { GuildSettingsStore } from './guild-settings.js';

export const GUILD_COMMAND_COOLDOWN_KEYS = ['roast', 'brutal_roast'] as const;
export type GuildCommandCooldownKey = (typeof GUILD_COMMAND_COOLDOWN_KEYS)[number];

const COOLDOWN_KEY_SET = new Set<string>(GUILD_COMMAND_COOLDOWN_KEYS);

export type AcquireGuildCommandCooldownResult =
  | {
      readonly acquired: true;
      readonly expiresAtMs: number;
    }
  | {
      readonly acquired: false;
      readonly expiresAtMs: number;
      readonly retryAfterMs: number;
    };

function assertValidCommandKey(key: GuildCommandCooldownKey): void {
  if (!COOLDOWN_KEY_SET.has(key)) {
    throw new RangeError(`Unsupported guild command cooldown key: ${String(key)}`);
  }
}

function assertValidGuildId(guildId: string): void {
  if (typeof guildId !== 'string' || guildId.trim().length === 0) {
    throw new RangeError('guildId must be a non-empty string');
  }
}

function assertValidTimestamp(ms: number, label: string): number {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`${label} must be a non-negative finite millisecond timestamp; received ${String(ms)}`);
  }
  return Math.trunc(ms);
}

function assertValidDuration(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new RangeError(`Cooldown durationMs must be a positive finite number; received ${String(durationMs)}`);
  }
  const truncated = Math.trunc(durationMs);
  if (truncated <= 0) {
    throw new RangeError(`Cooldown durationMs must truncate to >= 1 millisecond; received ${String(durationMs)}`);
  }
  return truncated;
}

/**
 * Persistent server-wide entertainment command cooldown store (/roast, /brutal-roast).
 * Uses SQLite BEGIN IMMEDIATE atomic check-and-acquire transitions so concurrent commands
 * across any channel in a server cannot bypass cooldown windows. Completely independent
 * of M1–M7 channel/user cooldowns and conversation flow.
 */
export class GuildCommandCooldownStore {
  public constructor(
    private readonly db: DatabaseConnection,
    private readonly guildSettings: GuildSettingsStore,
  ) {}

  public getExpiresAt(guildId: string, commandKey: GuildCommandCooldownKey): number | null {
    assertValidGuildId(guildId);
    assertValidCommandKey(commandKey);

    const row = this.db
      .prepare('SELECT expires_at FROM guild_command_cooldowns WHERE guild_id = ? AND command_key = ?')
      .get(guildId, commandKey) as { expires_at: number } | undefined;
    return row ? row.expires_at : null;
  }

  public remainingMs(guildId: string, commandKey: GuildCommandCooldownKey, nowMs = Date.now()): number {
    const now = assertValidTimestamp(nowMs, 'nowMs');
    const expiresAt = this.getExpiresAt(guildId, commandKey);
    if (expiresAt === null) return 0;
    return Math.max(0, expiresAt - now);
  }

  public isActive(guildId: string, commandKey: GuildCommandCooldownKey, nowMs = Date.now()): boolean {
    return this.remainingMs(guildId, commandKey, nowMs) > 0;
  }

  /**
   * Atomically checks whether `commandKey` is cool and, if not active, activates it for `durationMs`
   * inside one SQLite BEGIN IMMEDIATE transaction.
   */
  public tryAcquire(
    guildId: string,
    commandKey: GuildCommandCooldownKey,
    durationMs: number,
    options: { readonly nowMs?: number; readonly guildName?: string } = {},
  ): AcquireGuildCommandCooldownResult {
    assertValidGuildId(guildId);
    assertValidCommandKey(commandKey);
    const validDuration = assertValidDuration(durationMs);
    const now = assertValidTimestamp(options.nowMs ?? Date.now(), 'nowMs');
    const updatedAt = new Date(now).toISOString();

    const tx = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, options.guildName);

      const existing = this.db
        .prepare('SELECT expires_at FROM guild_command_cooldowns WHERE guild_id = ? AND command_key = ?')
        .get(guildId, commandKey) as { expires_at: number } | undefined;

      if (existing && existing.expires_at > now) {
        return {
          acquired: false as const,
          expiresAtMs: existing.expires_at,
          retryAfterMs: existing.expires_at - now,
        };
      }

      const nextExpiresAt = now + validDuration;
      this.db
        .prepare(
          `INSERT INTO guild_command_cooldowns (guild_id, command_key, expires_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (guild_id, command_key) DO UPDATE SET
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        )
        .run(guildId, commandKey, nextExpiresAt, updatedAt);

      return {
        acquired: true as const,
        expiresAtMs: nextExpiresAt,
      };
    });

    return tx.immediate();
  }

  public clear(guildId: string, commandKey: GuildCommandCooldownKey): boolean {
    assertValidGuildId(guildId);
    assertValidCommandKey(commandKey);
    const result = this.db
      .prepare('DELETE FROM guild_command_cooldowns WHERE guild_id = ? AND command_key = ?')
      .run(guildId, commandKey);
    return result.changes > 0;
  }

  public purgeExpired(nowMs = Date.now()): number {
    const now = assertValidTimestamp(nowMs, 'nowMs');
    const result = this.db.prepare('DELETE FROM guild_command_cooldowns WHERE expires_at <= ?').run(now);
    return result.changes;
  }
}
