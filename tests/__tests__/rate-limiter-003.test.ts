import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  ActivityStatsStore,
  toUtcMetricDate,
} from '../../src/memory/activity-stats.js';
import {
  AUTONOMOUS_RATE_DEFAULTS,
  AutonomousRateLimiter,
  isDefinitivePreDeliveryHttpStatus,
} from '../../src/memory/autonomous-rate-limiter.js';
import { CooldownStore, formatChannelCooldownKey } from '../../src/memory/cooldowns.js';
import {
  closeDatabase,
  currentSchemaVersion,
  listTables,
  openDatabase,
  runMigrations,
} from '../../src/memory/database.js';
import type { DatabaseConnection } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { initialMigration } from '../../src/memory/migrations/001-initial.js';
import { guildControlsAndPrivacyMigration } from '../../src/memory/migrations/002-guild-controls-and-privacy.js';

interface TableInfoRow {
  name: string;
}

function freshDb(): { db: DatabaseConnection; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-m1-'));
  const db = openDatabase({ path: join(dir, 'm1.db') });
  return { db, dir };
}

function cleanup(db: DatabaseConnection, dir: string): void {
  closeDatabase(db);
  rmSync(dir, { recursive: true, force: true });
}

describe('Migration 003 (v2 -> v3, idempotency, cascade, privacy)', () => {
  it('upgrades a seeded v2 database to v3 cleanly while preserving all Phase 2A data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-v2-v3-'));
    const file = join(dir, 'legacy-v2.db');
    const v2Db = new Database(file);
    v2Db.pragma('foreign_keys = ON');

    runMigrations(v2Db, [initialMigration, guildControlsAndPrivacyMigration]);
    expect(currentSchemaVersion(v2Db)).toBe(2);

    const now = new Date().toISOString();
    v2Db
      .prepare(
        'INSERT INTO guild_settings (guild_id, guild_name, observation_enabled, quiet_mode, roast_level, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('111111111111111111', 'Test Server', 1, 0, 4, now, now);
    v2Db
      .prepare('INSERT INTO guild_channels (guild_id, channel_id, added_by, created_at) VALUES (?, ?, ?, ?)')
      .run('111111111111111111', '222222222222222222', 'admin1', now);
    v2Db
      .prepare('INSERT INTO member_privacy (guild_id, user_id, memory_opt_out, opted_out_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('111111111111111111', 'user1', 1, now, now);
    v2Db.close();

    const upgraded = openDatabase({ path: file });
    expect(currentSchemaVersion(upgraded)).toBe(4);

    const tables = listTables(upgraded);
    expect(tables).toContain('activity_statistics');
    expect(tables).toContain('cooldowns');
    expect(tables).toContain('autonomous_rate_events');

    // Re-running migrations stays idempotent.
    runMigrations(upgraded);
    runMigrations(upgraded);
    const migCount = upgraded.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as { count: number };
    expect(migCount.count).toBe(4);

    const guild = upgraded
      .prepare('SELECT guild_name, observation_enabled, roast_level FROM guild_settings WHERE guild_id = ?')
      .get('111111111111111111') as { guild_name: string; observation_enabled: number; roast_level: number };
    expect(guild).toEqual({ guild_name: 'Test Server', observation_enabled: 1, roast_level: 4 });

    const channel = upgraded
      .prepare('SELECT channel_id FROM guild_channels WHERE guild_id = ?')
      .get('111111111111111111') as { channel_id: string };
    expect(channel.channel_id).toBe('222222222222222222');

    const privacy = upgraded
      .prepare('SELECT memory_opt_out FROM member_privacy WHERE guild_id = ? AND user_id = ?')
      .get('111111111111111111', 'user1') as { memory_opt_out: number };
    expect(privacy.memory_opt_out).toBe(1);

    cleanup(upgraded, dir);
  });

  it('enforces zero user_id or message-text columns across all M1 tables', () => {
    const db = openDatabase({ path: ':memory:' });
    const tables = ['activity_statistics', 'cooldowns', 'autonomous_rate_events'] as const;
    const forbiddenColumns = new Set([
      'user_id',
      'author_id',
      'member_id',
      'actor_id',
      'target_id',
      'content',
      'message',
      'prompt',
      'transcript',
    ]);

    for (const table of tables) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
      const colNames = cols.map((c) => c.name.toLowerCase());
      for (const col of colNames) {
        expect(forbiddenColumns.has(col)).toBe(false);
      }
    }

    // Even direct raw SQL inserts with user-scoped keys are rejected by SQLite CHECK constraints.
    const now = new Date().toISOString();
    db.prepare('INSERT INTO guild_settings (guild_id, created_at, updated_at) VALUES (?, ?, ?)').run(
      'guild-check',
      now,
      now,
    );

    expect(() =>
      db
        .prepare('INSERT INTO cooldowns (guild_id, scope_key, expires_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('guild-check', 'mention_user:123456', Date.now() + 10_000, now),
    ).toThrow();

    expect(() =>
      db
        .prepare('INSERT INTO cooldowns (guild_id, scope_key, expires_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('guild-check', 'cmd_user:123456', Date.now() + 10_000, now),
    ).toThrow();

    expect(() =>
      db
        .prepare('INSERT INTO cooldowns (guild_id, scope_key, expires_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('guild-check', 'auto_channel:', Date.now() + 10_000, now),
    ).toThrow();

    closeDatabase(db);
  });

  it('cascades deletes cleanly from guild_settings across all v3 tables', () => {
    const db = openDatabase({ path: ':memory:' });
    const guildSettings = new GuildSettingsStore(db);
    const cooldowns = new CooldownStore(db, guildSettings);
    const limiter = new AutonomousRateLimiter(db, guildSettings);
    const stats = new ActivityStatsStore(db, guildSettings);

    cooldowns.set('g-cascade', 'auto_channel', 'ch1', 45_000, { nowMs: 1_000 });
    limiter.reserve('g-cascade', 'ch1', { nowMs: 1_000 });
    stats.increment('g-cascade', 'autonomous_spoken', { nowMs: 1_000 });

    db.prepare('DELETE FROM guild_settings WHERE guild_id = ?').run('g-cascade');

    expect((db.prepare('SELECT COUNT(*) AS c FROM cooldowns').get() as { c: number }).c).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS c FROM autonomous_rate_events').get() as { c: number }).c).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS c FROM activity_statistics').get() as { c: number }).c).toBe(0);

    closeDatabase(db);
  });
});

describe('CooldownStore', () => {
  it('tracks channel and safety cooldowns cleanly without creating rows on reads', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const cooldowns = new CooldownStore(db, guildSettings);

    expect(cooldowns.isActive('g1', 'auto_channel', 'ch1', 1_000)).toBe(false);
    expect(cooldowns.remainingMs('g1', 'auto_channel', 'ch1', 1_000)).toBe(0);
    expect(guildSettings.count()).toBe(0);

    const expiresAt = cooldowns.set('g1', 'auto_channel', 'ch1', 45_000, { nowMs: 10_000 });
    expect(expiresAt).toBe(55_000);
    expect(cooldowns.isActive('g1', 'auto_channel', 'ch1', 54_999)).toBe(true);
    expect(cooldowns.remainingMs('g1', 'auto_channel', 'ch1', 54_999)).toBe(1);
    expect(cooldowns.isActive('g1', 'auto_channel', 'ch1', 55_000)).toBe(false);
    expect(cooldowns.remainingMs('g1', 'auto_channel', 'ch1', 55_000)).toBe(0);

    // Different channel/kind scopes stay isolated.
    expect(cooldowns.isActive('g1', 'safety_channel', 'ch1', 10_000)).toBe(false);
    expect(cooldowns.isActive('g1', 'auto_channel', 'ch2', 10_000)).toBe(false);

    cleanup(db, dir);
  });

  it('respects preserveLonger, channel cleanup, and expired row purging', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const cooldowns = new CooldownStore(db, guildSettings);

    cooldowns.set('g1', 'safety_channel', 'ch1', 600_000, { nowMs: 1_000 });
    const kept = cooldowns.set('g1', 'safety_channel', 'ch1', 30_000, {
      nowMs: 2_000,
      preserveLonger: true,
    });
    expect(kept).toBe(601_000);

    cooldowns.set('g1', 'auto_channel', 'ch1', 45_000, { nowMs: 1_000 });
    cooldowns.set('g1', 'mention_channel', 'ch2', 4_000, { nowMs: 1_000 });

    const purged = cooldowns.purgeExpired(10_000);
    expect(purged).toBe(1); // ch2 mention_channel expired at 5_000
    expect(cooldowns.isActive('g1', 'auto_channel', 'ch1', 10_000)).toBe(true);

    const clearedForCh1 = cooldowns.clearChannel('g1', 'ch1');
    expect(clearedForCh1).toBe(2);
    expect(cooldowns.isActive('g1', 'safety_channel', 'ch1', 10_000)).toBe(false);

    cleanup(db, dir);
  });

  it('rejects malformed or user-like scopes at the TypeScript API boundary', () => {
    expect(() => formatChannelCooldownKey('mention_user' as never, 'u1')).toThrow();
    expect(() => formatChannelCooldownKey('auto_channel', 'bad:id')).toThrow();
    expect(() => formatChannelCooldownKey('auto_channel', '')).toThrow();
  });
});

describe('AutonomousRateLimiter', () => {
  it('enforces the 20 events per rolling 60-minute cap and computes retryAfterMs accurately', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const limiter = new AutonomousRateLimiter(db, guildSettings);

    const t0 = 1_700_000_000_000;
    for (let i = 0; i < AUTONOMOUS_RATE_DEFAULTS.maxEventsPerWindow; i += 1) {
      const res = limiter.reserve('guild-a', `ch-${i % 3}`, { nowMs: t0 + i * 1_000 });
      expect(res.reserved).toBe(true);
      if (res.reserved) {
        limiter.commit(res.reservationId, { finishMs: t0 + i * 1_000 + 250 });
      }
    }

    expect(limiter.remainingInWindow('guild-a', t0 + 25_000)).toBe(0);

    // 21st request within rolling 60m is rejected cleanly.
    const blocked = limiter.reserve('guild-a', 'ch-0', { nowMs: t0 + 30_000 });
    expect(blocked.reserved).toBe(false);
    if (!blocked.reserved) {
      expect(blocked.reason).toBe('guild_hourly_cap');
      expect(blocked.activeCount).toBe(20);
      // Oldest committed event has event_at_ms = t0 + 250; expires at t0 + 250 + 3_600_000
      expect(blocked.retryAfterMs).toBe(3_600_250 - 30_000);
    }

    // Sibling guild retains independent full capacity.
    const otherGuild = limiter.reserve('guild-b', 'ch-9', { nowMs: t0 + 30_000 });
    expect(otherGuild.reserved).toBe(true);

    // Still blocked 1ms before oldest event expires, then opens cleanly right at rolling expiry.
    expect(limiter.reserve('guild-a', 'ch-0', { nowMs: t0 + 250 + AUTONOMOUS_RATE_DEFAULTS.windowMs - 1 }).reserved).toBe(
      false,
    );
    const reopened = limiter.reserve('guild-a', 'ch-0', {
      nowMs: t0 + 250 + AUTONOMOUS_RATE_DEFAULTS.windowMs,
    });
    expect(reopened.reserved).toBe(true);
    if (reopened.reserved) {
      expect(reopened.activeCount).toBe(20);
      expect(reopened.remaining).toBe(0);
    }

    cleanup(db, dir);
  });

  it('handles commit forward-anchoring, definitive 4xx release, and ambiguous retention properly', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const limiter = new AutonomousRateLimiter(db, guildSettings, { maxEventsPerWindow: 2 });
    const baseMs = 5_000_000;

    expect(isDefinitivePreDeliveryHttpStatus(400)).toBe(true);
    expect(isDefinitivePreDeliveryHttpStatus(401)).toBe(true);
    expect(isDefinitivePreDeliveryHttpStatus(403)).toBe(true);
    expect(isDefinitivePreDeliveryHttpStatus(404)).toBe(true);
    expect(isDefinitivePreDeliveryHttpStatus(429)).toBe(false);
    expect(isDefinitivePreDeliveryHttpStatus(500)).toBe(false);
    expect(isDefinitivePreDeliveryHttpStatus(undefined)).toBe(false);

    // 1) Pre-delivery failure deletes slot immediately so quota is NOT burned.
    const r1 = limiter.reserve('g1', 'c1', { nowMs: baseMs });
    expect(r1.reserved).toBe(true);
    if (!r1.reserved) return;
    expect(limiter.countActiveInWindow('g1', baseMs)).toBe(1);
    limiter.recordOutcome(r1.reservationId, {
      kind: 'pre_delivery_failure',
      statusCode: 403,
      errorCode: 'MISSING_PERMISSIONS',
    });
    expect(limiter.getEvent(r1.reservationId)).toBeNull();
    expect(limiter.countActiveInWindow('g1', baseMs)).toBe(0);

    // 2) Ambiguous failure retains slot and anchors forward timestamp.
    const r2 = limiter.reserve('g1', 'c1', { nowMs: baseMs });
    expect(r2.reserved).toBe(true);
    if (!r2.reserved) return;
    limiter.recordOutcome(r2.reservationId, {
      kind: 'ambiguous_failure',
      failMs: baseMs + 9_500,
      errorCode: 'SEND_TIMEOUT',
    });
    const row2 = limiter.getEvent(r2.reservationId);
    expect(row2?.status).toBe('ambiguous');
    expect(row2?.event_at_ms).toBe(baseMs + 9_500);
    expect(row2?.error_code).toBe('SEND_TIMEOUT');
    expect(limiter.remainingInWindow('g1', baseMs + 10_000)).toBe(1);

    // Finalized ambiguous slot rejects late transition to committed.
    const lateCommit = limiter.commit(r2.reservationId, { finishMs: baseMs + 11_000 });
    expect(lateCommit.ok).toBe(false);

    // 3) Committed slot anchors forward and respects clock skew safety (MAX(reserved_at_ms, finishMs)).
    const r3 = limiter.reserve('g1', 'c1', { nowMs: baseMs + 12_000 });
    expect(r3.reserved).toBe(true);
    if (!r3.reserved) return;
    const committed = limiter.commit(r3.reservationId, { finishMs: baseMs + 10_000 });
    expect(committed.ok).toBe(true);
    if (committed.ok) {
      expect(committed.eventAtMs).toBe(baseMs + 12_000);
    }

    // Window is now full (1 ambiguous + 1 committed = 2/2).
    expect(limiter.reserve('g1', 'c1', { nowMs: baseMs + 15_000 }).reserved).toBe(false);

    cleanup(db, dir);
  });

  it('reconcileOnStartup converts crashed reserved rows to ambiguous and prunes expired (>2h) history', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const limiter = new AutonomousRateLimiter(db, guildSettings);

    const nowMs = 20_000_000;
    const oldMs = nowMs - AUTONOMOUS_RATE_DEFAULTS.staleRetentionMs - 1_000;
    const activeMs = nowMs - 120_000;

    // Expired old rows (> 2h) across committed & ambiguous
    const old1 = limiter.reserve('g1', 'c1', { nowMs: oldMs });
    expect(old1.reserved).toBe(true);
    if (old1.reserved) limiter.commit(old1.reservationId, { finishMs: oldMs + 50 });

    const old2 = limiter.reserve('g1', 'c1', { nowMs: oldMs + 100 });
    expect(old2.reserved).toBe(true);
    if (old2.reserved) limiter.markAmbiguous(old2.reservationId, { failMs: oldMs + 200, errorCode: 'ECONNRESET' });

    // Crash left an in-flight 'reserved' row inside the current 60m window, plus 1 active 'committed'
    const crashed = limiter.reserve('g1', 'c1', { nowMs: activeMs });
    expect(crashed.reserved).toBe(true);
    if (!crashed.reserved) return;

    const healthy = limiter.reserve('g1', 'c1', { nowMs: activeMs + 500 });
    expect(healthy.reserved).toBe(true);
    if (healthy.reserved) limiter.commit(healthy.reservationId, { finishMs: activeMs + 700 });

    const reconciled = limiter.reconcileOnStartup(nowMs);
    expect(reconciled.reconciledAmbiguous).toBe(1);
    expect(reconciled.prunedExpired).toBe(2);
    expect(reconciled.activeWindowRows).toBe(2);

    const crashedRow = limiter.getEvent(crashed.reservationId);
    expect(crashedRow?.status).toBe('ambiguous');
    expect(crashedRow?.error_code).toBe('STARTUP_RECONCILED');
    expect(limiter.countActiveInWindow('g1', nowMs)).toBe(2);

    cleanup(db, dir);
  });

  it('enforces BEGIN IMMEDIATE safety across parallel worker threads competing for the 20-slot ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-concurrent-'));
    const dbPath = join(dir, 'concurrent.db');
    const setupDb = openDatabase({ path: dbPath });
    const guildSettings = new GuildSettingsStore(setupDb);
    guildSettings.ensure('race-guild', 'Race Guild');
    closeDatabase(setupDb);

    const nowMs = Date.now();
    const workerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const Database = require('better-sqlite3');
      const db = new Database(workerData.dbPath);
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      db.pragma('busy_timeout = 5000');

      const windowStart = workerData.nowMs - 3600000;
      const nowIso = new Date(workerData.nowMs).toISOString();

      const tryReserve = db.transaction(() => {
        const count = db.prepare(
          "SELECT COUNT(*) AS count FROM autonomous_rate_events WHERE guild_id = ? AND status IN ('reserved','committed','ambiguous') AND event_at_ms > ?"
        ).get(workerData.guildId, windowStart).count;
        if (count >= 20) return false;
        db.prepare(
          "INSERT INTO autonomous_rate_events (guild_id, channel_id, reserved_at_ms, delivered_at_ms, event_at_ms, status, error_code, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 'reserved', NULL, ?, ?)"
        ).run(workerData.guildId, workerData.channelId, workerData.nowMs, workerData.nowMs, nowIso, nowIso);
        return true;
      });

      let won = 0;
      for (let i = 0; i < workerData.attempts; i += 1) {
        if (tryReserve.immediate()) won += 1;
      }
      db.close();
      parentPort.postMessage(won);
    `;

    const workers = Array.from({ length: 4 }, (_, idx) => {
      return new Promise<number>((resolve, reject) => {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: {
            dbPath,
            guildId: 'race-guild',
            channelId: `ch-${idx}`,
            nowMs,
            attempts: 10,
          },
        });
        worker.on('message', (won: number) => resolve(won));
        worker.on('error', reject);
      });
    });

    const winsPerWorker = await Promise.all(workers);
    const totalReserved = winsPerWorker.reduce((sum, n) => sum + n, 0);
    expect(totalReserved).toBe(20);

    const verifyDb = openDatabase({ path: dbPath });
    const limiter = new AutonomousRateLimiter(verifyDb, new GuildSettingsStore(verifyDb));
    expect(limiter.countActiveInWindow('race-guild', nowMs)).toBe(20);
    expect(limiter.reserve('race-guild', 'ch-0', { nowMs }).reserved).toBe(false);

    cleanup(verifyDb, dir);
  });
});

describe('ActivityStatsStore', () => {
  it('records aggregate daily guild counters and multi-day totals cleanly', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const stats = new ActivityStatsStore(db, guildSettings);

    const day1 = toUtcMetricDate(Date.UTC(2026, 11, 1, 10, 0, 0));
    const day2 = toUtcMetricDate(Date.UTC(2026, 11, 2, 10, 0, 0));
    expect(day1).toBe('2026-12-01');

    expect(stats.increment('g1', 'autonomous_spoken', { metricDate: day1 })).toBe(1);
    expect(stats.increment('g1', 'autonomous_spoken', { delta: 4, metricDate: day1 })).toBe(5);
    expect(stats.increment('g1', 'offline_fallback', { delta: 2, metricDate: day1 })).toBe(2);
    expect(stats.increment('g1', 'autonomous_spoken', { delta: 3, metricDate: day2 })).toBe(3);

    expect(stats.getCount('g1', 'autonomous_spoken', day1)).toBe(5);
    expect(stats.getDailySummary('g1', day1)).toEqual({
      autonomous_spoken: 5,
      offline_fallback: 2,
    });
    expect(stats.getGuildTotals('g1')).toEqual({
      autonomous_spoken: 8,
      offline_fallback: 2,
    });

    // Validation and cleanup
    expect(() => stats.increment('g1', 'invalid_key' as never)).toThrow();
    expect(() => stats.increment('g1', 'cmd_roast', { delta: 0 })).toThrow();
    expect(() => stats.increment('g1', 'cmd_roast', { metricDate: '2026/12/01' })).toThrow();

    expect(stats.purgeOlderThan('2026-12-02')).toBe(2);
    expect(stats.getGuildTotals('g1')).toEqual({ autonomous_spoken: 3 });

    cleanup(db, dir);
  });
});
