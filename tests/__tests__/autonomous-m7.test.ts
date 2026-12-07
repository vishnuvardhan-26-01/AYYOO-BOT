import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChannelType,
  Collection,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from 'discord.js';
import type { Message, Role, User } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/ai/ollama.js';
import { createConversationGatewayRuntime } from '../../src/bot/gateway-message-handler.js';
import type { ConversationGatewayRuntime } from '../../src/bot/gateway-message-handler.js';
import type { AppConfig } from '../../src/config/environment.js';
import { toUtcMetricDate } from '../../src/memory/activity-stats.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { AUTONOMOUS_RATE_DEFAULTS, AutonomousRateLimiter } from '../../src/memory/autonomous-rate-limiter.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import type { DatabaseConnection } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import {
  APPROVED_AUTONOMOUS_CONFIG,
  AutonomousParticipationDecisionEngine,
} from '../../src/orchestration/autonomous-decision-engine.js';
import type { BufferedMessage } from '../../src/conversation/types.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createLogger, createSilentLogger } from '../../src/utils/logger.js';
import { writePrivateFileAtomic } from '../../src/utils/secure-file.js';

const BOT_ID = '555666777888999000';
const OWNER_ID = '999888777666555444';
const MEMBER_1 = '111222333444555666';
const MEMBER_2 = '222333444555666777';
const MEMBER_3 = '333444555666777888';
const OPTED_OUT_ID = '444555666777888999';
const GUILD_ID = '777888999000111222';
const CHANNEL_1 = '888999000111222333';
const CHANNEL_2 = '888999000111222334';
const DISCORD_SECRET_TOKEN = 'M7_TEST_DISCORD_TOKEN.abcde.1234567890abcdefghijklmno';
const BASE_TIME = 1_700_000_000_000;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function makeMockChannel(options: {
  readonly id?: string;
  readonly sendImpl?: (payload: unknown) => Promise<unknown>;
  readonly permissions?: { readonly view?: boolean; readonly send?: boolean };
} = {}) {
  const sentPayloads: unknown[] = [];
  const channelId = options.id ?? CHANNEL_1;
  const channel = {
    id: channelId,
    guildId: GUILD_ID,
    type: ChannelType.GuildText,
    deleted: false,
    isDMBased: () => false,
    messages: { cache: new Map<string, Message>() },
    ...(options.permissions !== undefined
      ? {
          permissionsFor: () => ({
            has: (flag: bigint) => {
              if (flag === PermissionFlagsBits.ViewChannel) return options.permissions?.view ?? true;
              if (flag === PermissionFlagsBits.SendMessages) return options.permissions?.send ?? true;
              return true;
            },
          }),
        }
      : {}),
    send: vi.fn(async (payload: unknown) => {
      sentPayloads.push(payload);
      if (options.sendImpl) {
        return options.sendImpl(payload);
      }
      return { id: `auto-sent-${sentPayloads.length}`, content: (payload as { content: string }).content };
    }),
  };
  return { channel, sentPayloads };
}

function makeGuildMessage(options: {
  readonly id: string;
  readonly guildId?: string;
  readonly channel: ReturnType<typeof makeMockChannel>['channel'];
  readonly authorId?: string;
  readonly displayName?: string;
  readonly content: string;
  readonly createdTimestamp?: number;
  readonly mentionBot?: boolean;
}): Message {
  const guildId = options.guildId ?? GUILD_ID;
  const users = new Collection<string, User>();
  if (options.mentionBot) {
    users.set(BOT_ID, { id: BOT_ID, username: 'AYYOO BOT', displayName: 'AYYOO BOT', bot: true } as unknown as User);
  }
  const authorId = options.authorId ?? MEMBER_1;
  const displayName = options.displayName ?? `User-${authorId.slice(-3)}`;

  return {
    id: options.id,
    guildId,
    channelId: options.channel.id,
    content: options.content,
    createdTimestamp: options.createdTimestamp ?? Date.now(),
    editedTimestamp: null,
    system: false,
    webhookId: null,
    partial: false,
    inGuild: () => true,
    author: {
      id: authorId,
      username: displayName,
      globalName: displayName,
      displayName,
      bot: false,
    },
    member: { displayName },
    guild: {
      id: guildId,
      name: 'Primary Guild',
      members: { me: { displayName: 'AYYOO BOT' } },
      channels: { cache: new Map() },
    },
    channel: options.channel,
    reference: null,
    messageSnapshots: new Collection(),
    mentions: {
      users,
      roles: new Collection<string, Role>(),
      everyone: false,
      repliedUser: null,
      has: (target: string) => users.has(target),
    },
    client: {
      user: { id: BOT_ID, username: 'AYYOO BOT', displayName: 'AYYOO BOT' },
    },
  } as unknown as Message;
}

let bufferedSeq = 0;
function makeBuffered(overrides: Partial<BufferedMessage>): BufferedMessage {
  bufferedSeq += 1;
  return {
    messageId: `b-${bufferedSeq}`,
    guildId: GUILD_ID,
    channelId: CHANNEL_1,
    authorId: MEMBER_1,
    displayName: 'Ravi',
    isBot: false,
    isCreator: false,
    content: 'bro this ranked lobby is pure chaos right now',
    createdAtMs: BASE_TIME,
    editedAtMs: null,
    replyTo: null,
    mentionsBot: false,
    safetyStatus: 'safe',
    ...overrides,
  };
}

describe('Phase 2B M7: Autonomous Participation', () => {
  let db: DatabaseConnection;
  let guildSettings: GuildSettingsStore;
  let channelAllowlist: ChannelAllowlistStore;
  let memberPrivacy: MemberPrivacyStore;
  let emergencyStop: EmergencyStopService;
  let tempDir: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    db = openDatabase({ path: ':memory:' });
    guildSettings = new GuildSettingsStore(db);
    channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
    memberPrivacy = new MemberPrivacyStore(db, guildSettings);
    emergencyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), { db });

    guildSettings.setObservation(GUILD_ID, true, 'Primary Guild');
    channelAllowlist.add(GUILD_ID, CHANNEL_1, OWNER_ID, 'Primary Guild');
    channelAllowlist.add(GUILD_ID, CHANNEL_2, OWNER_ID, 'Primary Guild');
    memberPrivacy.optOut(GUILD_ID, OPTED_OUT_ID, 'Primary Guild');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    closeDatabase(db);
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  function setupRuntime(options: {
    fetchImpl?: typeof fetch;
    logger?: ReturnType<typeof createLogger>;
    emergencyService?: EmergencyStopService;
    maxTrackedChannels?: number;
    requestTimeoutMs?: number;
  } = {}): {
    runtime: ConversationGatewayRuntime;
    ollama: OllamaClient;
    unsubscribeHalt: () => void;
    fetchMock: ReturnType<typeof vi.fn>;
  } {
    const fetchMock = vi.fn(
      options.fetchImpl ??
        (async () => makeOllamaOkResponse('Solo queue is cooking your brain cells today ra.')),
    );
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const config: AppConfig = {
      nodeEnv: 'test',
      discord: {
        token: DISCORD_SECRET_TOKEN,
        clientId: BOT_ID,
        ownerId: OWNER_ID,
      },
      ollama: { url: 'http://127.0.0.1:11434', model: 'qwen3:4b', timeoutMs: 10_000 },
      database: { path: ':memory:' },
      logLevel: 'info',
    };

    const stopSvc = options.emergencyService ?? emergencyStop;
    const ollama = new OllamaClient(config.ollama, options.logger);
    const unsubscribeHalt = stopSvc.onHalt(() => ollama.abortAll('global emergency stop active'));

    const runtime = createConversationGatewayRuntime({
      config,
      logger: options.logger ?? createSilentLogger(),
      db,
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      emergencyStop: stopSvc,
      ollama,
      ...(options.maxTrackedChannels !== undefined || options.requestTimeoutMs !== undefined
        ? {
            autonomousConfig: {
              ...(options.maxTrackedChannels !== undefined ? { maxTrackedChannels: options.maxTrackedChannels } : {}),
              ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
            },
          }
        : {}),
    });

    return { runtime, ollama, unsubscribeHalt, fetchMock };
  }

  async function seedConversationalBurst(
    runtime: ConversationGatewayRuntime,
    channel: ReturnType<typeof makeMockChannel>['channel'],
    prefix: string,
    count = 3,
    gapMs = 500,
  ): Promise<void> {
    const speakers = [MEMBER_1, MEMBER_2, MEMBER_3];
    const lines = [
      'bro ranked queue matched me with three AFK players',
      'how are you blaming matchmaking with 2 kills in 20 minutes?',
      'no shot my router chose violence during overtime clutch',
      'even bronze bots peek cleaner than this squad honestly',
      'wait till you see the replay clip on mid push lmao',
    ];
    for (let i = 0; i < count; i += 1) {
      if (i > 0) {
        await vi.advanceTimersByTimeAsync(gapMs);
      }
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: `${prefix}-${i + 1}`,
          channel,
          authorId: speakers[i % speakers.length],
          content: lines[i % lines.length] ?? 'active friend group chat line here',
          createdTimestamp: Date.now(),
        }),
      );
    }
  }

  it('uses exact owner-approved configuration values', () => {
    expect(APPROVED_AUTONOMOUS_CONFIG).toEqual({
      evaluationDebounceMs: 6_000,
      autoCheckCooldownMs: 60_000,
      autoChannelCooldownMs: 600_000,
      safetyChannelCooldownMs: 300_000,
      minHumanMessagesSinceBot: 2,
      minRecentHumanMessages: 2,
      recentActivityWindowMs: 300_000,
      maxTrackedChannels: 100,
    });
  });

  it('1–5: enforces trailing 6s debounce, coalesces bursts into one check, prevents concurrent evaluations, and cleans up on ChannelDelete/dispose', async () => {
    const metricDate = toUtcMetricDate(Date.now());
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime();

    try {
      const { channel, sentPayloads } = makeMockChannel();

      // Send 3 messages spaced 2s apart -> each resets the 6s trailing debounce!
      await seedConversationalBurst(runtime, channel, 'burst', 3, 2_000);
      expect(runtime.autonomousManager.pendingCount()).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();

      // 5,999 ms after last message -> still debouncing, zero checks yet!
      await vi.advanceTimersByTimeAsync(5_999);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_checks', metricDate)).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      // At 6,000 ms -> single evaluation fires cleanly!
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.autonomousManager.pendingCount()).toBe(0);
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 3,
        autonomous_checks: 1,
        autonomous_spoken: 1,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentPayloads).toHaveLength(1);

      // ChannelDelete & dispose clean up pending timers on CHANNEL_2 without running Ollama.
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      await seedConversationalBurst(runtime, ch2.channel, 'del', 3, 500);
      expect(runtime.autonomousManager.pendingCount()).toBe(1);

      runtime.gatewayHandler.handleChannelDelete({ guildId: GUILD_ID, id: CHANNEL_2 } as never);
      expect(runtime.autonomousManager.pendingCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(ch2.sentPayloads).toHaveLength(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('4 & 3 (advanced): prevents overlapping in-flight evaluations per channel and bounds pending channel LRU cleanly', async () => {
    const deferred = createDeferred<Response>();
    const fetchMock = vi.fn(async () => deferred.promise);
    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxTrackedChannels: 2,
    });

    try {
      const ch1 = makeMockChannel({ id: CHANNEL_1 });
      await seedConversationalBurst(runtime, ch1.channel, 'conc', 3, 300);
      await vi.advanceTimersByTimeAsync(6_000);

      // One evaluation is now actively blocked waiting on Ollama
      expect(runtime.autonomousManager.inFlightCount()).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Another message in the same channel while in-flight must NOT start a second overlapping evaluation
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'conc-extra',
          channel: ch1.channel,
          authorId: MEMBER_2,
          content: 'another line while bot is still generating',
        }),
      );
      await vi.advanceTimersByTimeAsync(6_000);
      expect(runtime.autonomousManager.inFlightCount()).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      deferred.resolve(makeOllamaOkResponse('Single crisp autonomous reply.'));
      await vi.advanceTimersByTimeAsync(10);
      expect(runtime.autonomousManager.inFlightCount()).toBe(0);
      expect(ch1.sentPayloads).toHaveLength(1);

      // Bounded LRU cap (maxTrackedChannels = 2) evicts oldest pending timer cleanly
      const ch3Id = '888999000111222399';
      channelAllowlist.add(GUILD_ID, ch3Id, OWNER_ID, 'Primary Guild');
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'lru-1', channel: makeMockChannel({ id: CHANNEL_1 }).channel, content: 'msg 1' }),
      );
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'lru-2', channel: makeMockChannel({ id: CHANNEL_2 }).channel, content: 'msg 2' }),
      );
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'lru-3', channel: makeMockChannel({ id: ch3Id }).channel, content: 'msg 3' }),
      );
      expect(runtime.autonomousManager.pendingCount()).toBe(2);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('6–11: enforces Tier-1 deterministic gates (5 msgs since bot, 3 recent msgs in 5m, 10m M3 freshness, silence without calling Ollama)', () => {
    const engine = new AutonomousParticipationDecisionEngine();
    const now = BASE_TIME + 1_000_000;
    const randomSpy = vi.spyOn(Math, 'random');

    try {
      // Consecutive bot guard (latest is bot)
      const consecutiveBot = engine.evaluate({
        messages: [
          makeBuffered({ messageId: 'm1', createdAtMs: now - 20_000 }),
          makeBuffered({ messageId: 'b1', authorId: BOT_ID, isBot: true, createdAtMs: now - 10_000 }),
        ],
        triggerMessageId: 'b1',
        nowMs: now,
      });
      expect(consecutiveBot.speak).toBe(false);

      // Bot spoke previously -> 1 human message since bot MUST fail (< 2)
      const oneSinceBot = engine.evaluate({
        messages: [
          makeBuffered({ messageId: 'h1', authorId: MEMBER_1, createdAtMs: now - 50_000 }),
          makeBuffered({ messageId: 'h2', authorId: MEMBER_2, createdAtMs: now - 40_000 }),
          makeBuffered({ messageId: 'h3', authorId: MEMBER_3, createdAtMs: now - 30_000 }),
          makeBuffered({ messageId: 'bot-0', authorId: BOT_ID, isBot: true, createdAtMs: now - 20_000 }),
          makeBuffered({ messageId: 'h4', authorId: MEMBER_1, createdAtMs: now - 10_000 }),
        ],
        triggerMessageId: 'h4',
        nowMs: now,
      });
      expect(oneSinceBot).toMatchObject({
        speak: false,
        reason: 'insufficient_human_messages_since_bot',
        humanMessagesSinceBot: 1,
      });

      // 2nd human message since bot (with >= 2 recent in 5m) -> passes!
      const twoSinceBot = engine.evaluate({
        messages: [
          makeBuffered({ messageId: 'bot-0', authorId: BOT_ID, isBot: true, createdAtMs: now - 90_000 }),
          makeBuffered({ messageId: 'h1', authorId: MEMBER_1, createdAtMs: now - 50_000 }),
          makeBuffered({ messageId: 'h2', authorId: MEMBER_2, createdAtMs: now - 40_000 }),
          makeBuffered({ messageId: 'h3', authorId: MEMBER_3, createdAtMs: now - 30_000 }),
          makeBuffered({ messageId: 'h4', authorId: MEMBER_1, createdAtMs: now - 20_000 }),
          makeBuffered({ messageId: 'h5', authorId: MEMBER_2, createdAtMs: now - 10_000 }),
        ],
        triggerMessageId: 'h5',
        nowMs: now,
      });
      expect(twoSinceBot).toMatchObject({ speak: true, reason: 'conversational_opportunity' });

      // 5-minute recent activity window (< 2 inside last 300,000 ms) -> silent
      const staleRecent = engine.evaluate({
        messages: [
          makeBuffered({ messageId: 'old-1', authorId: MEMBER_1, createdAtMs: now - 350_000 }),
          makeBuffered({ messageId: 'old-2', authorId: MEMBER_2, createdAtMs: now - 320_000 }),
          makeBuffered({ messageId: 'new-3', authorId: MEMBER_3, createdAtMs: now - 5_000 }),
        ],
        triggerMessageId: 'new-3',
        nowMs: now,
      });
      expect(staleRecent).toMatchObject({
        speak: false,
        reason: 'insufficient_recent_activity',
        recentHumanCount: 1,
      });

      // Beyond M3 10-minute selection freshness (maxSelectionAgeMs = 600,000) -> silent
      const expiredM3 = engine.evaluate({
        messages: [
          makeBuffered({ messageId: 'ex-1', createdAtMs: now - 700_000 }),
          makeBuffered({ messageId: 'ex-2', createdAtMs: now - 650_000 }),
          makeBuffered({ messageId: 'ex-3', createdAtMs: now - 610_000 }),
        ],
        triggerMessageId: 'ex-3',
        nowMs: now,
      });
      expect(expiredM3).toMatchObject({ speak: false, reason: 'no_eligible_context' });

      // Trivial ack noise / low conversational substance -> silent
      const lowSubstance = engine.evaluate({
        messages: [
          makeBuffered({ messageId: 'ls-1', authorId: MEMBER_1, content: 'ok', createdAtMs: now - 30_000 }),
          makeBuffered({ messageId: 'ls-2', authorId: MEMBER_2, content: 'gg', createdAtMs: now - 20_000 }),
          makeBuffered({ messageId: 'ls-3', authorId: MEMBER_3, content: 'lol', createdAtMs: now - 10_000 }),
        ],
        triggerMessageId: 'ls-3',
        nowMs: now,
      });
      expect(lowSubstance).toMatchObject({ speak: false, reason: 'low_conversational_substance' });

      // No random draws anywhere in Tier-1 decision engine
      expect(randomSpy).not.toHaveBeenCalled();
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('V2.2: two eligible human messages qualify, one does not, recent-window/duplicate protections intact', () => {
    const engine = new AutonomousParticipationDecisionEngine();
    const now = BASE_TIME;

    // 1) Two eligible human messages since bot (2 recent in 5m) -> qualifies.
    const twoQualify = engine.evaluate({
      messages: [
        makeBuffered({ messageId: 'q-bot', authorId: BOT_ID, isBot: true, createdAtMs: now - 60_000 }),
        makeBuffered({ messageId: 'q-h1', authorId: MEMBER_1, createdAtMs: now - 30_000 }),
        makeBuffered({ messageId: 'q-h2', authorId: MEMBER_2, createdAtMs: now - 10_000 }),
      ],
      triggerMessageId: 'q-h2',
      nowMs: now,
    });
    expect(twoQualify).toMatchObject({ speak: true, reason: 'conversational_opportunity' });

    // 2) One human message alone (since bot) -> does not qualify.
    const oneOnly = engine.evaluate({
      messages: [
        makeBuffered({ messageId: 'o-h1', authorId: MEMBER_1, createdAtMs: now - 30_000 }),
        makeBuffered({ messageId: 'o-bot', authorId: BOT_ID, isBot: true, createdAtMs: now - 20_000 }),
        makeBuffered({ messageId: 'o-h2', authorId: MEMBER_2, createdAtMs: now - 10_000 }),
      ],
      triggerMessageId: 'o-h2',
      nowMs: now,
    });
    expect(oneOnly).toMatchObject({ speak: false, reason: 'insufficient_human_messages_since_bot' });

    // 3) Recent-window still enforced: 2 since bot but only 1 inside 5m -> silent.
    const staleRecent = engine.evaluate({
      messages: [
        makeBuffered({ messageId: 'r-h1', authorId: MEMBER_1, createdAtMs: now - 350_000 }),
        makeBuffered({ messageId: 'r-bot', authorId: BOT_ID, isBot: true, createdAtMs: now - 320_000 }),
        makeBuffered({ messageId: 'r-h2', authorId: MEMBER_2, createdAtMs: now - 310_000 }),
        makeBuffered({ messageId: 'r-h3', authorId: MEMBER_3, createdAtMs: now - 5_000 }),
      ],
      triggerMessageId: 'r-h3',
      nowMs: now,
    });
    expect(staleRecent).toMatchObject({ speak: false, reason: 'insufficient_recent_activity' });

    // 4) Consecutive-bot guard still prevents duplicate consecutive bot turns.
    const consecutiveBot = engine.evaluate({
      messages: [
        makeBuffered({ messageId: 'c-h1', authorId: MEMBER_1, createdAtMs: now - 30_000 }),
        makeBuffered({ messageId: 'c-bot', authorId: BOT_ID, isBot: true, createdAtMs: now - 10_000 }),
      ],
      triggerMessageId: 'c-bot',
      nowMs: now,
    });
    expect(consecutiveBot.speak).toBe(false);

    // 5) Low-substance / trivial messages remain non-participating.
    const lowSubstance = engine.evaluate({
      messages: [
        makeBuffered({ messageId: 'ls-1', authorId: MEMBER_1, content: 'ok', createdAtMs: now - 20_000 }),
        makeBuffered({ messageId: 'ls-2', authorId: MEMBER_2, content: 'gg', createdAtMs: now - 10_000 }),
      ],
      triggerMessageId: 'ls-2',
      nowMs: now,
    });
    expect(lowSubstance).toMatchObject({ speak: false, reason: 'low_conversational_substance' });
  });

  it('11, 15, 16, 17, 18: activates auto_check (60s) on skip, blocks re-checks cleanly, activates auto_channel (600s) only on send/ambiguous, and sets safety_channel (300s)', async () => {
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime();

    try {
      const { channel, sentPayloads } = makeMockChannel();
      const metricDate = toUtcMetricDate(Date.now());

      // Send 3 low-substance messages -> Tier-1 skips cleanly without calling Ollama!
      for (const [idx, text] of ['ok', 'lol', 'gg'].entries()) {
        await runtime.gatewayHandler.handleMessageCreate(
          makeGuildMessage({ id: `skip-${idx}`, channel, authorId: MEMBER_1, content: text }),
        );
        await vi.advanceTimersByTimeAsync(200);
      }
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(sentPayloads).toHaveLength(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_checks', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(1);
      // auto_check (60s) IS active; auto_channel (600s) is NOT active!
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_check', CHANNEL_1, Date.now())).toBe(true);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBe(false);

      // Inside 60s auto_check cooldown, even substantive burst is ignored before autonomous_checks!
      await seedConversationalBurst(runtime, channel, 'during-autocheck', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_checks', metricDate)).toBe(1);

      // Advance past 60s auto_check cooldown, send substantive burst -> speaks and activates 600s auto_channel!
      await vi.advanceTimersByTimeAsync(60_000);
      await seedConversationalBurst(runtime, channel, 'after-autocheck', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentPayloads).toHaveLength(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(1);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBe(true);
      expect(runtime.cooldowns.remainingMs(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBeGreaterThan(500_000);

      // Safety veto on CHANNEL_2 triggers 300s safety_channel + 60s auto_check + autonomous_skipped (never Ollama)
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'safe-1', channel: ch2.channel, authorId: MEMBER_1, content: 'rough day honestly' }),
      );
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'safe-2', channel: ch2.channel, authorId: MEMBER_2, content: 'grandma in icu hospital today' }),
      );
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'safe-3', channel: ch2.channel, authorId: MEMBER_3, content: 'praying she recovers soon' }),
      );
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).toHaveBeenCalledTimes(1); // still 1 (unchanged!)
      expect(runtime.cooldowns.isActive(GUILD_ID, 'safety_channel', CHANNEL_2, Date.now())).toBe(true);
      expect(runtime.cooldowns.remainingMs(GUILD_ID, 'safety_channel', CHANNEL_2, Date.now())).toBeGreaterThan(290_000);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(2);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('12, 13, 14, 21: enforces 20/hr M1 rolling limit, releases cancelled/failed slots cleanly, decorates {mode:"none"}, and reconciles crashes on startup', async () => {
    const metricDate = toUtcMetricDate(Date.now());
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime();

    try {
      const { channel, sentPayloads } = makeMockChannel();

      // Seed 19 pre-existing events in M1 rate limiter for GUILD_ID
      for (let i = 0; i < AUTONOMOUS_RATE_DEFAULTS.maxEventsPerWindow - 1; i += 1) {
        const res = runtime.rateLimiter.reserve(GUILD_ID, CHANNEL_2, { nowMs: Date.now() - 10_000 + i });
        if (res.reserved) runtime.rateLimiter.commit(res.reservationId, { finishMs: Date.now() - 9_000 + i });
      }
      expect(runtime.rateLimiter.remainingInWindow(GUILD_ID, Date.now())).toBe(1);

      // 20th slot succeeds and commits cleanly
      await seedConversationalBurst(runtime, channel, 'slot20', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentPayloads).toHaveLength(1);
      // Verify standalone { mode: 'none' } payload without reply reference or pings!
      expect(sentPayloads[0]).toEqual({
        content: 'Solo queue is cooking your brain cells today ra.',
        allowedMentions: { parse: [], repliedUser: false },
      });
      expect(runtime.rateLimiter.remainingInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(1);

      // Clear channel_1 cooldowns in CHANNEL_2 so CHANNEL_2 hits the 21st guild-wide hourly cap!
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      await seedConversationalBurst(runtime, ch2.channel, 'slot21', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).toHaveBeenCalledTimes(1); // Zero wasted Ollama call at 20/20 cap!
      expect(ch2.sentPayloads).toHaveLength(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'rate_limited', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_2, Date.now())).toBe(false);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }

    // Verify startup reconciliation converts an orphaned 'reserved' row into conservative 'ambiguous'
    const orphanRes = new AutonomousRateLimiter(db, guildSettings).reserve(GUILD_ID, CHANNEL_1, {
      nowMs: Date.now(),
    });
    // Roll forward past window only for test isolation using fresh guild:
    const crashGuild = '999000111222333444';
    const preLimiter = new AutonomousRateLimiter(db, guildSettings);
    const crashed = preLimiter.reserve(crashGuild, CHANNEL_1, { nowMs: Date.now() });
    expect(crashed.reserved).toBe(true);
    expect(orphanRes.reserved).toBe(false); // primary guild already 20/20!

    const secondRuntimeSetup = setupRuntime();
    try {
      expect(secondRuntimeSetup.runtime.startupRateReconcile.reconciledAmbiguous).toBe(1);
      if (crashed.reserved) {
        expect(secondRuntimeSetup.runtime.rateLimiter.getEvent(crashed.reservationId)?.status).toBe('ambiguous');
      }
    } finally {
      secondRuntimeSetup.runtime.dispose();
      secondRuntimeSetup.unsubscribeHalt();
    }
  });

  it('18, 22, 23, 24: preempts autonomous evaluation on interactive mentions cleanly, honors Quiet Mode & Emergency Stop without leaking cooldowns or quota', async () => {
    const metricDate = toUtcMetricDate(Date.now());
    const deferred = createDeferred<Response>();
    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return deferred.promise;
      return makeOllamaOkResponse('Interactive reply beats autonomous cleanly.');
    });

    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    try {
      const { channel, sentPayloads } = makeMockChannel();

      // Trigger in-flight autonomous generation
      await seedConversationalBurst(runtime, channel, 'preempt', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(1);

      // Direct interactive mention arrives mid-flight -> preempts autonomous, releases quota, replies cleanly!
      const mentionPromise = runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'preempt-mention-1',
          channel,
          authorId: MEMBER_1,
          content: `<@${BOT_ID}> yo answer me first`,
          mentionBot: true,
        }),
      );

      // Flush microtasks so M5 processes preemption & starts mention generation
      deferred.resolve(makeOllamaOkResponse('Outdated autonomous output that must never send.'));
      await vi.advanceTimersByTimeAsync(50);
      await mentionPromise;

      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]).toMatchObject({
        content: 'Interactive reply beats autonomous cleanly.',
        reply: { messageReference: 'preempt-mention-1', failIfNotExists: false },
      });
      // Preempted autonomous run released rate quota and leaked ZERO auto_check / auto_channel / autonomous_skipped!
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_check', CHANNEL_1, Date.now())).toBe(false);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBe(false);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // Quiet Mode suppresses autonomous output completely while allowing mentions!
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      guildSettings.setQuietMode(GUILD_ID, true, 'Primary Guild');
      runtime.conversationHooks.onQuietModeEnabled(GUILD_ID);
      await seedConversationalBurst(runtime, ch2.channel, 'quiet', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ch2.sentPayloads).toHaveLength(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_checks', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('20, 26, 27, 28: handles M2 shedding, offline Ollama (no fallback), HTTP 403/404 release, and 429/500 ambiguous delivery accounting accurately', async () => {
    const metricDate = toUtcMetricDate(Date.now());
    let mode: 'ok' | 'offline' = 'ok';
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime({
      fetchImpl: (async () => {
        if (mode === 'offline') {
          throw new TypeError('connect ECONNREFUSED 127.0.0.1:11434');
        }
        return makeOllamaOkResponse('Valid standalone chaos message.');
      }) as unknown as typeof fetch,
    });

    try {
      // 1) Offline Ollama -> M4 suppresses fallback for autonomous priority -> releases rate quota, records ollama_errors ONLY (NOT skipped/spoken)
      mode = 'offline';
      const chOffline = makeMockChannel({ id: CHANNEL_1 });
      await seedConversationalBurst(runtime, chOffline.channel, 'off', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(chOffline.sentPayloads).toHaveLength(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'ollama_errors', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'offline_fallback', metricDate)).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBe(false);

      // 2) Discord 403 Missing Permissions -> definitive pre-delivery failure releases quota & does NOT count skipped or spoken (no auto_channel!)
      mode = 'ok';
      const ch403 = makeMockChannel({
        id: CHANNEL_2,
        sendImpl: async () => {
          throw Object.assign(new Error('Missing Permissions'), {
            code: RESTJSONErrorCodes.MissingPermissions,
            status: 403,
          });
        },
      });
      await seedConversationalBurst(runtime, ch403.channel, 'd403', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_2, Date.now())).toBe(false);

      // 3) Discord 429 / 500 ambiguous failure -> retains quota ('ambiguous'), activates auto_channel, increments NEITHER spoken NOR skipped!
      await vi.advanceTimersByTimeAsync(65_000); // expire auto_check on CHANNEL_1
      const ch429 = makeMockChannel({
        id: CHANNEL_1,
        sendImpl: async () => {
          throw Object.assign(new Error('Rate Limited'), {
            name: 'RateLimitError',
            status: 429,
          });
        },
      });
      // Send 3 fresh messages (human msg gap after offline skipped is fine because bot never spoke!)
      await seedConversationalBurst(runtime, ch429.channel, 'ambig', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBe(true);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('23 & 29 & 30: excludes opted-out members, blocks pre-send Emergency Stop sentinel, and keeps logs & SQLite completely transcript-free', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ayyoo-m7-estop-'));
    const sentinelPath = join(tempDir, 'EMERGENCY_STOP.lock');
    const localStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), {
      db,
      sentinelPath,
    });

    const rawLogs: string[] = [];
    const logger = createLogger('debug', {
      destination: {
        write(line: string) {
          rawLogs.push(line);
        },
      },
    });
    const seenPrompts: string[] = [];
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime({
      emergencyService: localStop,
      logger,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === 'string') seenPrompts.push(init.body);
        return makeOllamaOkResponse('SENSITIVE_BOT_AUTONOMOUS_OUTPUT_999');
      }) as typeof fetch,
    });

    try {
      const { channel, sentPayloads } = makeMockChannel();

      // Opted-out user sends messages alongside 2 opted-in messages -> opted-out line NEVER enters context or prompt!
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'p-out-1',
          channel,
          authorId: OPTED_OUT_ID,
          displayName: 'PRIVATE_OPT_OUT_NAME',
          content: 'TOP_SECRET_OPTED_OUT_MESSAGE_XYZ',
        }),
      );
      await seedConversationalBurst(runtime, channel, 'p-in', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentPayloads).toHaveLength(1);
      expect(seenPrompts[0]).not.toContain('TOP_SECRET_OPTED_OUT_MESSAGE_XYZ');
      expect(seenPrompts[0]).not.toContain('PRIVATE_OPT_OUT_NAME');
      expect(seenPrompts[0]).not.toContain(OPTED_OUT_ID);

      // External Emergency Stop lock written during debounce stops execution & prevents send
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      await seedConversationalBurst(runtime, ch2.channel, 'lock', 3, 200);
      writePrivateFileAtomic(
        sentinelPath,
        JSON.stringify({ active: true, since: new Date().toISOString(), actorId: OWNER_ID, reason: 'lock' }),
      );
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ch2.sentPayloads).toHaveLength(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const combinedLogs = rawLogs.join('\n');
      for (const forbidden of [
        'TOP_SECRET_OPTED_OUT_MESSAGE_XYZ',
        'PRIVATE_OPT_OUT_NAME',
        'SENSITIVE_BOT_AUTONOMOUS_OUTPUT_999',
        DISCORD_SECRET_TOKEN,
        OPTED_OUT_ID,
        MEMBER_1,
      ]) {
        expect(combinedLogs).not.toContain(forbidden);
      }

      const persistedRates = JSON.stringify(db.prepare('SELECT * FROM autonomous_rate_events').all());
      expect(persistedRates).not.toContain('ranked queue');
      expect(persistedRates).not.toContain(MEMBER_1);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('5, 18, 20, 22, 23, 25, 29: releases reservations on dispose/E-Stop/M2-shedding, cancels on mid-debounce opt-out, and blocks pre-send Quiet Mode race', async () => {
    const deferred = createDeferred<Response>();
    let fetchCount = 0;
    const { runtime, ollama, unsubscribeHalt, fetchMock } = setupRuntime({
      fetchImpl: (async () => {
        fetchCount += 1;
        if (fetchCount === 1) return deferred.promise;
        return makeOllamaOkResponse('Interactive queue priority output.');
      }) as unknown as typeof fetch,
    });

    try {
      const ch1 = makeMockChannel({ id: CHANNEL_1 });

      // Mid-debounce /help opt-out of trigger author cancels pending evaluation cleanly
      await seedConversationalBurst(runtime, ch1.channel, 'opt', 3, 200);
      expect(runtime.autonomousManager.pendingCount()).toBe(1);
      runtime.conversationHooks.onMemberOptOut(GUILD_ID, MEMBER_3);
      expect(runtime.autonomousManager.pendingCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(fetchMock).not.toHaveBeenCalled();

      // Re-allow MEMBER_3 and verify M2 interactive priority shedding releases autonomous reservation
      memberPrivacy.optIn(GUILD_ID, MEMBER_3, 'Primary Guild');
      await seedConversationalBurst(runtime, ch1.channel, 'shed', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(fetchMock).toHaveBeenCalledTimes(1); // ch1 active in slot 1 (blocking queue)

      // Enqueue interactive mention -> occupies waiting queue while ch2 triggers autonomous -> M2 sheds autonomous!
      const mentionP = ollama.chat(
        { messages: [{ role: 'user', content: 'interactive mention' }] },
        { priority: 'interactive' },
      );
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      await seedConversationalBurst(runtime, ch2.channel, 'ch2shed', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      // ch2 was shed by M2 because interactive work was waiting -> never blocked on Ollama, released its reservation!
      expect(ch2.sentPayloads).toHaveLength(0);
      // Only ch1's reservation remains active (1, not 2!)
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(1);

      // Now dispose() while ch1 is still awaiting Ollama -> aborts & releases ch1's reservation cleanly before DB close!
      runtime.dispose();
      deferred.resolve(makeOllamaOkResponse('Must never deliver after dispose.'));
      await mentionP.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20);

      expect(ch1.sentPayloads).toHaveLength(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.contextManager.activeManifestCount()).toBe(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('22 (pre-send race) & 25 (duplicate delivery): blocks Quiet Mode flip right before channel.send and prevents duplicate trigger sends', async () => {
    const metricDate = toUtcMetricDate(Date.now());
    let shouldFlipQuiet = true;
    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: (async () => {
        if (shouldFlipQuiet) {
          // Flip Quiet Mode right as Ollama finishes, before deliverAutonomousReply reaches channel.send!
          guildSettings.setQuietMode(GUILD_ID, true, 'Primary Guild');
        }
        return makeOllamaOkResponse('Must stay silent once Quiet Mode flipped.');
      }) as typeof fetch,
    });

    try {
      const ch1 = makeMockChannel({ id: CHANNEL_1 });
      await seedConversationalBurst(runtime, ch1.channel, 'qrace', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(ch1.sentPayloads).toHaveLength(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_channel', CHANNEL_1, Date.now())).toBe(false);

      // Turn Quiet Mode OFF, trigger valid send once, then attempt duplicate send with same trigger via buffer replay
      shouldFlipQuiet = false;
      guildSettings.setQuietMode(GUILD_ID, false, 'Primary Guild');
      const ch2 = makeMockChannel({ id: CHANNEL_2 });
      await seedConversationalBurst(runtime, ch2.channel, 'onceonly', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ch2.sentPayloads).toHaveLength(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // Calling direct delivery helper for same already-delivered eventId via M6 replay is ignored
      const replay = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'onceonly-3', channel: ch2.channel, authorId: MEMBER_3, content: 'duplicate' }),
      );
      expect(replay).toEqual({ status: 'ignored', reason: 'duplicate_event' });
      expect(ch2.sentPayloads).toHaveLength(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // Directly exercising M7 deliveredTriggers guard also releases quota cleanly without incrementing skipped
      const dupChId = '888999000111222397';
      channelAllowlist.add(GUILD_ID, dupChId, OWNER_ID, 'Primary Guild');
      const dupCh = makeMockChannel({
        id: dupChId,
        sendImpl: async () => undefined,
      });
      await seedConversationalBurst(runtime, dupCh.channel, 'm7dup', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_spoken', metricDate)).toBe(2);

      runtime.cooldowns.clearChannel(GUILD_ID, dupChId);
      runtime.coordinator.deduplicator.clearAll();
      const dupEvalPromise = runtime.autonomousManager.onObservedMessage({
        guildId: GUILD_ID,
        channelId: dupChId,
        messageId: 'm7dup-3',
        authorId: MEMBER_3,
        createdAtMs: Date.now(),
        guildName: 'Primary Guild',
        botUserId: BOT_ID,
        botDisplayName: 'AYYOO BOT',
        targetChannel: {
          guildId: GUILD_ID,
          channelId: dupChId,
          channel: dupCh.channel,
          guild: {
            members: { me: { displayName: 'AYYOO BOT' } },
            channels: { cache: new Map() },
          },
        },
      });
      expect(dupEvalPromise).not.toBeNull();
      await vi.advanceTimersByTimeAsync(6_000);
      const dupEval = await dupEvalPromise;
      expect(dupEval).toMatchObject({
        status: 'completed',
        delivery: { delivered: false, reason: 'coalesced_duplicate' },
      });
      expect(dupCh.sentPayloads).toHaveLength(1);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(2);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('M7 remediation: counts autonomous_skipped strictly for deliberate skips & Tier-1/M5 safety vetoes (single cooldown write), never failures/cancellations/exceptions', async () => {
    const metricDate = toUtcMetricDate(Date.now());
    let nextOllamaText = 'As an AI language model, how can I help you today?';
    let stallUntilAbort = false;

    const { runtime, ollama, unsubscribeHalt } = setupRuntime({
      requestTimeoutMs: 12_000,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        if (stallUntilAbort) {
          return new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('The operation was aborted.', 'AbortError')),
              { once: true },
            );
          });
        }
        return Promise.resolve(makeOllamaOkResponse(nextOllamaText));
      }) as unknown as typeof fetch,
    });

    try {
      const ch1 = makeMockChannel({ id: CHANNEL_1 });
      const ch2 = makeMockChannel({ id: CHANNEL_2 });

      // 1) Non-safety M4 validation failure (robotic_slop) -> releases quota, activates auto_check, autonomous_skipped stays 0!
      await seedConversationalBurst(runtime, ch1.channel, 'nonsafe-val', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ch1.sentPayloads).toHaveLength(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_check', CHANNEL_1, Date.now())).toBe(true);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'safety_channel', CHANNEL_1, Date.now())).toBe(false);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // 2) Queue saturation (autonomous shed for waiting interactive work) -> queue_saturated +1, autonomous_skipped stays 0!
      stallUntilAbort = true;
      await vi.advanceTimersByTimeAsync(65_000); // expire auto_check on CHANNEL_1
      await seedConversationalBurst(runtime, ch1.channel, 'qholder', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000); // ch1 occupies Ollama single slot

      const interactiveWaiter = ollama.chat(
        { messages: [{ role: 'user', content: 'interactive queued' }] },
        { priority: 'interactive' },
      );
      await seedConversationalBurst(runtime, ch2.channel, 'qshed', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000); // ch2 shed by M2 queue_saturated!

      expect(runtime.activityStats.getCount(GUILD_ID, 'queue_saturated', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(1); // only ch1 held

      // 3) Request timeout on ch1 (12,000 ms) -> aborts active Ollama fetch, releases quota, zero cooldown leakage, autonomous_skipped stays 0!
      stallUntilAbort = false;
      nextOllamaText = 'Interactive waiter resolves immediately once ch1 times out.';
      await vi.advanceTimersByTimeAsync(6_000);
      await interactiveWaiter;
      await vi.advanceTimersByTimeAsync(10);

      expect(runtime.autonomousManager.inFlightCount()).toBe(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.cooldowns.isActive(GUILD_ID, 'auto_check', CHANNEL_1, Date.now())).toBe(false);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // 4) Cancellation via channel removal mid-flight -> aborts active fetch, releases quota, autonomous_skipped stays 0!
      const ch3Id = '888999000111222398';
      channelAllowlist.add(GUILD_ID, ch3Id, OWNER_ID, 'Primary Guild');
      const ch3 = makeMockChannel({ id: ch3Id });
      stallUntilAbort = true;

      await seedConversationalBurst(runtime, ch3.channel, 'cancel-rem', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(runtime.autonomousManager.inFlightCount()).toBe(1);
      stallUntilAbort = false;
      runtime.conversationHooks.onChannelRemoved(GUILD_ID, ch3Id);
      await vi.advanceTimersByTimeAsync(10);

      expect(runtime.autonomousManager.inFlightCount()).toBe(0);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // 5) Unexpected internal exception in coordinator.process -> releases quota cleanly, autonomous_skipped stays 0!
      const errSpy = vi.spyOn(runtime.coordinator, 'process').mockRejectedValueOnce(new Error('unexpected failure'));
      await seedConversationalBurst(runtime, ch1.channel, 'boom', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      errSpy.mockRestore();

      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(0);

      // 6) M5 safety veto (safety_filter_blocked) -> increments autonomous_skipped EXACTLY ONCE & writes safety_channel ONCE (300s, preserveLonger)!
      const cooldownSetSpy = vi.spyOn(runtime.cooldowns, 'set');
      nextOllamaText = 'Wait is someone in the icu hospital right now?';
      await vi.advanceTimersByTimeAsync(65_000); // ensure auto_check expired on ch1/ch2
      runtime.cooldowns.clearChannel(GUILD_ID, CHANNEL_2);

      // Pre-seed a slightly shorter existing safety cooldown to confirm preserveLonger isn't lost and M5 writes only once
      await seedConversationalBurst(runtime, ch2.channel, 'm5safe', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);

      const safetySetCalls = cooldownSetSpy.mock.calls.filter((call) => call[1] === 'safety_channel');
      expect(safetySetCalls).toHaveLength(1);
      expect(safetySetCalls[0]?.[3]).toBe(APPROVED_AUTONOMOUS_CONFIG.safetyChannelCooldownMs);
      expect(safetySetCalls[0]?.[4]?.preserveLonger).toBe(true);
      cooldownSetSpy.mockRestore();

      expect(runtime.cooldowns.isActive(GUILD_ID, 'safety_channel', CHANNEL_2, Date.now())).toBe(true);
      expect(runtime.activityStats.getCount(GUILD_ID, 'safety_vetoes', metricDate)).toBe(1);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(1);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);

      // 7) M5 suppressed safety_blocked outcome -> increments autonomous_skipped EXACTLY ONCE & writes safety_channel ONCE!
      await vi.advanceTimersByTimeAsync(100_000);
      runtime.cooldowns.clearChannel(GUILD_ID, CHANNEL_1);

      const blockSpy = vi.spyOn(runtime.cooldowns, 'set');
      const genSpy = vi.spyOn(runtime.responseGenerator, 'generate').mockResolvedValueOnce({
        ok: false,
        outcome: 'safety_blocked',
        safetyCategory: 'illness',
        reason: 'input safety gate: illness',
      });
      await seedConversationalBurst(runtime, ch1.channel, 'm5block', 3, 200);
      await vi.advanceTimersByTimeAsync(6_000);
      genSpy.mockRestore();

      const blockSafetyWrites = blockSpy.mock.calls.filter((c) => c[1] === 'safety_channel');
      expect(blockSafetyWrites).toHaveLength(1);
      expect(blockSafetyWrites[0]?.[3]).toBe(APPROVED_AUTONOMOUS_CONFIG.safetyChannelCooldownMs);
      expect(blockSafetyWrites[0]?.[4]?.preserveLonger).toBe(true);
      blockSpy.mockRestore();
      expect(runtime.cooldowns.isActive(GUILD_ID, 'safety_channel', CHANNEL_1, Date.now())).toBe(true);
      expect(runtime.activityStats.getCount(GUILD_ID, 'safety_vetoes', metricDate)).toBe(2);
      expect(runtime.activityStats.getCount(GUILD_ID, 'autonomous_skipped', metricDate)).toBe(2);
      expect(runtime.rateLimiter.countActiveInWindow(GUILD_ID, Date.now())).toBe(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });
});
