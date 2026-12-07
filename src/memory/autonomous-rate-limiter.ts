import type { DatabaseConnection } from './database.js';
import type { GuildSettingsStore } from './guild-settings.js';

export const AUTONOMOUS_RATE_DEFAULTS = {
  maxEventsPerWindow: 20,
  windowMs: 60 * 60 * 1000,
  staleRetentionMs: 2 * 60 * 60 * 1000,
} as const;

export type AutonomousRateStatus = 'reserved' | 'committed' | 'ambiguous';

export interface AutonomousRateLimiterOptions {
  readonly maxEventsPerWindow?: number;
  readonly windowMs?: number;
  readonly staleRetentionMs?: number;
}

export type RateReserveResult =
  | {
      readonly reserved: true;
      readonly reservationId: number;
      readonly guildId: string;
      readonly channelId: string;
      readonly reservedAtMs: number;
      readonly activeCount: number;
      readonly remaining: number;
    }
  | {
      readonly reserved: false;
      readonly reason: 'guild_hourly_cap';
      readonly activeCount: number;
      readonly maxEventsPerWindow: number;
      readonly retryAfterMs: number;
    };

export type RateTransitionResult =
  | {
      readonly ok: true;
      readonly reservationId: number;
      readonly status: 'committed' | 'ambiguous';
      readonly eventAtMs: number;
      readonly deliveredAtMs: number | null;
    }
  | {
      readonly ok: false;
      readonly reason: 'not_found' | 'invalid_transition';
      readonly currentStatus?: AutonomousRateStatus;
    };

export type DeliveryOutcome =
  | { readonly kind: 'delivered'; readonly finishMs?: number }
  | { readonly kind: 'pre_delivery_failure'; readonly statusCode?: number; readonly errorCode?: string }
  | { readonly kind: 'ambiguous_failure'; readonly failMs?: number; readonly errorCode?: string };

export interface StartupReconcileResult {
  readonly reconciledAmbiguous: number;
  readonly prunedExpired: number;
  readonly activeWindowRows: number;
}

interface RateEventRow {
  id: number;
  guild_id: string;
  channel_id: string;
  reserved_at_ms: number;
  delivered_at_ms: number | null;
  event_at_ms: number;
  status: AutonomousRateStatus;
  error_code: string | null;
}

export function isDefinitivePreDeliveryHttpStatus(statusCode: number | undefined): boolean {
  return statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 404;
}

function normalizeErrorCode(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/g, '_').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function assertValidTimestamp(ms: number, label: string): number {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`${label} must be a non-negative finite millisecond timestamp`);
  }
  return Math.trunc(ms);
}

/**
 * Concurrency-safe rolling autonomous rate limiter enforcing <= 20 events per 60 minutes per guild.
 * Uses SQLite BEGIN IMMEDIATE reservations, forward timestamp anchoring, and ambiguous retention
 * across transport/timeout/restart uncertainty.
 */
export class AutonomousRateLimiter {
  public readonly maxEventsPerWindow: number;
  public readonly windowMs: number;
  public readonly staleRetentionMs: number;

  public constructor(
    private readonly db: DatabaseConnection,
    private readonly guildSettings: GuildSettingsStore,
    options: AutonomousRateLimiterOptions = {},
  ) {
    this.maxEventsPerWindow = options.maxEventsPerWindow ?? AUTONOMOUS_RATE_DEFAULTS.maxEventsPerWindow;
    this.windowMs = options.windowMs ?? AUTONOMOUS_RATE_DEFAULTS.windowMs;
    this.staleRetentionMs = options.staleRetentionMs ?? AUTONOMOUS_RATE_DEFAULTS.staleRetentionMs;

    if (!Number.isInteger(this.maxEventsPerWindow) || this.maxEventsPerWindow <= 0) {
      throw new RangeError('maxEventsPerWindow must be a positive integer');
    }
    if (!Number.isInteger(this.windowMs) || this.windowMs <= 0) {
      throw new RangeError('windowMs must be a positive integer');
    }
    if (!Number.isInteger(this.staleRetentionMs) || this.staleRetentionMs < this.windowMs) {
      throw new RangeError('staleRetentionMs must be an integer >= windowMs');
    }
  }

  public countActiveInWindow(guildId: string, nowMs = Date.now()): number {
    const now = assertValidTimestamp(nowMs, 'nowMs');
    const windowStart = now - this.windowMs;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM autonomous_rate_events
         WHERE guild_id = ?
           AND status IN ('reserved', 'committed', 'ambiguous')
           AND event_at_ms > ?`,
      )
      .get(guildId, windowStart) as { count: number };
    return row.count;
  }

  public remainingInWindow(guildId: string, nowMs = Date.now()): number {
    return Math.max(0, this.maxEventsPerWindow - this.countActiveInWindow(guildId, nowMs));
  }

  public getEvent(reservationId: number): RateEventRow | null {
    const row = this.db
      .prepare(
        `SELECT id, guild_id, channel_id, reserved_at_ms, delivered_at_ms, event_at_ms, status, error_code
         FROM autonomous_rate_events
         WHERE id = ?`,
      )
      .get(reservationId) as RateEventRow | undefined;
    return row ?? null;
  }

  /**
   * Atomically reserves a slot inside a BEGIN IMMEDIATE transaction.
   * Safe under concurrent connections/transactions against the same SQLite database.
   */
  public reserve(
    guildId: string,
    channelId: string,
    options: { readonly nowMs?: number; readonly guildName?: string } = {},
  ): RateReserveResult {
    const now = assertValidTimestamp(options.nowMs ?? Date.now(), 'nowMs');
    const nowIso = new Date(now).toISOString();
    const windowStart = now - this.windowMs;

    const tx = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, options.guildName);

      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM autonomous_rate_events
           WHERE guild_id = ?
             AND status IN ('reserved', 'committed', 'ambiguous')
             AND event_at_ms > ?`,
        )
        .get(guildId, windowStart) as { count: number };

      if (countRow.count >= this.maxEventsPerWindow) {
        const oldestRow = this.db
          .prepare(
            `SELECT MIN(event_at_ms) AS oldest_ms
             FROM autonomous_rate_events
             WHERE guild_id = ?
               AND status IN ('reserved', 'committed', 'ambiguous')
               AND event_at_ms > ?`,
          )
          .get(guildId, windowStart) as { oldest_ms: number | null };

        const retryAfterMs =
          oldestRow.oldest_ms === null ? 1 : Math.max(1, oldestRow.oldest_ms + this.windowMs - now);

        return {
          reserved: false as const,
          reason: 'guild_hourly_cap' as const,
          activeCount: countRow.count,
          maxEventsPerWindow: this.maxEventsPerWindow,
          retryAfterMs,
        };
      }

      const insertResult = this.db
        .prepare(
          `INSERT INTO autonomous_rate_events
             (guild_id, channel_id, reserved_at_ms, delivered_at_ms, event_at_ms, status, error_code, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, 'reserved', NULL, ?, ?)`,
        )
        .run(guildId, channelId, now, now, nowIso, nowIso);

      const activeCount = countRow.count + 1;
      return {
        reserved: true as const,
        reservationId: Number(insertResult.lastInsertRowid),
        guildId,
        channelId,
        reservedAtMs: now,
        activeCount,
        remaining: Math.max(0, this.maxEventsPerWindow - activeCount),
      };
    });

    return tx.immediate();
  }

  /** Marks a reserved slot as delivered, anchoring event_at_ms forward to MAX(reserved_at_ms, finishMs). */
  public commit(reservationId: number, options: { readonly finishMs?: number } = {}): RateTransitionResult {
    const finishMs = assertValidTimestamp(options.finishMs ?? Date.now(), 'finishMs');
    const updatedAt = new Date(finishMs).toISOString();

    const tx = this.db.transaction(() => {
      const row = this.getEvent(reservationId);
      if (!row) {
        return { ok: false as const, reason: 'not_found' as const };
      }

      if (row.status === 'committed') {
        return {
          ok: true as const,
          reservationId: row.id,
          status: 'committed' as const,
          eventAtMs: row.event_at_ms,
          deliveredAtMs: row.delivered_at_ms,
        };
      }

      if (row.status !== 'reserved') {
        return {
          ok: false as const,
          reason: 'invalid_transition' as const,
          currentStatus: row.status,
        };
      }

      const eventAtMs = Math.max(row.reserved_at_ms, finishMs);
      this.db
        .prepare(
          `UPDATE autonomous_rate_events
           SET status = 'committed',
               delivered_at_ms = ?,
               event_at_ms = ?,
               error_code = NULL,
               updated_at = ?
           WHERE id = ? AND status = 'reserved'`,
        )
        .run(finishMs, eventAtMs, updatedAt, reservationId);

      return {
        ok: true as const,
        reservationId,
        status: 'committed' as const,
        eventAtMs,
        deliveredAtMs: finishMs,
      };
    });

    return tx.immediate();
  }

  /**
   * Deletes an unconfirmed `'reserved'` slot when delivery definitively did not occur
   * (e.g., local abort prior to send or permanent HTTP 400/401/403/404).
   */
  public releaseOnDefinitiveFailure(reservationId: number): boolean {
    const tx = this.db.transaction(() => {
      const result = this.db
        .prepare("DELETE FROM autonomous_rate_events WHERE id = ? AND status = 'reserved'")
        .run(reservationId);
      return result.changes > 0;
    });

    return tx.immediate();
  }

  /**
   * Transitions a `'reserved'` slot to `'ambiguous'` when delivery may have reached Discord
   * (timeout, ECONNRESET, 5xx, 429, or crash), retaining quota conservatively for the 60m window.
   */
  public markAmbiguous(
    reservationId: number,
    options: { readonly failMs?: number; readonly errorCode?: string } = {},
  ): RateTransitionResult {
    const failMs = assertValidTimestamp(options.failMs ?? Date.now(), 'failMs');
    const updatedAt = new Date(failMs).toISOString();
    const errorCode = normalizeErrorCode(options.errorCode);

    const tx = this.db.transaction(() => {
      const row = this.getEvent(reservationId);
      if (!row) {
        return { ok: false as const, reason: 'not_found' as const };
      }

      if (row.status === 'ambiguous') {
        return {
          ok: true as const,
          reservationId: row.id,
          status: 'ambiguous' as const,
          eventAtMs: row.event_at_ms,
          deliveredAtMs: row.delivered_at_ms,
        };
      }

      if (row.status !== 'reserved') {
        return {
          ok: false as const,
          reason: 'invalid_transition' as const,
          currentStatus: row.status,
        };
      }

      const eventAtMs = Math.max(row.reserved_at_ms, failMs);
      this.db
        .prepare(
          `UPDATE autonomous_rate_events
           SET status = 'ambiguous',
               event_at_ms = ?,
               error_code = COALESCE(?, error_code),
               updated_at = ?
           WHERE id = ? AND status = 'reserved'`,
        )
        .run(eventAtMs, errorCode, updatedAt, reservationId);

      return {
        ok: true as const,
        reservationId,
        status: 'ambiguous' as const,
        eventAtMs,
        deliveredAtMs: null,
      };
    });

    return tx.immediate();
  }

  /** Applies the matching reservation transition for a delivery attempt outcome. */
  public recordOutcome(reservationId: number, outcome: DeliveryOutcome): void {
    switch (outcome.kind) {
      case 'delivered':
        this.commit(reservationId, outcome.finishMs !== undefined ? { finishMs: outcome.finishMs } : {});
        return;
      case 'pre_delivery_failure':
        this.releaseOnDefinitiveFailure(reservationId);
        return;
      case 'ambiguous_failure':
        this.markAmbiguous(reservationId, {
          ...(outcome.failMs !== undefined ? { failMs: outcome.failMs } : {}),
          ...(outcome.errorCode !== undefined ? { errorCode: outcome.errorCode } : {}),
        });
        return;
    }
  }

  /**
   * Crash recovery hook run during bot startup:
   *  - converts leftover `'reserved'` rows into `'ambiguous'` conservatively
   *  - prunes expired rows older than `staleRetentionMs` (default 2 hours)
   */
  public reconcileOnStartup(nowMs = Date.now()): StartupReconcileResult {
    const now = assertValidTimestamp(nowMs, 'nowMs');
    const nowIso = new Date(now).toISOString();
    const pruneBeforeMs = now - this.staleRetentionMs;
    const windowStart = now - this.windowMs;

    const tx = this.db.transaction(() => {
      const reconciled = this.db
        .prepare(
          `UPDATE autonomous_rate_events
           SET status = 'ambiguous',
               event_at_ms = MAX(reserved_at_ms, event_at_ms),
               error_code = COALESCE(error_code, 'STARTUP_RECONCILED'),
               updated_at = ?
           WHERE status = 'reserved'`,
        )
        .run(nowIso);

      const pruned = this.db
        .prepare('DELETE FROM autonomous_rate_events WHERE event_at_ms <= ?')
        .run(pruneBeforeMs);

      const activeRow = this.db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM autonomous_rate_events
           WHERE status IN ('reserved', 'committed', 'ambiguous')
             AND event_at_ms > ?`,
        )
        .get(windowStart) as { count: number };

      return {
        reconciledAmbiguous: reconciled.changes,
        prunedExpired: pruned.changes,
        activeWindowRows: activeRow.count,
      };
    });

    return tx.immediate();
  }
}
