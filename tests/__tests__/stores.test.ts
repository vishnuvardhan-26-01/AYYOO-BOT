import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOT_STATE_KEYS } from '../../src/config/defaults.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import type { DatabaseConnection } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import type { EmergencyStopState } from '../../src/services/emergency-stop.js';

const INACTIVE: EmergencyStopState = {
  active: false,
  since: null,
  actorId: null,
  reason: null,
};

function freshDb(): { db: DatabaseConnection; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-test-'));
  const db = openDatabase({ path: join(dir, 'test.db') });
  return { db, dir };
}

function cleanup(db: DatabaseConnection, dir: string): void {
  closeDatabase(db);
  rmSync(dir, { recursive: true, force: true });
}

describe('GuildSettingsStore', () => {
  it('creates a guild row on first get with observation off, quiet off, and roast level 5', () => {
    const { db, dir } = freshDb();
    const store = new GuildSettingsStore(db);

    const settings = store.get('98765432109876543210', 'Test Guild');

    expect(settings.observationEnabled).toBe(false);
    expect(settings.quietMode).toBe(false);
    expect(settings.roastLevel).toBe(5);
    expect(settings.guildName).toBe('Test Guild');

    cleanup(db, dir);
  });

  it('peek returns default snapshot without inserting any row', () => {
    const { db, dir } = freshDb();
    const store = new GuildSettingsStore(db);

    const snap = store.peek('98765432109876543210');

    expect(snap.persisted).toBe(false);
    expect(snap.observationEnabled).toBe(false);
    expect(snap.quietMode).toBe(false);
    expect(snap.roastLevel).toBe(5);
    expect(store.count()).toBe(0);

    cleanup(db, dir);
  });

  it('records the guild name once and never overwrites it', () => {
    const { db, dir } = freshDb();
    const store = new GuildSettingsStore(db);

    store.get('11111111111111111111', 'Old Name');
    store.get('11111111111111111111', 'New Name');

    expect(store.get('11111111111111111111').guildName).toBe('Old Name');

    cleanup(db, dir);
  });

  it('toggles observation on and off and persists across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-obs-'));
    const file = join(dir, 'observations.db');

    const first = openDatabase({ path: file });
    const firstStore = new GuildSettingsStore(first);
    firstStore.get('22222222222222222222');
    firstStore.setObservation('22222222222222222222', true);
    expect(firstStore.get('22222222222222222222').observationEnabled).toBe(true);
    closeDatabase(first);

    const second = openDatabase({ path: file });
    const secondStore = new GuildSettingsStore(second);
    expect(secondStore.get('22222222222222222222').observationEnabled).toBe(true);
    secondStore.setObservation('22222222222222222222', false);
    expect(secondStore.get('22222222222222222222').observationEnabled).toBe(false);
    closeDatabase(second);

    rmSync(dir, { recursive: true, force: true });
  });

  it('toggles quiet mode and roast level independently', () => {
    const { db, dir } = freshDb();
    const store = new GuildSettingsStore(db);

    store.get('33333333333333333333');
    store.setQuietMode('33333333333333333333', true);
    store.setRoastLevel('33333333333333333333', 3);

    const after = store.get('33333333333333333333');
    expect(after.quietMode).toBe(true);
    expect(after.roastLevel).toBe(3);
    expect(after.observationEnabled).toBe(false);

    expect(() => store.setRoastLevel('33333333333333333333', 2 as 3)).toThrow(RangeError);

    cleanup(db, dir);
  });

  it('counts tracked guilds', () => {
    const { db, dir } = freshDb();
    const store = new GuildSettingsStore(db);

    store.get('44444444444444444444');
    store.get('55555555555555555555');

    expect(store.count()).toBe(2);

    cleanup(db, dir);
  });
});

describe('ChannelAllowlistStore', () => {
  it('starts empty and manages explicit allowlist entries only', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const allowlist = new ChannelAllowlistStore(db, guildSettings);
    const guildId = '11111111111111111111';

    expect(allowlist.list(guildId)).toEqual([]);
    expect(allowlist.isAllowed(guildId, '999')).toBe(false);
    expect(guildSettings.count()).toBe(0);

    const firstAdd = allowlist.add(guildId, '101', 'admin1');
    expect(firstAdd.added).toBe(true);
    expect(allowlist.isAllowed(guildId, '101')).toBe(true);

    const dupAdd = allowlist.add(guildId, '101', 'admin1');
    expect(dupAdd.added).toBe(false);
    expect(allowlist.count(guildId)).toBe(1);

    allowlist.add(guildId, '102', 'admin1');
    expect(allowlist.count(guildId)).toBe(2);

    const removed = allowlist.remove(guildId, '101');
    expect(removed.removed).toBe(true);
    expect(allowlist.isAllowed(guildId, '101')).toBe(false);
    expect(allowlist.count(guildId)).toBe(1);

    expect(allowlist.clear(guildId)).toBe(1);
    expect(allowlist.count(guildId)).toBe(0);

    cleanup(db, dir);
  });
});

describe('MemberPrivacyStore', () => {
  it('defaults to opted-in without inserting rows on read, then toggles opt-out and opt-in', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const privacy = new MemberPrivacyStore(db, guildSettings);
    const guildId = '11111111111111111111';
    const userId = '22222222222222222222';

    expect(privacy.isOptedOut(guildId, userId)).toBe(false);
    expect(privacy.get(guildId, userId).updatedAt).toBeNull();
    expect(guildSettings.count()).toBe(0);

    const optedOut = privacy.optOut(guildId, userId);
    expect(optedOut.memoryOptOut).toBe(true);
    expect(optedOut.optedOutAt).toBeTruthy();
    expect(privacy.isOptedOut(guildId, userId)).toBe(true);

    const optedIn = privacy.optIn(guildId, userId);
    expect(optedIn.memoryOptOut).toBe(false);
    expect(optedIn.optedOutAt).toBeNull();

    cleanup(db, dir);
  });

  it('isolates settings, allowlists, privacy, and audit counts strictly per guild', () => {
    const { db, dir } = freshDb();
    const guildSettings = new GuildSettingsStore(db);
    const allowlist = new ChannelAllowlistStore(db, guildSettings);
    const privacy = new MemberPrivacyStore(db, guildSettings);
    const audit = new AuditLog(db);

    const guildA = '11111111111111111111';
    const guildB = '22222222222222222222';
    const user = '33333333333333333333';

    guildSettings.setObservation(guildA, true);
    guildSettings.setRoastLevel(guildA, 3);
    allowlist.add(guildA, 'ch-a', user);
    privacy.optOut(guildA, user);
    audit.record({ guildId: guildA, actorId: user, action: 'observation.enable' });
    audit.record({ guildId: guildB, actorId: user, action: 'quiet.enable' });

    expect(guildSettings.peek(guildB).observationEnabled).toBe(false);
    expect(guildSettings.peek(guildB).roastLevel).toBe(5);
    expect(allowlist.isAllowed(guildB, 'ch-a')).toBe(false);
    expect(privacy.isOptedOut(guildA, user)).toBe(true);
    expect(privacy.isOptedOut(guildB, user)).toBe(false);
    expect(audit.countForGuild(guildA)).toBe(1);
    expect(audit.countForGuild(guildB)).toBe(1);
    expect(audit.count()).toBe(2);

    cleanup(db, dir);
  });
});

describe('BotStateStore', () => {
  it('persists and retrieves string values', () => {
    const { db, dir } = freshDb();
    const store = new BotStateStore(db);

    store.set('foo', 'bar');
    expect(store.get('foo')).toBe('bar');

    cleanup(db, dir);
  });

  it('returns null for missing keys', () => {
    const { db, dir } = freshDb();
    const store = new BotStateStore(db);
    expect(store.get('missing')).toBeNull();
    cleanup(db, dir);
  });

  it('updates and deletes keys', () => {
    const { db, dir } = freshDb();
    const store = new BotStateStore(db);

    store.set('counter', '1');
    store.set('counter', '2');
    expect(store.get('counter')).toBe('2');

    store.delete('counter');
    expect(store.get('counter')).toBeNull();

    cleanup(db, dir);
  });
});

describe('AuditLog', () => {
  it('records and replays entries with authority and source attribution', () => {
    const { db, dir } = freshDb();
    const audit = new AuditLog(db);

    audit.record({
      guildId: '11111111111111111111',
      actorId: 'owner',
      action: 'observation.enable',
      actorAuthority: 'owner_override',
      source: 'guild_slash',
    });
    audit.record({
      guildId: null,
      actorId: 'owner',
      action: 'emergency_stop.activate',
      detail: 'too much chaos',
      actorAuthority: 'owner',
      source: 'dm',
    });

    expect(audit.count()).toBe(2);

    const recent = audit.recent(2);
    expect(recent[0]?.action).toBe('emergency_stop.activate');
    expect(recent[0]?.actorAuthority).toBe('owner');
    expect(recent[0]?.source).toBe('dm');
    expect(recent[1]?.actorAuthority).toBe('owner_override');

    cleanup(db, dir);
  });
});

describe('EmergencyStopService', () => {
  it('starts inactive', () => {
    const { db, dir } = freshDb();
    const service = new EmergencyStopService(new BotStateStore(db), new AuditLog(db));

    expect(service.status()).toEqual(INACTIVE);
    expect(service.isActive()).toBe(false);

    cleanup(db, dir);
  });

  it('activates and persists across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-stop-'));
    const file = join(dir, 'stop.db');

    const first = openDatabase({ path: file });
    new EmergencyStopService(new BotStateStore(first), new AuditLog(first)).activate(
      'owner1',
      'shut it down',
      null,
      'dm',
      'owner',
    );
    closeDatabase(first);

    const second = openDatabase({ path: file });
    const reopened = new EmergencyStopService(new BotStateStore(second), new AuditLog(second));
    const state = reopened.status();

    expect(state.active).toBe(true);
    expect(state.actorId).toBe('owner1');
    expect(state.reason).toBe('shut it down');
    expect(state.since).toBeTruthy();
    expect(reopened.isActive()).toBe(true);
    closeDatabase(second);

    rmSync(dir, { recursive: true, force: true });
  });

  it('requires two-step challenge confirmation to deactivate and audits both transitions', () => {
    const { db, dir } = freshDb();
    const audit = new AuditLog(db);
    const service = new EmergencyStopService(new BotStateStore(db), audit);

    service.activate('owner', 'testing', null, 'dm', 'owner');
    expect(audit.count()).toBe(1);

    const wrongAttempt = service.confirmResume('owner', 'WRONG1', 'dm', null, 'owner');
    expect(wrongAttempt.ok).toBe(false);
    expect(service.isActive()).toBe(true);

    const step1 = service.requestResume('owner', 'dm');
    expect(step1.ok).toBe(true);
    expect(service.isActive()).toBe(true);

    if (step1.ok) {
      const step2 = service.confirmResume('owner', step1.challenge.code, 'dm', null, 'owner');
      expect(step2.ok).toBe(true);
      expect(service.isActive()).toBe(false);
      expect(audit.count()).toBe(2);

      // Single-use: replaying the same code fails.
      const replay = service.confirmResume('owner', step1.challenge.code, 'dm', null, 'owner');
      expect(replay.ok).toBe(false);
    }

    cleanup(db, dir);
  });

  it('treats corrupt state as active (fail closed)', () => {
    const { db, dir } = freshDb();
    const state = new BotStateStore(db);
    state.set(BOT_STATE_KEYS.emergencyStop, 'not valid json');

    const service = new EmergencyStopService(state, new AuditLog(db));

    expect(service.status()).toEqual({
      active: true,
      since: null,
      actorId: null,
      reason: 'state could not be parsed',
    });

    cleanup(db, dir);
  });
});
