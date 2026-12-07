import type { DatabaseConnection } from './database.js';
import type { GuildSettingsStore } from './guild-settings.js';

export const ACTIVITY_METRIC_KEYS = [
  'messages_observed',
  'mentions_received',
  'mentions_replied',
  'autonomous_checks',
  'autonomous_spoken',
  'autonomous_skipped',
  'safety_vetoes',
  'rate_limited',
  'queue_saturated',
  'offline_fallback',
  'ollama_errors',
  'cmd_roast',
  'cmd_chaos',
  'cmd_quote',
  'cmd_verdict',
  'cmd_rate',
  'cmd_brutal_roast',
  'entertainment_commands_used',
  'entertainment_generation_failures',
  'entertainment_cooldown_rejections',
] as const;

export type ActivityMetricKey = (typeof ACTIVITY_METRIC_KEYS)[number];

const METRIC_KEY_SET = new Set<string>(ACTIVITY_METRIC_KEYS);
const METRIC_DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

export function toUtcMetricDate(timestampMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new RangeError(`Invalid timestampMs for metricDate: ${String(timestampMs)}`);
  }
  return new Date(Math.trunc(timestampMs)).toISOString().slice(0, 10);
}

function assertValidMetricKey(metricKey: ActivityMetricKey): void {
  if (!METRIC_KEY_SET.has(metricKey)) {
    throw new RangeError(`Unsupported activity metric_key: ${String(metricKey)}`);
  }
}

function assertValidMetricDate(metricDate: string): void {
  if (!METRIC_DATE_FORMAT.test(metricDate)) {
    throw new RangeError(`metricDate must be formatted as YYYY-MM-DD (UTC); received ${String(metricDate)}`);
  }
}

interface MetricRow {
  metric_key: string;
  count: number;
}

export interface IncrementMetricOptions {
  readonly delta?: number;
  readonly metricDate?: string;
  readonly guildName?: string;
  readonly nowMs?: number;
}

/**
 * Aggregated guild-level daily counter store.
 * Stores strictly anonymous integer telemetry (no user IDs, no channel transcripts, no prompt text).
 */
export class ActivityStatsStore {
  public constructor(
    private readonly db: DatabaseConnection,
    private readonly guildSettings: GuildSettingsStore,
  ) {}

  public increment(
    guildId: string,
    metricKey: ActivityMetricKey,
    options: IncrementMetricOptions = {},
  ): number {
    assertValidMetricKey(metricKey);

    const delta = options.delta ?? 1;
    if (!Number.isInteger(delta) || delta <= 0) {
      throw new RangeError(`Metric increment delta must be a positive integer; received ${String(delta)}`);
    }

    const nowMs = options.nowMs ?? Date.now();
    const metricDate = options.metricDate ?? toUtcMetricDate(nowMs);
    assertValidMetricDate(metricDate);
    const updatedAt = new Date(Math.trunc(nowMs)).toISOString();

    const apply = this.db.transaction(() => {
      this.guildSettings.ensure(guildId, options.guildName);
      this.db
        .prepare(
          `INSERT INTO activity_statistics (guild_id, metric_date, metric_key, count, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (guild_id, metric_date, metric_key) DO UPDATE SET
             count = activity_statistics.count + excluded.count,
             updated_at = excluded.updated_at`,
        )
        .run(guildId, metricDate, metricKey, delta, updatedAt);

      const row = this.db
        .prepare(
          'SELECT count FROM activity_statistics WHERE guild_id = ? AND metric_date = ? AND metric_key = ?',
        )
        .get(guildId, metricDate, metricKey) as { count: number };
      return row.count;
    });

    return apply();
  }

  public getCount(guildId: string, metricKey: ActivityMetricKey, metricDate = toUtcMetricDate()): number {
    assertValidMetricKey(metricKey);
    assertValidMetricDate(metricDate);

    const row = this.db
      .prepare('SELECT count FROM activity_statistics WHERE guild_id = ? AND metric_date = ? AND metric_key = ?')
      .get(guildId, metricDate, metricKey) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  public getDailySummary(
    guildId: string,
    metricDate = toUtcMetricDate(),
  ): Partial<Record<ActivityMetricKey, number>> {
    assertValidMetricDate(metricDate);

    const rows = this.db
      .prepare('SELECT metric_key, count FROM activity_statistics WHERE guild_id = ? AND metric_date = ?')
      .all(guildId, metricDate) as MetricRow[];

    const summary: Partial<Record<ActivityMetricKey, number>> = {};
    for (const row of rows) {
      if (METRIC_KEY_SET.has(row.metric_key)) {
        summary[row.metric_key as ActivityMetricKey] = row.count;
      }
    }
    return summary;
  }

  public getGuildTotals(guildId: string): Partial<Record<ActivityMetricKey, number>> {
    const rows = this.db
      .prepare(
        `SELECT metric_key, SUM(count) AS count
         FROM activity_statistics
         WHERE guild_id = ?
         GROUP BY metric_key`,
      )
      .all(guildId) as MetricRow[];

    const totals: Partial<Record<ActivityMetricKey, number>> = {};
    for (const row of rows) {
      if (METRIC_KEY_SET.has(row.metric_key)) {
        totals[row.metric_key as ActivityMetricKey] = row.count;
      }
    }
    return totals;
  }

  public purgeOlderThan(cutoffMetricDate: string): number {
    assertValidMetricDate(cutoffMetricDate);
    const result = this.db
      .prepare('DELETE FROM activity_statistics WHERE metric_date < ?')
      .run(cutoffMetricDate);
    return result.changes;
  }
}
