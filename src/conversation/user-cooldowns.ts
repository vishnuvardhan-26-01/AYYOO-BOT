import { CHANNEL_BUFFER_DEFAULTS } from './types.js';
import type { UserCooldownKind } from './types.js';

const USER_COOLDOWN_KINDS = new Set<string>(['mention_user', 'cmd_user']);

export interface InMemoryUserCooldownsOptions {
  readonly maxEntries?: number;
}

interface Entry {
  expiresAtMs: number;
  touchedAtMs: number;
}

function buildKey(guildId: string, kind: UserCooldownKind, userId: string): string {
  if (!USER_COOLDOWN_KINDS.has(kind)) {
    throw new RangeError(`Unsupported RAM user cooldown kind: ${String(kind)}`);
  }
  if (!guildId || !userId) {
    throw new RangeError('guildId and userId must be non-empty for in-memory user cooldowns');
  }
  return `${guildId}:${kind}:${userId}`;
}

/**
 * Volatile RAM-only per-user cooldown store.
 * Never persists identifiers or timestamps to SQLite; evicts immediately on /help opt-out.
 */
export class InMemoryUserCooldowns {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;

  public constructor(options: InMemoryUserCooldownsOptions = {}) {
    this.maxEntries = options.maxEntries ?? CHANNEL_BUFFER_DEFAULTS.maxUserCooldownEntries;
    if (!Number.isInteger(this.maxEntries) || this.maxEntries <= 0) {
      throw new RangeError('maxEntries must be a positive integer');
    }
  }

  public size(): number {
    return this.entries.size;
  }

  public isActive(guildId: string, kind: UserCooldownKind, userId: string, nowMs = Date.now()): boolean {
    return this.remainingMs(guildId, kind, userId, nowMs) > 0;
  }

  public remainingMs(guildId: string, kind: UserCooldownKind, userId: string, nowMs = Date.now()): number {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid timestamp nowMs: ${String(nowMs)}`);
    }
    const key = buildKey(guildId, kind, userId);
    const entry = this.entries.get(key);
    if (!entry) return 0;

    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return 0;
    }

    entry.touchedAtMs = nowMs;
    return entry.expiresAtMs - nowMs;
  }

  public set(
    guildId: string,
    kind: UserCooldownKind,
    userId: string,
    durationMs: number,
    nowMs = Date.now(),
  ): number {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid timestamp nowMs: ${String(nowMs)}`);
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new RangeError(`Cooldown durationMs must be > 0; received ${String(durationMs)}`);
    }

    const key = buildKey(guildId, kind, userId);
    const expiresAtMs = Math.trunc(nowMs + durationMs);

    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      this.purgeExpired(nowMs);
      while (this.entries.size >= this.maxEntries) {
        this.evictOldest();
      }
    }

    this.entries.set(key, { expiresAtMs, touchedAtMs: Math.trunc(nowMs) });
    return expiresAtMs;
  }

  /** Immediately scrubs every RAM cooldown belonging to `(guildId, userId)` (used on /help opt-out). */
  public clearUser(guildId: string, userId: string): number {
    let removed = 0;
    for (const kind of ['mention_user', 'cmd_user'] as const) {
      const key = buildKey(guildId, kind, userId);
      if (this.entries.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  public clearGuild(guildId: string): number {
    if (!guildId) return 0;
    const prefix = `${guildId}:`;
    let removed = 0;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public purgeExpired(nowMs = Date.now()): number {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid timestamp nowMs: ${String(nowMs)}`);
    }
    let purged = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.entries.delete(key);
        purged += 1;
      }
    }
    return purged;
  }

  public clearAll(): void {
    this.entries.clear();
  }

  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldestTouch = Infinity;

    for (const [key, entry] of this.entries.entries()) {
      if (entry.touchedAtMs < oldestTouch) {
        oldestTouch = entry.touchedAtMs;
        oldestKey = key;
      }
    }

    if (oldestKey !== null) {
      this.entries.delete(oldestKey);
    }
  }
}
