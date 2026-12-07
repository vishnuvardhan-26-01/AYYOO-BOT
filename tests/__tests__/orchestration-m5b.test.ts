import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryUserCooldowns } from '../../src/conversation/user-cooldowns.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { CooldownStore } from '../../src/memory/cooldowns.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { openDatabase } from '../../src/memory/database.js';
import type { DatabaseConnection } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import {
  ParticipationDecisionService,
  validateConversationRequest,
} from '../../src/orchestration/participation-decision.js';
import { RequestDeduplicator } from '../../src/orchestration/request-deduplicator.js';
import type { ConversationOutcome, ConversationRequest } from '../../src/orchestration/types.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';

const OWNER_ID = '999888777666555444';
const MEMBER_ID = '111222333444555666';
const OPTED_OUT_ID = '222333444555666777';
const GUILD_ID = '777888999000111222';
const CHANNEL_ID = '333444555666777888';
const OTHER_CHANNEL_ID = '444555666777888999';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMentionRequest(
  overrides: Partial<Extract<ConversationRequest, { requestType: 'mention' }>> = {},
): Extract<ConversationRequest, { requestType: 'mention' }> {
  return {
    requestId: 'req-1',
    eventId: 'evt-1',
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    requestType: 'mention',
    triggerUserId: MEMBER_ID,
    triggerMessageId: '1001',
    priority: 'interactive',
    createdAtMs: 1_000,
    ...overrides,
  };
}

describe('Phase 2B M5-B: RequestDeduplicator (Option A Coalescing & Bounded TTL Cache)', () => {
  it('coalesces concurrent duplicates onto one primary execution without double execution or mixed requestIds', async () => {
    let clock = 10_000;
    const dedup = new RequestDeduplicator({ maxCompletedEntries: 10, completedTtlMs: 60_000, now: () => clock });
    const deferred = createDeferred<ConversationOutcome>();
    const runner = vi.fn(() => deferred.promise);

    const p1 = dedup.execute(
      { requestId: 'req-1', guildId: GUILD_ID, requestType: 'mention', eventId: 'evt-1' },
      runner,
    );
    const p2 = dedup.execute(
      { requestId: 'req-2', guildId: GUILD_ID, requestType: 'mention', eventId: 'evt-1' },
      runner,
    );

    expect(runner).toHaveBeenCalledTimes(1);
    expect(dedup.inFlightCount()).toBe(1);

    deferred.resolve({
      outcome: 'completed',
      response: { text: 'Clean roast', source: 'generated', language: 'english' },
      requestId: 'req-1',
      coalesced: false,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({
      outcome: 'completed',
      response: { text: 'Clean roast', source: 'generated', language: 'english' },
      requestId: 'req-1',
      coalesced: false,
    });
    expect(r2).toEqual({
      outcome: 'completed',
      response: { text: 'Clean roast', source: 'generated', language: 'english' },
      requestId: 'req-2',
      coalesced: true,
    });
    expect(dedup.inFlightCount()).toBe(0);
    expect(dedup.cachedCount()).toBe(1);
  });

  it('isolates waiter cancellation so cancelling a duplicate waiter never aborts primary or other waiters', async () => {
    const dedup = new RequestDeduplicator({ now: () => 1_000 });
    const deferred = createDeferred<ConversationOutcome>();
    const primaryAbort = new AbortController();
    const waiter2Abort = new AbortController();
    const waiter3Abort = new AbortController();
    waiter3Abort.abort();

    const p1 = dedup.execute(
      {
        requestId: 'req-primary',
        guildId: GUILD_ID,
        requestType: 'mention',
        eventId: 'evt-waiter',
        signal: primaryAbort.signal,
      },
      () => deferred.promise,
    );
    const p2 = dedup.execute(
      {
        requestId: 'req-waiter-2',
        guildId: GUILD_ID,
        requestType: 'mention',
        eventId: 'evt-waiter',
        signal: waiter2Abort.signal,
      },
      () => deferred.promise,
    );
    const p3 = dedup.execute(
      {
        requestId: 'req-waiter-3-preaborted',
        guildId: GUILD_ID,
        requestType: 'mention',
        eventId: 'evt-waiter',
        signal: waiter3Abort.signal,
      },
      () => deferred.promise,
    );
    const p4 = dedup.execute(
      {
        requestId: 'req-waiter-4',
        guildId: GUILD_ID,
        requestType: 'mention',
        eventId: 'evt-waiter',
      },
      () => deferred.promise,
    );

    expect(await p3).toEqual({
      outcome: 'cancelled',
      response: null,
      requestId: 'req-waiter-3-preaborted',
      coalesced: true,
      reason: 'caller_cancelled',
    });

    waiter2Abort.abort();
    expect(await p2).toEqual({
      outcome: 'cancelled',
      response: null,
      requestId: 'req-waiter-2',
      coalesced: true,
      reason: 'caller_cancelled',
    });

    expect(primaryAbort.signal.aborted).toBe(false);
    expect(dedup.inFlightCount()).toBe(1);

    deferred.resolve({
      outcome: 'completed',
      response: { text: 'Still ran cleanly', source: 'generated', language: 'english' },
      requestId: 'req-primary',
      coalesced: false,
    });

    const [r1, r4] = await Promise.all([p1, p4]);
    expect(r1.outcome).toBe('completed');
    expect(r1.coalesced).toBe(false);
    expect(r4.outcome).toBe('completed');
    expect(r4.coalesced).toBe(true);
    expect(r4.requestId).toBe('req-waiter-4');
  });

  it('caches completed, rejected, and suppressed outcomes in bounded TTL cache and blocks replays until expiry', async () => {
    let clock = 5_000;
    const dedup = new RequestDeduplicator({
      maxCompletedEntries: 2,
      completedTtlMs: 10_000,
      now: () => clock,
    });

    const runner = vi.fn(async (): Promise<ConversationOutcome> => ({
      outcome: 'suppressed',
      response: null,
      requestId: 'req',
      coalesced: false,
      reason: 'quiet_mode',
    }));

    const first = await dedup.execute(
      { requestId: 'r1', guildId: GUILD_ID, requestType: 'autonomous', eventId: 'e1' },
      runner,
    );
    expect(first.outcome).toBe('suppressed');
    expect(runner).toHaveBeenCalledTimes(1);

    // Replay inside TTL is rejected immediately as duplicate_event.
    clock = 10_000;
    const replay = await dedup.execute(
      { requestId: 'r2', guildId: GUILD_ID, requestType: 'autonomous', eventId: 'e1' },
      runner,
    );
    expect(replay).toEqual({
      outcome: 'rejected',
      response: null,
      requestId: 'r2',
      coalesced: false,
      reason: 'duplicate_event',
    });
    expect(runner).toHaveBeenCalledTimes(1);

    // Fill cache to capacity (2) -> e1 evicted when e2 and e3 arrive.
    await dedup.execute(
      { requestId: 'r3', guildId: GUILD_ID, requestType: 'mention', eventId: 'e2' },
      async () => ({
        outcome: 'completed',
        response: { text: 'ok', source: 'generated', language: 'english' },
        requestId: 'r3',
        coalesced: false,
      }),
    );
    await dedup.execute(
      { requestId: 'r4', guildId: GUILD_ID, requestType: 'command', eventId: 'e3' },
      async () => ({
        outcome: 'rejected',
        response: null,
        requestId: 'r4',
        coalesced: false,
        reason: 'caller_opted_out',
      }),
    );
    expect(dedup.cachedCount()).toBe(2);
    expect(dedup.hasCompleted(GUILD_ID, 'autonomous', 'e1')).toBe(false);

    // Expiry also evicts e2 and e3 after TTL elapses.
    clock = 25_000;
    expect(dedup.cachedCount()).toBe(0);
    const afterExpiry = await dedup.execute(
      { requestId: 'r5', guildId: GUILD_ID, requestType: 'mention', eventId: 'e2' },
      async () => ({
        outcome: 'completed',
        response: { text: 'after ttl', source: 'generated', language: 'english' },
        requestId: 'r5',
        coalesced: false,
      }),
    );
    expect(afterExpiry.outcome).toBe('completed');
  });

  it('does NOT cache cancelled, failed, or non-completed transient outcomes and prevents dual primaries across settlement', async () => {
    const dedup = new RequestDeduplicator({ now: () => 1_000 });
    const preAborted = new AbortController();
    preAborted.abort();

    const preRes = await dedup.execute(
      {
        requestId: 'r-preabort',
        guildId: GUILD_ID,
        requestType: 'mention',
        eventId: 'evt-retryable',
        signal: preAborted.signal,
      },
      async () => {
        throw new Error('should not execute');
      },
    );
    expect(preRes.outcome).toBe('cancelled');
    expect(dedup.cachedCount()).toBe(0);

    // Primary cancels in flight and resolves coalesced waiter consistently without caching.
    const deferred = createDeferred<ConversationOutcome>();
    const pPrimary = dedup.execute(
      { requestId: 'r-p', guildId: GUILD_ID, requestType: 'mention', eventId: 'evt-retryable' },
      () => deferred.promise,
    );
    const pWaiter = dedup.execute(
      { requestId: 'r-w', guildId: GUILD_ID, requestType: 'mention', eventId: 'evt-retryable' },
      () => deferred.promise,
    );
    deferred.resolve({
      outcome: 'cancelled',
      response: null,
      requestId: 'r-p',
      coalesced: false,
      reason: 'caller_cancelled',
    });
    const [resP, resW] = await Promise.all([pPrimary, pWaiter]);
    expect(resP).toEqual({
      outcome: 'cancelled',
      response: null,
      requestId: 'r-p',
      coalesced: false,
      reason: 'caller_cancelled',
    });
    expect(resW).toEqual({
      outcome: 'cancelled',
      response: null,
      requestId: 'r-w',
      coalesced: true,
      reason: 'caller_cancelled',
    });
    expect(dedup.cachedCount()).toBe(0);

    // Unexpected thrown error converts safely to failed and does not cache.
    const errRes = await dedup.execute(
      { requestId: 'r-err', guildId: GUILD_ID, requestType: 'mention', eventId: 'evt-retryable' },
      async () => {
        throw new Error('unexpected crash');
      },
    );
    expect(errRes).toEqual({
      outcome: 'failed',
      response: null,
      requestId: 'r-err',
      coalesced: false,
      reason: 'internal_error',
    });
    expect(dedup.inFlightCount()).toBe(0);
    expect(dedup.cachedCount()).toBe(0);

    // Retry now succeeds and caches completed outcome.
    const okRes = await dedup.execute(
      { requestId: 'r-ok', guildId: GUILD_ID, requestType: 'mention', eventId: 'evt-retryable' },
      async () => ({
        outcome: 'completed',
        response: { text: 'Recovered!', source: 'generated', language: 'english' },
        requestId: 'r-ok',
        coalesced: false,
      }),
    );
    expect(okRes.outcome).toBe('completed');
    expect(dedup.cachedCount()).toBe(1);
  });

  it('isolates deduplication across guilds, request types, and distinct eventIds without key collisions', async () => {
    const dedup = new RequestDeduplicator({ now: () => 1_000 });
    const runner = vi.fn(async (): Promise<ConversationOutcome> => ({
      outcome: 'completed',
      response: { text: 'ok', source: 'generated', language: 'english' },
      requestId: 'r',
      coalesced: false,
    }));

    await dedup.execute({ requestId: '1', guildId: 'a:b', requestType: 'mention', eventId: 'c' }, runner);
    await dedup.execute({ requestId: '2', guildId: 'a', requestType: 'mention', eventId: 'b:c' }, runner);
    await dedup.execute({ requestId: '3', guildId: 'a', requestType: 'command', eventId: 'b:c' }, runner);
    await dedup.execute({ requestId: '4', guildId: 'a', requestType: 'command', eventId: 'b:d' }, runner);

    expect(runner).toHaveBeenCalledTimes(4);
    expect(dedup.cachedCount()).toBe(4);
  });
});

describe('Phase 2B M5-B: Structural Request Validation', () => {
  it('validates normalized requests cleanly and rejects malformed payloads, mismatched priority, and invalid isolatedTurn usage', () => {
    expect(validateConversationRequest(null).valid).toBe(false);
    expect(validateConversationRequest([]).valid).toBe(false);
    expect(validateConversationRequest(makeMentionRequest({ requestId: '  ' }))).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });
    expect(validateConversationRequest(makeMentionRequest({ triggerMessageId: '' }))).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });
    expect(
      validateConversationRequest({ ...makeMentionRequest(), requestType: 'autonomous', priority: 'interactive' }),
    ).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });
    expect(
      validateConversationRequest({ ...makeMentionRequest(), requestType: 'mention', priority: 'autonomous' }),
    ).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });
    expect(
      validateConversationRequest({ ...makeMentionRequest(), timeoutMs: 0 }),
    ).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });
    expect(
      validateConversationRequest({
        ...makeMentionRequest(),
        requestType: 'command',
        isolatedTurn: { displayName: 'Boss', content: 'roast' },
      }),
    ).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });
    expect(
      validateConversationRequest(
        makeMentionRequest({ isolatedTurn: { displayName: 'Ravi', content: '   ' } }),
      ),
    ).toMatchObject({
      valid: false,
      reason: 'malformed_request',
    });

    const validIsolated = validateConversationRequest(
      makeMentionRequest({
        isolatedTurn: {
          displayName: 'Ravi',
          content: 'roast me',
          safeNonOptedOutReply: {
            messageId: '501',
            authorId: MEMBER_ID,
            authorLabel: 'Teja',
            snippet: 'context snippet',
          },
        },
      }),
    );
    expect(validIsolated.valid).toBe(true);
  });
});

describe('Phase 2B M5-B: ParticipationDecisionService & Admission Cooldowns', () => {
  let db: DatabaseConnection;
  let guildSettings: GuildSettingsStore;
  let channelAllowlist: ChannelAllowlistStore;
  let memberPrivacy: MemberPrivacyStore;
  let cooldowns: CooldownStore;
  let userCooldowns: InMemoryUserCooldowns;
  let emergencyStop: EmergencyStopService;

  beforeEach(() => {
    db = openDatabase({ path: ':memory:' });
    guildSettings = new GuildSettingsStore(db);
    channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
    memberPrivacy = new MemberPrivacyStore(db, guildSettings);
    cooldowns = new CooldownStore(db, guildSettings);
    userCooldowns = new InMemoryUserCooldowns();
    emergencyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db));

    guildSettings.setObservation(GUILD_ID, true, 'Test Guild');
    channelAllowlist.add(GUILD_ID, CHANNEL_ID, OWNER_ID, 'Test Guild');
    memberPrivacy.optOut(GUILD_ID, OPTED_OUT_ID, 'Test Guild');
  });

  afterEach(() => {
    db.close();
  });

  function createService(overrides: Parameters<typeof ParticipationDecisionService['prototype']['evaluateAndAdmit']>[1] extends never ? never : { cooldownConfig?: ConstructorParameters<typeof ParticipationDecisionService>[0]['cooldownConfig']; now?: () => number } = {}) {
    return new ParticipationDecisionService({
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      cooldowns,
      userCooldowns,
      emergencyStop,
      ...overrides,
    });
  }

  it('enforces Emergency Stop, observation setting, strict allowlist, and Quiet Mode without consuming cooldowns', () => {
    let clock = 1_000;
    const service = createService({
      cooldownConfig: {
        channelCooldownsMs: { mentionChannelMs: 4_000, safetyChannelMs: 30_000 },
      },
      now: () => clock,
    });

    // Strict allowlist blocks direct mentions outside allowlist without activating user cooldowns.
    expect(service.evaluateAndAdmit(makeMentionRequest({ channelId: OTHER_CHANNEL_ID }))).toMatchObject({
      admitted: false,
      outcome: 'rejected',
      reason: 'channel_not_allowlisted',
      activatedCooldowns: [],
    });
    expect(userCooldowns.isActive(GUILD_ID, 'mention_user', MEMBER_ID, clock)).toBe(false);

    // Quiet Mode suppresses autonomous requests while permitting allowlisted mentions.
    guildSettings.setQuietMode(GUILD_ID, true);
    expect(
      service.evaluateAndAdmit({
        requestId: 'auto-q',
        eventId: 'evt-auto-q',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'autonomous',
        triggerUserId: MEMBER_ID,
        priority: 'autonomous',
        createdAtMs: clock,
      }),
    ).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'quiet_mode',
      activatedCooldowns: [],
    });
    expect(service.evaluateAndAdmit(makeMentionRequest())).toMatchObject({
      admitted: true,
      contextMode: 'shared_mention',
      activatedCooldowns: ['mention_user', 'mention_channel'],
    });

    // Advance past cooldowns and test Emergency Stop & observation disabled.
    clock = 20_000;
    emergencyStop.activate(OWNER_ID, 'halt test');
    expect(service.evaluateAndAdmit(makeMentionRequest({ requestId: 'm-halt' }))).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'emergency_stop',
      activatedCooldowns: [],
    });
    expect(userCooldowns.isActive(GUILD_ID, 'mention_user', MEMBER_ID, clock)).toBe(false);

    const freshDb = openDatabase({ path: ':memory:' });
    try {
      const gs = new GuildSettingsStore(freshDb);
      const ca = new ChannelAllowlistStore(freshDb, gs);
      const mp = new MemberPrivacyStore(freshDb, gs);
      const cd = new CooldownStore(freshDb, gs);
      const es = new EmergencyStopService(new BotStateStore(freshDb), new AuditLog(freshDb));
      const obsOffSvc = new ParticipationDecisionService({
        guildSettings: gs,
        channelAllowlist: ca,
        memberPrivacy: mp,
        cooldowns: cd,
        userCooldowns: new InMemoryUserCooldowns(),
        emergencyStop: es,
      });
      expect(obsOffSvc.evaluateAndAdmit(makeMentionRequest())).toMatchObject({
        admitted: false,
        outcome: 'suppressed',
        reason: 'observation_disabled',
      });
    } finally {
      freshDb.close();
    }
  });

  it('enforces privacy routing: rejects opted-out commands, requires isolatedTurn for opted-out mentions, and rejects isolatedTurn on opted-in mentions', () => {
    const service = createService({ now: () => 5_000 });

    // Opted-out command rejected in M5 without acquiring context or setting cmd_user cooldown.
    expect(
      service.evaluateAndAdmit({
        requestId: 'cmd-out',
        eventId: 'evt-cmd-out',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'command',
        triggerUserId: OPTED_OUT_ID,
        priority: 'interactive',
        createdAtMs: 5_000,
      }),
    ).toMatchObject({
      admitted: false,
      outcome: 'rejected',
      reason: 'caller_opted_out',
      activatedCooldowns: [],
    });
    expect(userCooldowns.isActive(GUILD_ID, 'cmd_user', OPTED_OUT_ID, 5_000)).toBe(false);

    // Opted-out autonomous request suppressed without cooldown.
    expect(
      service.evaluateAndAdmit({
        requestId: 'auto-out',
        eventId: 'evt-auto-out',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'autonomous',
        triggerUserId: OPTED_OUT_ID,
        priority: 'autonomous',
        createdAtMs: 5_000,
      }),
    ).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'author_opted_out',
    });

    // Opted-out mention without isolatedTurn rejected cleanly without cooldown.
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ triggerUserId: OPTED_OUT_ID })),
    ).toMatchObject({
      admitted: false,
      outcome: 'rejected',
      reason: 'isolated_turn_required',
    });
    expect(userCooldowns.isActive(GUILD_ID, 'mention_user', OPTED_OUT_ID, 5_000)).toBe(false);

    // Opted-in mention incorrectly carrying isolatedTurn rejected cleanly.
    expect(
      service.evaluateAndAdmit(
        makeMentionRequest({
          triggerUserId: MEMBER_ID,
          isolatedTurn: { displayName: 'Ravi', content: 'hi' },
        }),
      ),
    ).toMatchObject({
      admitted: false,
      outcome: 'rejected',
      reason: 'malformed_request',
    });

    // Opted-out mention WITH isolatedTurn admitted strictly as isolated_opt_out + activates mention_user.
    expect(
      service.evaluateAndAdmit(
        makeMentionRequest({
          triggerUserId: OPTED_OUT_ID,
          isolatedTurn: { displayName: 'Secret', content: 'roast me once' },
        }),
      ),
    ).toEqual({
      admitted: true,
      contextMode: 'isolated_opt_out',
      roastLevel: 5,
      callerOptedOut: true,
      activatedCooldowns: ['mention_user'],
    });
    expect(userCooldowns.remainingMs(GUILD_ID, 'mention_user', OPTED_OUT_ID, 5_000)).toBe(3_000);
  });

  it('activates RAM user cooldowns uniformly including owner, leaves unconfigured channel cooldowns unset, and consumes cooldowns immediately on admission', () => {
    let clock = 10_000;
    const service = createService({ now: () => clock });

    // First mention from owner admitted -> activates uniform 3,000ms mention_user (no mention_channel row).
    const firstOwner = service.evaluateAndAdmit(
      makeMentionRequest({ requestId: 'o1', eventId: 'eo1', triggerUserId: OWNER_ID }),
    );
    expect(firstOwner).toEqual({
      admitted: true,
      contextMode: 'shared_mention',
      roastLevel: 5,
      callerOptedOut: false,
      activatedCooldowns: ['mention_user'],
    });
    expect(cooldowns.getExpiresAt(GUILD_ID, 'mention_channel', CHANNEL_ID)).toBeNull();
    expect(userCooldowns.remainingMs(GUILD_ID, 'mention_user', OWNER_ID, clock)).toBe(3_000);

    // Owner cannot bypass mention_user cooldown (cooldown stays consumed even if caller later fails).
    clock = 12_500;
    const blockedOwner = service.evaluateAndAdmit(
      makeMentionRequest({ requestId: 'o2', eventId: 'eo2', triggerUserId: OWNER_ID }),
    );
    expect(blockedOwner).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'cooldown_active',
      cooldownScope: 'mention_user',
      retryAfterMs: 500,
      activatedCooldowns: [],
    });

    // Owner command admission activates uniform 20,000ms cmd_user cooldown.
    const firstCmd = service.evaluateAndAdmit({
      requestId: 'c1',
      eventId: 'ec1',
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      requestType: 'command',
      triggerUserId: OWNER_ID,
      priority: 'interactive',
      createdAtMs: clock,
    });
    expect(firstCmd).toEqual({
      admitted: true,
      contextMode: 'shared_command',
      roastLevel: 5,
      callerOptedOut: false,
      activatedCooldowns: ['cmd_user'],
    });
    clock = 25_000;
    expect(
      service.evaluateAndAdmit({
        requestId: 'c2',
        eventId: 'ec2',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'command',
        triggerUserId: OWNER_ID,
        priority: 'interactive',
        createdAtMs: clock,
      }),
    ).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'cooldown_active',
      cooldownScope: 'cmd_user',
      retryAfterMs: 7_500,
    });

    // Safety veto helper does nothing when safetyChannelMs is unconfigured.
    expect(service.recordSafetyVetoCooldown(GUILD_ID, CHANNEL_ID, clock)).toBe(false);
    expect(cooldowns.getExpiresAt(GUILD_ID, 'safety_channel', CHANNEL_ID)).toBeNull();
  });

  it('enforces and activates configured persistent channel cooldowns (mention_channel, cmd_channel, safety_channel) cleanly', () => {
    let clock = 50_000;
    const service = createService({
      cooldownConfig: {
        mentionUserMs: 2_000,
        cmdUserMs: 4_000,
        channelCooldownsMs: {
          mentionChannelMs: 5_000,
          cmdChannelMs: 12_000,
          safetyChannelMs: 45_000,
        },
      },
      now: () => clock,
    });

    const m1 = service.evaluateAndAdmit(makeMentionRequest({ triggerUserId: MEMBER_ID }));
    expect(m1).toMatchObject({
      admitted: true,
      activatedCooldowns: ['mention_user', 'mention_channel'],
    });

    // Another user in the same channel hits mention_channel cooldown before 5s passes.
    clock = 52_000;
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ requestId: 'm2', eventId: 'em2', triggerUserId: OWNER_ID })),
    ).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'cooldown_active',
      cooldownScope: 'mention_channel',
      retryAfterMs: 3_000,
    });

    // Safety veto activates safety_channel hush when explicitly configured, blocking all traffic cleanly.
    expect(service.recordSafetyVetoCooldown(GUILD_ID, CHANNEL_ID, clock)).toBe(true);
    clock = 60_000;
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ requestId: 'm3', eventId: 'em3', triggerUserId: OWNER_ID })),
    ).toMatchObject({
      admitted: false,
      outcome: 'suppressed',
      reason: 'cooldown_active',
      cooldownScope: 'safety_channel',
      retryAfterMs: 37_000,
    });
  });

  it('V2.2: 3s mention cooldown suppresses inside window, accepts after, and is per-user', () => {
    let clock = 10_000;
    const service = createService({ now: () => clock });

    // Owner mention admitted -> 3,000ms mention_user cooldown.
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ requestId: 'v1', eventId: 'ev1', triggerUserId: OWNER_ID })),
    ).toMatchObject({ admitted: true, activatedCooldowns: ['mention_user'] });
    expect(userCooldowns.remainingMs(GUILD_ID, 'mention_user', OWNER_ID, clock)).toBe(3_000);

    // Inside the 3s window -> suppressed.
    clock = 12_500;
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ requestId: 'v2', eventId: 'ev2', triggerUserId: OWNER_ID })),
    ).toMatchObject({ admitted: false, reason: 'cooldown_active', cooldownScope: 'mention_user', retryAfterMs: 500 });

    // After the 3s window -> accepted again.
    clock = 13_000;
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ requestId: 'v3', eventId: 'ev3', triggerUserId: OWNER_ID })),
    ).toMatchObject({ admitted: true, activatedCooldowns: ['mention_user'] });

    // Different user has an independent cooldown (ordinary member, same rules as owner).
    expect(
      service.evaluateAndAdmit(makeMentionRequest({ requestId: 'v4', eventId: 'ev4', triggerUserId: MEMBER_ID })),
    ).toMatchObject({ admitted: true, activatedCooldowns: ['mention_user'] });
    expect(userCooldowns.remainingMs(GUILD_ID, 'mention_user', MEMBER_ID, clock)).toBe(3_000);
  });
});
