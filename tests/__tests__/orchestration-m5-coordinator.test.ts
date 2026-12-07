import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/ai/ollama.js';
import { ContextManager } from '../../src/conversation/context-manager.js';
import { ConversationResponseGenerator } from '../../src/conversation/response-generator.js';
import {
  ACTIVITY_METRIC_KEYS,
  ActivityStatsStore,
  toUtcMetricDate,
} from '../../src/memory/activity-stats.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { CooldownStore } from '../../src/memory/cooldowns.js';
import { openDatabase } from '../../src/memory/database.js';
import type { DatabaseConnection } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import { ConversationCoordinator } from '../../src/orchestration/conversation-coordinator.js';
import type {
  ConversationChannelCooldownConfig,
  ConversationRequest,
} from '../../src/orchestration/types.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createLogger, createSilentLogger } from '../../src/utils/logger.js';

const BOT_ID = '555666777888999000';
const OWNER_ID = '999888777666555444';
const MEMBER_ID = '111222333444555666';
const OPTED_OUT_ID = '222333444555666777';
const GUILD_ID = '777888999000111222';
const OTHER_GUILD_ID = '888999000111222333';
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

describe('Phase 2B M5-E: ConversationCoordinator E2E Integration, Hardening & Telemetry', () => {
  let db: DatabaseConnection;
  let guildSettings: GuildSettingsStore;
  let channelAllowlist: ChannelAllowlistStore;
  let memberPrivacy: MemberPrivacyStore;
  let cooldowns: CooldownStore;
  let activityStats: ActivityStatsStore;
  let emergencyStop: EmergencyStopService;

  beforeEach(() => {
    db = openDatabase({ path: ':memory:' });
    guildSettings = new GuildSettingsStore(db);
    channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
    memberPrivacy = new MemberPrivacyStore(db, guildSettings);
    cooldowns = new CooldownStore(db, guildSettings);
    activityStats = new ActivityStatsStore(db, guildSettings);
    emergencyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db));

    guildSettings.setObservation(GUILD_ID, true, 'Primary Guild');
    channelAllowlist.add(GUILD_ID, CHANNEL_ID, OWNER_ID, 'Primary Guild');
    memberPrivacy.optOut(GUILD_ID, OPTED_OUT_ID, 'Primary Guild');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    db.close();
  });

  function setupCoordinator(options: {
    fetchImpl: typeof fetch;
    clock?: () => number;
    channelCooldownsMs?: ConversationChannelCooldownConfig;
    mentionUserMs?: number;
    cmdUserMs?: number;
    logger?: ReturnType<typeof createLogger>;
  }) {
    vi.stubGlobal('fetch', options.fetchImpl);
    const now = options.clock ?? (() => Date.now());

    const contextManager = new ContextManager({
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      emergencyStop,
      ownerId: OWNER_ID,
      now,
    });
    const ollama = new OllamaClient(
      { url: 'http://127.0.0.1:11434', model: 'qwen3:4b', timeoutMs: 10_000 },
      undefined,
      {
        maxConcurrency: 1,
        maxInteractiveQueued: 4,
        maxAutonomousQueued: 2,
        maxTotalQueued: 6,
      },
    );
    const unsubscribeHalt = emergencyStop.onHalt(() => ollama.abortAll('emergency_stop'));
    const responseGenerator = new ConversationResponseGenerator({
      ollama,
      emergencyStop,
      ownerId: OWNER_ID,
      forbiddenSecrets: ['SECRET_M5_TOKEN'],
    });

    const coordinator = new ConversationCoordinator({
      contextManager,
      responseGenerator,
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      cooldowns,
      activityStats,
      emergencyStop,
      logger: options.logger ?? createSilentLogger(),
      cooldownConfig: {
        ...(options.mentionUserMs !== undefined ? { mentionUserMs: options.mentionUserMs } : {}),
        ...(options.cmdUserMs !== undefined ? { cmdUserMs: options.cmdUserMs } : {}),
        ...(options.channelCooldownsMs ? { channelCooldownsMs: options.channelCooldownsMs } : {}),
      },
      now,
    });

    return { contextManager, ollama, responseGenerator, coordinator, unsubscribeHalt };
  }

  function makeOllamaOkResponse(content: string): Response {
    return new Response(
      JSON.stringify({
        model: 'qwen3:4b',
        message: { role: 'assistant', content },
        done: true,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }

  it('processes opted-in interactive mention end-to-end, releases M3 manifest, activates cooldown, and respects M5 stat boundaries', async () => {
    let clock = 5_000;
    const fetchMock = vi.fn(async () =>
      makeOllamaOkResponse('Router meeda case esava leda ne skill airplane mode lo undha ra?'),
    ) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      clock: () => clock,
    });

    try {
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: '1001',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'ayyoo wifi gaming ki matrame slow avthundi ra',
        createdAtMs: 4_000,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });

      const res = await coordinator.process({
        requestId: 'req-e2e-1',
        eventId: 'evt-1001',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: '1001',
        priority: 'interactive',
        createdAtMs: 4_000,
      });

      expect(res.outcome).toBe('completed');
      expect(res.coalesced).toBe(false);
      expect(res.response).toEqual({
        text: 'Router meeda case esava leda ne skill airplane mode lo undha ra?',
        source: 'generated',
        language: 'tenglish',
      });
      // Manifest and lifecycle records released cleanly.
      expect(contextManager.activeManifestCount()).toBe(0);
      expect(coordinator.activeRequestCount()).toBe(0);
      expect(coordinator.inFlightEventCount()).toBe(0);
      expect(coordinator.cachedDedupCount()).toBe(1);
      // Admission cooldown active uniformly.
      expect(contextManager.userCooldowns.remainingMs(GUILD_ID, 'mention_user', MEMBER_ID, clock)).toBe(3_000);
      // M5 never records M6/M7/M8 counters (`mentions_received`, `mentions_replied`, `autonomous_*`, etc.).
      const summary = activityStats.getDailySummary(GUILD_ID, toUtcMetricDate(clock));
      for (const nonM5Key of [
        'messages_observed',
        'mentions_received',
        'mentions_replied',
        'autonomous_checks',
        'autonomous_spoken',
        'autonomous_skipped',
        'rate_limited',
        'cmd_roast',
      ] as const) {
        expect(summary[nonM5Key]).toBeUndefined();
      }
    } finally {
      unsubscribeHalt();
    }
  });

  it('enforces strict opted-out isolation (mentions isolated even in Quiet Mode; opted-out commands rejected without cooldown or context)', async () => {
    let clock = 10_000;
    const seenPrompts: string[] = [];
    const fetchMock = vi.fn(async (_input, init) => {
      if (typeof init?.body === 'string') {
        seenPrompts.push(init.body);
      }
      return makeOllamaOkResponse('Solo burn delivered cleanly.');
    }) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      clock: () => clock,
    });

    try {
      guildSettings.setQuietMode(GUILD_ID, true);
      // Seed shared channel buffer with opted-in member chatter that MUST NEVER appear in isolated request.
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'shared-msg-1',
        authorId: MEMBER_ID,
        authorDisplayName: 'SharedMember',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'CONFIDENTIAL_SHARED_CHAT_LINE_XYZ',
        createdAtMs: 9_000,
        mentionsBotUser: false,
        botUserId: BOT_ID,
      });

      // Opted-out command MUST be rejected before context or cooldowns.
      const optedOutCmd = await coordinator.process({
        requestId: 'cmd-out-1',
        eventId: 'evt-cmd-out-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'command',
        triggerUserId: OPTED_OUT_ID,
        priority: 'interactive',
        createdAtMs: clock,
      });
      expect(optedOutCmd).toEqual({
        outcome: 'rejected',
        response: null,
        requestId: 'cmd-out-1',
        coalesced: false,
        reason: 'caller_opted_out',
      });
      expect(contextManager.userCooldowns.isActive(GUILD_ID, 'cmd_user', OPTED_OUT_ID, clock)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      // Opted-out mention with isolatedTurn succeeds even under Quiet Mode, without shared buffer leak.
      const isolatedMention = await coordinator.process({
        requestId: 'iso-mention-1',
        eventId: 'evt-iso-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: OPTED_OUT_ID,
        triggerMessageId: 'iso-msg-1',
        priority: 'interactive',
        createdAtMs: clock,
        isolatedTurn: {
          displayName: 'SecretCaller',
          content: 'roast my aim cleanly',
        },
      });
      expect(isolatedMention.outcome).toBe('completed');
      expect(isolatedMention.response?.source).toBe('generated');
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain('isolated_single_turn');
      expect(seenPrompts[0]).toContain('roast my aim cleanly');
      expect(seenPrompts[0]).not.toContain('CONFIDENTIAL_SHARED_CHAT_LINE_XYZ');
      expect(seenPrompts[0]).not.toContain('SharedMember');
      expect(contextManager.activeManifestCount()).toBe(0);
    } finally {
      unsubscribeHalt();
    }
  });

  it('keeps admission cooldown consumed when downstream generation, validation, or safety fails', async () => {
    let clock = 20_000;
    const fetchMock = vi.fn(async () =>
      makeOllamaOkResponse('<think>leak</think> forbidden bad response'),
    ) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      clock: () => clock,
      channelCooldownsMs: { mentionChannelMs: 5_000 },
    });

    try {
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'm-fail-1',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'roast me',
        createdAtMs: clock,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });

      const first = await coordinator.process({
        requestId: 'req-fail-1',
        eventId: 'evt-fail-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'm-fail-1',
        priority: 'interactive',
        createdAtMs: clock,
      });
      expect(first).toMatchObject({
        outcome: 'validation_failed',
        response: null,
        validationReason: 'malformed_structure',
      });
      expect(contextManager.activeManifestCount()).toBe(0);

      // Admission cooldowns stay consumed! Second request immediately after is suppressed.
      clock = 21_000;
      const second = await coordinator.process({
        requestId: 'req-fail-2',
        eventId: 'evt-fail-2',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: OWNER_ID, // Tests channel cooldown block even for owner
        triggerMessageId: 'm-fail-1',
        priority: 'interactive',
        createdAtMs: clock,
      });
      expect(second).toEqual({
        outcome: 'suppressed',
        response: null,
        requestId: 'req-fail-2',
        coalesced: false,
        reason: 'cooldown_active',
      });
      expect(contextManager.userCooldowns.isActive(GUILD_ID, 'mention_user', MEMBER_ID, clock)).toBe(true);
    } finally {
      unsubscribeHalt();
    }
  });

  it('enforces Decision 7 & Decision 8 statistics on offline fallback, autonomous outage, queue saturation, and safety vetoes without double counting duplicates', async () => {
    let clock = 30_000;
    const outageDeferred = createDeferred<Response>();
    let rejectOutage = true;
    const fetchMock = vi.fn(async () => {
      if (rejectOutage) {
        return outageDeferred.promise;
      }
      return makeOllamaOkResponse('ok');
    }) as unknown as typeof fetch;

    const { contextManager, responseGenerator, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      clock: () => clock,
      mentionUserMs: 1_000,
      channelCooldownsMs: { safetyChannelMs: 60_000 },
    });

    try {
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'msg-stat-1',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'server crashed lol',
        createdAtMs: clock,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });

      // Concurrent duplicate interactive mentions while Ollama fails:
      const p1 = coordinator.process({
        requestId: 'dup-stat-1',
        eventId: 'evt-outage-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'msg-stat-1',
        priority: 'interactive',
        createdAtMs: clock,
      });
      const p2 = coordinator.process({
        requestId: 'dup-stat-2',
        eventId: 'evt-outage-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'msg-stat-1',
        priority: 'interactive',
        createdAtMs: clock,
      });

      outageDeferred.reject(new TypeError('ECONNREFUSED'));
      const [o1, o2] = await Promise.all([p1, p2]);

      // Decision 8: completed outcome for offline_fallback; Decision 7: both ollama_errors (+1) AND offline_fallback (+1) once.
      expect(o1.outcome).toBe('completed');
      expect(o1.response?.source).toBe('offline_fallback');
      expect(o1.coalesced).toBe(false);
      expect(o2.outcome).toBe('completed');
      expect(o2.response?.source).toBe('offline_fallback');
      expect(o2.coalesced).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const metricDate = toUtcMetricDate(clock);
      expect(activityStats.getCount(GUILD_ID, 'ollama_errors', metricDate)).toBe(1);
      expect(activityStats.getCount(GUILD_ID, 'offline_fallback', metricDate)).toBe(1);

      // Autonomous outage: no fallback returned -> ollama_errors increments (+1), offline_fallback stays 1!
      clock = 35_000;
      const autoOut = await coordinator.process({
        requestId: 'auto-out-stat',
        eventId: 'evt-auto-out',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'autonomous',
        triggerUserId: MEMBER_ID,
        priority: 'autonomous',
        createdAtMs: clock,
      });
      expect(autoOut).toMatchObject({ outcome: 'ollama_unavailable', response: null });
      expect(activityStats.getCount(GUILD_ID, 'ollama_errors', metricDate)).toBe(2);
      expect(activityStats.getCount(GUILD_ID, 'offline_fallback', metricDate)).toBe(1);

      // Queue saturated via spy on ResponseGenerator: interactive gets completed (queue_saturated), autonomous gets queue_saturated (null).
      const genSpy = vi
        .spyOn(responseGenerator, 'generate')
        .mockResolvedValueOnce({
          ok: true,
          outcome: 'queue_saturated',
          text: 'Too many requests in queue right now — give me a few seconds and ping again.',
          language: {
            detected: 'english',
            replyTarget: 'english',
            allowCodeSwitching: true,
            teluguScriptChars: 0,
            tenglishScore: 0,
            englishWordCount: 4,
          },
        })
        .mockResolvedValueOnce({
          ok: false,
          outcome: 'queue_saturated',
          reason: 'autonomous_shed_for_interactive',
        });

      clock = 40_000;
      const busyInteractive = await coordinator.process({
        requestId: 'busy-int',
        eventId: 'evt-busy-int',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'msg-stat-1',
        priority: 'interactive',
        createdAtMs: clock,
      });
      expect(busyInteractive.outcome).toBe('completed');
      expect(busyInteractive.response?.source).toBe('queue_saturated');

      clock = 45_000;
      const busyAuto = await coordinator.process({
        requestId: 'busy-auto',
        eventId: 'evt-busy-auto',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'autonomous',
        triggerUserId: MEMBER_ID,
        priority: 'autonomous',
        createdAtMs: clock,
      });
      expect(busyAuto).toEqual({
        outcome: 'queue_saturated',
        response: null,
        requestId: 'busy-auto',
        coalesced: false,
        reason: 'autonomous_shed_for_interactive',
      });
      expect(activityStats.getCount(GUILD_ID, 'queue_saturated', metricDate)).toBe(2);
      genSpy.mockRestore();

      // Pre-flight M3 safety veto increments safety_vetoes and activates safety_channel cooldown!
      clock = 50_000;
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'msg-safety-1',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'my grandma is in the icu right now',
        createdAtMs: clock,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });

      const safetyVetoed = await coordinator.process({
        requestId: 'safety-veto-1',
        eventId: 'evt-safety-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'msg-safety-1',
        priority: 'interactive',
        createdAtMs: clock,
      });
      expect(safetyVetoed).toMatchObject({
        outcome: 'suppressed',
        response: null,
        reason: 'safety_blocked',
        safetyCategory: 'illness',
      });
      expect(activityStats.getCount(GUILD_ID, 'safety_vetoes', metricDate)).toBe(1);
      expect(cooldowns.isActive(GUILD_ID, 'safety_channel', CHANNEL_ID, clock)).toBe(true);

      // Zero non-M5 metrics touched anywhere.
      const totalKeys = Object.keys(activityStats.getGuildTotals(GUILD_ID));
      for (const k of totalKeys) {
        expect(['safety_vetoes', 'queue_saturated', 'ollama_errors', 'offline_fallback']).toContain(k);
        expect(ACTIVITY_METRIC_KEYS).toContain(k);
      }
    } finally {
      unsubscribeHalt();
    }
  });

  it('handles timeout, mid-flight Emergency Stop, mid-flight opt-out staleness, and waiter-only abort isolation with full resource cleanup', async () => {
    const fetchMock = vi.fn((_input, init) => {
      return new Promise<Response>((resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
        setTimeout(() => resolve(makeOllamaOkResponse('Late reply')), 500);
      });
    }) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      mentionUserMs: 1,
    });

    try {
      const baseNow = Date.now();
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'm-timeout',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'ping slowly',
        createdAtMs: baseNow,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });

      // 1. Timeout aborts generation and releases manifest; eventId stays retryable (Decision 10).
      const timedOut = await coordinator.process({
        requestId: 'req-timeout',
        eventId: 'evt-timeout',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'm-timeout',
        priority: 'interactive',
        createdAtMs: baseNow,
        timeoutMs: 25,
      });
      expect(timedOut).toEqual({
        outcome: 'cancelled',
        response: null,
        requestId: 'req-timeout',
        coalesced: false,
        reason: 'timeout',
      });
      expect(contextManager.activeManifestCount()).toBe(0);
      expect(coordinator.activeRequestCount()).toBe(0);
      expect(coordinator.cachedDedupCount()).toBe(0);

      // 2. Concurrent waiter abort does NOT cancel primary while mid-flight Emergency Stop suppresses all!
      const waiterCtrl = new AbortController();
      const slowFetchMock = vi.fn((_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }) as unknown as typeof fetch;
      vi.stubGlobal('fetch', slowFetchMock);

      await new Promise((r) => setTimeout(r, 10));
      const pPrimary = coordinator.process({
        requestId: 'req-es-p',
        eventId: 'evt-es-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'm-timeout',
        priority: 'interactive',
        createdAtMs: Date.now(),
      });
      const pWaiter = coordinator.process({
        requestId: 'req-es-w',
        eventId: 'evt-es-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'm-timeout',
        priority: 'interactive',
        createdAtMs: Date.now(),
        signal: waiterCtrl.signal,
      });

      await new Promise((r) => setTimeout(r, 10));
      waiterCtrl.abort();
      expect(await pWaiter).toEqual({
        outcome: 'cancelled',
        response: null,
        requestId: 'req-es-w',
        coalesced: true,
        reason: 'caller_cancelled',
      });

      emergencyStop.activate(OWNER_ID, 'midflight halt');
      expect(await pPrimary).toEqual({
        outcome: 'suppressed',
        response: null,
        requestId: 'req-es-p',
        coalesced: false,
        reason: 'emergency_stop',
      });
      expect(contextManager.activeManifestCount()).toBe(0);
      expect(coordinator.activeRequestCount()).toBe(0);
    } finally {
      unsubscribeHalt();
    }
  });

  it('cancels output as stale when member opts out mid-flight and enforces cross-guild concurrency isolation', async () => {
    guildSettings.setObservation(OTHER_GUILD_ID, true, 'Guild 2');
    channelAllowlist.add(OTHER_GUILD_ID, OTHER_CHANNEL_ID, OWNER_ID, 'Guild 2');

    let callSeq = 0;
    const fetchMock = vi.fn(async () => {
      callSeq += 1;
      if (callSeq === 1) {
        memberPrivacy.optOut(GUILD_ID, MEMBER_ID);
        return makeOllamaOkResponse('Must be dropped as stale for guild 1');
      }
      return makeOllamaOkResponse('Guild 2 completed cleanly.');
    }) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
    });

    try {
      const now = Date.now();
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'g1-m1',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'roast guild 1',
        createdAtMs: now,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });
      contextManager.ingestMessage({
        guildId: OTHER_GUILD_ID,
        channelId: OTHER_CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'g2-m1',
        authorId: MEMBER_ID,
        authorDisplayName: 'Kiran',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'roast guild 2',
        createdAtMs: now,
        mentionsBotUser: true,
        botUserId: BOT_ID,
      });

      const [r1, r2] = await Promise.all([
        coordinator.process({
          requestId: 'r-g1',
          eventId: 'evt-shared-id',
          guildId: GUILD_ID,
          channelId: CHANNEL_ID,
          requestType: 'mention',
          triggerUserId: MEMBER_ID,
          triggerMessageId: 'g1-m1',
          priority: 'interactive',
          createdAtMs: now,
        }),
        coordinator.process({
          requestId: 'r-g2',
          eventId: 'evt-shared-id',
          guildId: OTHER_GUILD_ID,
          channelId: OTHER_CHANNEL_ID,
          requestType: 'mention',
          triggerUserId: MEMBER_ID,
          triggerMessageId: 'g2-m1',
          priority: 'interactive',
          createdAtMs: now,
        }),
      ]);

      expect(r1).toEqual({
        outcome: 'stale',
        response: null,
        requestId: 'r-g1',
        coalesced: false,
        reason: 'stale_context',
      });
      expect(r2.outcome).toBe('completed');
      expect(r2.response?.text).toBe('Guild 2 completed cleanly.');
      expect(contextManager.activeManifestCount()).toBe(0);
      expect(coordinator.activeRequestCount()).toBe(0);
    } finally {
      unsubscribeHalt();
    }
  });

  it('emits privacy-safe Pino lifecycle telemetry with zero raw messages, prompts, responses, secrets, or user IDs', async () => {
    const rawLogs: string[] = [];
    const logger = createLogger('debug', {
      destination: {
        write(msg: string) {
          rawLogs.push(msg);
        },
      },
    });

    const fetchMock = vi.fn(async () =>
      makeOllamaOkResponse('SENSITIVE_MODEL_OUTPUT_XYZ never appears in logs'),
    ) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      logger,
    });

    try {
      await coordinator.process({
        requestId: 'iso-log-1',
        eventId: 'evt-log-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'mention',
        triggerUserId: OPTED_OUT_ID,
        triggerMessageId: 'msg-log-1',
        priority: 'interactive',
        createdAtMs: Date.now(),
        extraTaskDirective: 'STATIC_TASK_FOCUS',
        isolatedTurn: {
          displayName: 'PRIVATE_DISPLAY_NAME_999',
          content: 'TOP_SECRET_CHAT_MESSAGE_CONTENT_888',
          safeNonOptedOutReply: {
            messageId: 'ref-1',
            authorId: MEMBER_ID,
            authorLabel: 'Teja',
            snippet: 'PRIVATE_REPLY_SNIPPET_777',
          },
        },
      });

      await coordinator.process({ bad: 'request', secret: 'RAW_BAD_SECRET_666' } as unknown as ConversationRequest);

      expect(rawLogs.length).toBeGreaterThanOrEqual(4);
      const combined = rawLogs.join('\n');
      const events = rawLogs.map((line) => (JSON.parse(line) as { msg: string }).msg);
      expect(events).toContain('request.received');
      expect(events).toContain('request.context_ready');
      expect(events).toContain('request.generation_started');
      expect(events).toContain('request.generation_completed');
      expect(events).toContain('request.rejected');

      for (const forbidden of [
        'TOP_SECRET_CHAT_MESSAGE_CONTENT_888',
        'PRIVATE_DISPLAY_NAME_999',
        'PRIVATE_REPLY_SNIPPET_777',
        'SENSITIVE_MODEL_OUTPUT_XYZ',
        'RAW_BAD_SECRET_666',
        'SECRET_M5_TOKEN',
        OPTED_OUT_ID,
        MEMBER_ID,
        OWNER_ID,
      ]) {
        expect(combined).not.toContain(forbidden);
      }
      expect(contextManager.activeManifestCount()).toBe(0);
    } finally {
      unsubscribeHalt();
    }
  });

  it('routes opted-in commands through shared_command with cmd_user/cmd_channel cooldowns and records post-generation safety_vetoes cleanly', async () => {
    let clock = 70_000;
    const metricDate = toUtcMetricDate(clock);
    let replyContent = 'Valid command roast output cleanly.';
    const fetchMock = vi.fn(async () => makeOllamaOkResponse(replyContent)) as unknown as typeof fetch;

    const { contextManager, coordinator, unsubscribeHalt } = setupCoordinator({
      fetchImpl: fetchMock,
      clock: () => clock,
      channelCooldownsMs: { cmdChannelMs: 6_000, safetyChannelMs: 30_000 },
    });

    try {
      contextManager.ingestMessage({
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        channelType: 'GuildText',
        messageId: 'cmd-src-1',
        authorId: MEMBER_ID,
        authorDisplayName: 'Ravi',
        isBot: false,
        isSystem: false,
        isWebhook: false,
        content: 'roast my ranked match pls',
        createdAtMs: clock - 1_000,
        mentionsBotUser: false,
        botUserId: BOT_ID,
      });

      const okCmd = await coordinator.process({
        requestId: 'cmd-in-1',
        eventId: 'evt-cmd-in-1',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'command',
        triggerUserId: MEMBER_ID,
        triggerMessageId: 'cmd-src-1',
        priority: 'interactive',
        createdAtMs: clock,
        extraTaskDirective: 'Command intent: roast recent take',
      });
      expect(okCmd.outcome).toBe('completed');
      expect(okCmd.response?.source).toBe('generated');
      expect(contextManager.userCooldowns.remainingMs(GUILD_ID, 'cmd_user', MEMBER_ID, clock)).toBe(20_000);
      expect(cooldowns.remainingMs(GUILD_ID, 'cmd_channel', CHANNEL_ID, clock)).toBe(6_000);

      // Post-generation safety_filter_blocked increments safety_vetoes and triggers safety_channel hush.
      clock = 100_000;
      replyContent = 'Wait your grandma is in the hospital right now';
      const unsafeGen = await coordinator.process({
        requestId: 'cmd-in-2',
        eventId: 'evt-cmd-in-2',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        requestType: 'command',
        triggerUserId: OWNER_ID,
        triggerMessageId: 'cmd-src-1',
        priority: 'interactive',
        createdAtMs: clock,
      });
      expect(unsafeGen).toMatchObject({
        outcome: 'validation_failed',
        response: null,
        validationReason: 'safety_filter_blocked',
        safetyCategory: 'illness',
      });
      expect(activityStats.getCount(GUILD_ID, 'safety_vetoes', metricDate)).toBe(1);
      expect(cooldowns.remainingMs(GUILD_ID, 'safety_channel', CHANNEL_ID, clock)).toBe(30_000);
      expect(contextManager.activeManifestCount()).toBe(0);
    } finally {
      unsubscribeHalt();
    }
  });
});
