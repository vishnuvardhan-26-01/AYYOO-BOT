import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChannelType,
  Collection,
  Events,
  GatewayIntentBits,
  Partials,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from 'discord.js';
import type { Client, Message, PartialMessage, Role, User } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/ai/ollama.js';
import {
  DISCORD_GATEWAY_INTENTS,
  DISCORD_GATEWAY_PARTIALS,
  createConversationGatewayRuntime,
} from '../../src/bot/gateway-message-handler.js';
import type { ConversationGatewayRuntime } from '../../src/bot/gateway-message-handler.js';
import type { AppConfig } from '../../src/config/environment.js';
import { toUtcMetricDate } from '../../src/memory/activity-stats.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import type { DatabaseConnection } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import type { ConversationOutcome } from '../../src/orchestration/types.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createLogger, createSilentLogger } from '../../src/utils/logger.js';
import { writePrivateFileAtomic } from '../../src/utils/secure-file.js';

const BOT_ID = '555666777888999000';
const OWNER_ID = '999888777666555444';
const MEMBER_ID = '111222333444555666';
const OTHER_MEMBER_ID = '222333444555666777';
const OPTED_OUT_ID = '333444555666777888';
const OTHER_BOT_ID = '444555666777888999';
const GUILD_ID = '777888999000111222';
const CHANNEL_ID = '888999000111222333';
const UNALLOWLISTED_CHANNEL_ID = '888999000111222334';
const VOICE_CHANNEL_ID = '888999000111222335';
const THREAD_CHANNEL_ID = '888999000111222336';
const DISCORD_SECRET_TOKEN = 'M6_TEST_DISCORD_TOKEN.abcde.1234567890abcdefghijklmno';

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

interface MockChannelOptions {
  readonly id?: string;
  readonly type?: ChannelType;
  readonly sendImpl?: (payload: unknown) => Promise<unknown>;
  readonly permissions?: { readonly view?: boolean; readonly send?: boolean };
  readonly deleted?: boolean;
  readonly cachedMessages?: Map<string, Message>;
}

function makeDiscordChannel(options: MockChannelOptions = {}) {
  const sentPayloads: unknown[] = [];
  const channelId = options.id ?? CHANNEL_ID;
  const channelType = options.type ?? ChannelType.GuildText;

  const channel = {
    id: channelId,
    guildId: GUILD_ID,
    type: channelType,
    deleted: options.deleted ?? false,
    isDMBased: () => channelType === ChannelType.DM,
    messages: {
      cache: options.cachedMessages ?? new Map<string, Message>(),
    },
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
      return { id: `bot-reply-${sentPayloads.length}`, content: (payload as { content: string }).content };
    }),
  };

  return { channel, sentPayloads };
}

interface MockGuildMessageOptions {
  readonly id?: string;
  readonly guildId?: string | null;
  readonly guildName?: string;
  readonly channel?: ReturnType<typeof makeDiscordChannel>['channel'] | null;
  readonly authorId?: string;
  readonly displayName?: string;
  readonly bot?: boolean;
  readonly system?: boolean;
  readonly webhookId?: string | null;
  readonly partial?: boolean;
  readonly content?: string;
  readonly createdTimestamp?: number;
  readonly editedTimestamp?: number | null;
  readonly mentionedUserIds?: readonly string[];
  readonly mentionEveryone?: boolean;
  readonly mentionedRoleIds?: readonly string[];
  readonly repliedUser?: { readonly id: string; readonly username?: string; readonly bot?: boolean } | null;
  readonly reference?: {
    readonly guildId?: string;
    readonly channelId?: string;
    readonly messageId?: string;
    readonly type?: number;
  } | null;
  readonly snapshotCount?: number;
  readonly clientUserId?: string | null;
  readonly includeRolePingFalsePositive?: boolean;
  readonly guildChannelsCache?: Map<string, unknown>;
}

function makeGuildMessage(options: MockGuildMessageOptions = {}): Message {
  const guildId = options.guildId === undefined ? GUILD_ID : options.guildId;
  const channel = options.channel === undefined ? makeDiscordChannel().channel : options.channel;
  const users = new Collection<string, User>();
  for (const id of options.mentionedUserIds ?? []) {
    users.set(id, { id, username: `user-${id}`, displayName: `User ${id}`, bot: id === BOT_ID } as unknown as User);
  }

  const roles = new Collection<string, Role>();
  for (const roleId of options.mentionedRoleIds ?? []) {
    roles.set(roleId, { id: roleId, name: 'BotRole' } as unknown as Role);
  }

  const snapshots = new Collection<string, unknown>();
  for (let i = 0; i < (options.snapshotCount ?? 0); i += 1) {
    snapshots.set(`snap-${i}`, {});
  }

  const botClientUser =
    options.clientUserId === null
      ? null
      : {
          id: options.clientUserId ?? BOT_ID,
          username: 'AYYOO BOT',
          displayName: 'AYYOO BOT',
        };

  return {
    id: options.id ?? `msg-${Math.random().toString(36).slice(2, 10)}`,
    guildId,
    channelId: channel?.id ?? CHANNEL_ID,
    content: options.content ?? 'hello chat',
    createdTimestamp: options.createdTimestamp ?? 1_700_000_000_000,
    editedTimestamp: options.editedTimestamp ?? null,
    system: options.system ?? false,
    webhookId: options.webhookId ?? null,
    partial: options.partial ?? false,
    inGuild: () => Boolean(guildId),
    author: {
      id: options.authorId ?? MEMBER_ID,
      username: options.displayName ?? 'Ravi',
      globalName: options.displayName ?? 'Ravi',
      displayName: options.displayName ?? 'Ravi',
      bot: options.bot ?? false,
    },
    member: {
      displayName: options.displayName ?? 'Ravi',
    },
    guild: guildId
      ? {
          id: guildId,
          name: options.guildName ?? 'Primary Guild',
          members: { me: { displayName: 'AYYOO BOT' } },
          channels: { cache: options.guildChannelsCache ?? new Map() },
        }
      : null,
    channel,
    reference: options.reference ?? null,
    messageSnapshots: snapshots,
    mentions: {
      users,
      roles,
      everyone: Boolean(options.mentionEveryone),
      repliedUser: options.repliedUser ?? null,
      // Simulate discord.js MessageMentions.has() which returns true for @everyone / roles.
      has: (target: string) =>
        users.has(target) || Boolean(options.mentionEveryone) || Boolean(options.includeRolePingFalsePositive),
    },
    client: {
      user: botClientUser,
    },
  } as unknown as Message;
}

describe('Phase 2B M6: Discord Gateway Integration', () => {
  let db: DatabaseConnection;
  let guildSettings: GuildSettingsStore;
  let channelAllowlist: ChannelAllowlistStore;
  let memberPrivacy: MemberPrivacyStore;
  let emergencyStop: EmergencyStopService;
  let tempDir: string | undefined;

  beforeEach(() => {
    db = openDatabase({ path: ':memory:' });
    guildSettings = new GuildSettingsStore(db);
    channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
    memberPrivacy = new MemberPrivacyStore(db, guildSettings);
    emergencyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), { db });

    guildSettings.setObservation(GUILD_ID, true, 'Primary Guild');
    channelAllowlist.add(GUILD_ID, CHANNEL_ID, OWNER_ID, 'Primary Guild');
    memberPrivacy.optOut(GUILD_ID, OPTED_OUT_ID, 'Primary Guild');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    closeDatabase(db);
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  function setupRuntime(options: {
    fetchImpl?: typeof fetch;
    clock?: () => number;
    logger?: ReturnType<typeof createLogger>;
    emergencyService?: EmergencyStopService;
    mentionUserMs?: number;
  } = {}): {
    runtime: ConversationGatewayRuntime;
    ollama: OllamaClient;
    unsubscribeHalt: () => void;
    fetchMock: ReturnType<typeof vi.fn>;
  } {
    const fetchMock = vi.fn(
      options.fetchImpl ?? (async () => makeOllamaOkResponse('Nuvvu wifi cable check chesuko first ra.')),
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
      ...(options.mentionUserMs !== undefined
        ? { cooldownConfig: { mentionUserMs: options.mentionUserMs } }
        : {}),
      ...(options.clock ? { now: options.clock } : {}),
    });

    return { runtime, ollama, unsubscribeHalt, fetchMock };
  }

  it('defines expected Phase 2B gateway intents/partials and routes DM vs Guild events cleanly', async () => {
    expect(DISCORD_GATEWAY_INTENTS).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ]);
    expect(DISCORD_GATEWAY_PARTIALS).toEqual([Partials.Channel, Partials.Message]);

    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime();
    const clientEmitter = new EventEmitter();
    const onDirectMessage = vi.fn(async () => undefined);

    runtime.attachGatewayListeners(clientEmitter as unknown as Pick<Client, 'on'>, { onDirectMessage });

    try {
      const dmMessage = makeGuildMessage({
        id: 'dm-1',
        guildId: null,
        channel: makeDiscordChannel({ id: 'dm-ch', type: ChannelType.DM }).channel,
        authorId: OWNER_ID,
        content: 'status',
      });
      clientEmitter.emit(Events.MessageCreate, dmMessage);
      await vi.waitFor(() => expect(onDirectMessage).toHaveBeenCalledTimes(1));

      const { channel, sentPayloads } = makeDiscordChannel();
      const mentionMsg = makeGuildMessage({
        id: 'guild-msg-1',
        channel,
        authorId: MEMBER_ID,
        content: `<@${BOT_ID}> yo test this`,
        mentionedUserIds: [BOT_ID],
        createdTimestamp: Date.now(),
      });
      clientEmitter.emit(Events.MessageCreate, mentionMsg);
      await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('1 & 14: observes eligible passive messages across GuildText/GuildVoice/GuildAnnouncement with zero autonomous replies', async () => {
    let clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime({ clock: () => clock });
    channelAllowlist.add(GUILD_ID, VOICE_CHANNEL_ID, OWNER_ID, 'Primary Guild');
    const announceChannelId = '888999000111222399';
    channelAllowlist.add(GUILD_ID, announceChannelId, OWNER_ID, 'Primary Guild');

    try {
      const chText = makeDiscordChannel({ id: CHANNEL_ID, type: ChannelType.GuildText });
      const chVoice = makeDiscordChannel({ id: VOICE_CHANNEL_ID, type: ChannelType.GuildVoice });
      const chAnnounce = makeDiscordChannel({ id: announceChannelId, type: ChannelType.GuildAnnouncement });

      const r1 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'obs-1', channel: chText.channel, content: 'first casual chat', createdTimestamp: clock }),
      );
      const r2 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'obs-2', channel: chVoice.channel, content: 'text in voice msg', createdTimestamp: clock + 100 }),
      );
      const r3 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'obs-3', channel: chAnnounce.channel, content: 'announcement line', createdTimestamp: clock + 200 }),
      );

      expect(r1).toEqual({ status: 'observed' });
      expect(r2).toEqual({ status: 'observed' });
      expect(r3).toEqual({ status: 'observed' });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(chText.sentPayloads).toHaveLength(0);
      expect(chVoice.sentPayloads).toHaveLength(0);
      expect(chAnnounce.sentPayloads).toHaveLength(0);

      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'obs-1', clock + 500)).toBe(true);
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, VOICE_CHANNEL_ID, 'obs-2', clock + 500)).toBe(true);
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, announceChannelId, 'obs-3', clock + 500)).toBe(true);

      const summary = runtime.activityStats.getDailySummary(GUILD_ID, metricDate);
      expect(summary.messages_observed).toBe(3);
      expect(summary.mentions_received).toBeUndefined();
      expect(summary.mentions_replied).toBeUndefined();
      expect(summary.autonomous_checks).toBeUndefined();
      expect(summary.autonomous_spoken).toBeUndefined();
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('2: ignores own messages, other bots, system messages, webhooks, partials, malformed, empty content, and unsupported channel types', async () => {
    const clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime({ clock: () => clock });
    channelAllowlist.add(GUILD_ID, THREAD_CHANNEL_ID, OWNER_ID, 'Primary Guild');

    try {
      const { channel, sentPayloads } = makeDiscordChannel();
      const threadChannel = makeDiscordChannel({ id: THREAD_CHANNEL_ID, type: ChannelType.PublicThread }).channel;

      const cases: Array<Parameters<typeof runtime.gatewayHandler.handleMessageCreate>[0]> = [
        null,
        undefined,
        makeGuildMessage({ id: 'self-1', authorId: BOT_ID, content: `<@${BOT_ID}> self ping`, mentionedUserIds: [BOT_ID], channel }),
        makeGuildMessage({ id: 'bot-1', authorId: OTHER_BOT_ID, bot: true, content: `<@${BOT_ID}> other bot`, mentionedUserIds: [BOT_ID], channel }),
        makeGuildMessage({ id: 'sys-1', system: true, content: 'pinned a message', channel }),
        makeGuildMessage({ id: 'wh-1', webhookId: 'wh-999', content: `<@${BOT_ID}> webhook`, mentionedUserIds: [BOT_ID], channel }),
        makeGuildMessage({ id: 'partial-1', partial: true, content: `<@${BOT_ID}> partial`, mentionedUserIds: [BOT_ID], channel }),
        makeGuildMessage({ id: 'empty-1', content: '   \n\t  ', mentionedUserIds: [BOT_ID], channel }),
        makeGuildMessage({ id: 'thread-1', content: `<@${BOT_ID}> thread msg`, mentionedUserIds: [BOT_ID], channel: threadChannel }),
        { inGuild: () => true, partial: false, id: 'malformed-no-author', guildId: GUILD_ID, channelId: CHANNEL_ID } as unknown as Message,
      ];

      for (const msg of cases) {
        const res = await runtime.gatewayHandler.handleMessageCreate(msg);
        expect(res.status).toBe('ignored');
      }

      expect(fetchMock).not.toHaveBeenCalled();
      expect(sentPayloads).toHaveLength(0);
      expect(runtime.contextManager.buffer.getMessages(GUILD_ID, CHANNEL_ID, { nowMs: clock })).toHaveLength(0);
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toEqual({});
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('3 & 4: detects real direct mentions (explicit ping & same-channel bot reply) while preventing plain-text, @everyone, role, and forward false positives', async () => {
    let clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const replies = [
      'Nuvvu wifi cable check chesuko first ra.',
      'Router restart chesi malli try chey anna.',
    ];
    let replyIdx = 0;
    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime({
      clock: () => clock,
      mentionUserMs: 1,
      fetchImpl: (async () => {
        const text = replies[replyIdx] ?? 'Distinct reply.';
        replyIdx += 1;
        return makeOllamaOkResponse(text);
      }) as unknown as typeof fetch,
    });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();

      // False positives: name in text, @everyone, role mention, other user mention, forwarded snapshot referencing bot
      const falsePositives = [
        makeGuildMessage({ id: 'fp-text', channel, content: 'ayyoo bot is cooking today @ayyoo', createdTimestamp: clock }),
        makeGuildMessage({
          id: 'fp-everyone',
          channel,
          content: '@everyone wake up',
          mentionEveryone: true,
          createdTimestamp: clock + 10,
        }),
        makeGuildMessage({
          id: 'fp-role',
          channel,
          content: '<@&999111> check this',
          mentionedRoleIds: ['999111'],
          includeRolePingFalsePositive: true,
          createdTimestamp: clock + 20,
        }),
        makeGuildMessage({
          id: 'fp-other-user',
          channel,
          content: `<@${OTHER_MEMBER_ID}> yo`,
          mentionedUserIds: [OTHER_MEMBER_ID],
          createdTimestamp: clock + 30,
        }),
        makeGuildMessage({
          id: 'fp-forward',
          channel,
          content: 'forwarded clip',
          snapshotCount: 1,
          repliedUser: { id: BOT_ID, bot: true },
          reference: { guildId: GUILD_ID, channelId: CHANNEL_ID, messageId: 'old-bot-msg', type: 1 },
          createdTimestamp: clock + 40,
        }),
      ];

      for (const msg of falsePositives) {
        const res = await runtime.gatewayHandler.handleMessageCreate(msg);
        expect(res).toEqual({ status: 'observed' });
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sentPayloads).toHaveLength(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'mentions_received', metricDate)).toBe(0);

      // Explicit direct <@BOT_ID> mention -> decorated Discord reply delivered
      clock += 100;
      const mention1 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'real-mention-1',
          channel,
          authorId: MEMBER_ID,
          content: `<@!${BOT_ID}> rate my ping`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      expect(mention1.status).toBe('mention_processed');
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]).toEqual({
        content: 'Nuvvu wifi cable check chesuko first ra.',
        reply: { messageReference: 'real-mention-1', failIfNotExists: false },
        allowedMentions: { parse: [], repliedUser: true },
      });
      // Bot reply was recorded in volatile shared context for follow-up shared turns.
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'bot-reply-1', clock)).toBe(true);

      // Same-channel direct reply to bot's own message (ping OFF in Discord UI) -> detected cleanly
      clock += 50;
      const mention2 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'real-reply-bot',
          channel,
          authorId: OTHER_MEMBER_ID,
          content: 'bro really blamed my cable',
          repliedUser: { id: BOT_ID, username: 'AYYOO BOT', bot: true },
          reference: { guildId: GUILD_ID, channelId: CHANNEL_ID, messageId: 'bot-reply-1', type: 0 },
          createdTimestamp: clock,
        }),
      );
      expect(mention2.status).toBe('mention_processed');
      expect(sentPayloads).toHaveLength(2);
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 7,
        mentions_received: 2,
        mentions_replied: 2,
      });
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('5: enforces strict channel allowlist for passive observation, direct mentions, mid-flight ChannelDelete, and pre-delivery removal', async () => {
    const clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const deferred = createDeferred<Response>();
    const fetchMock = vi.fn(async () => deferred.promise);
    const { runtime, unsubscribeHalt } = setupRuntime({ fetchImpl: fetchMock as unknown as typeof fetch, clock: () => clock });

    try {
      const unallowlisted = makeDiscordChannel({ id: UNALLOWLISTED_CHANNEL_ID });
      const passiveUnallowed = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'un-1', channel: unallowlisted.channel, content: 'not allowed chat' }),
      );
      const mentionUnallowed = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'un-2',
          channel: unallowlisted.channel,
          content: `<@${BOT_ID}> reply here pls`,
          mentionedUserIds: [BOT_ID],
        }),
      );
      expect(passiveUnallowed).toEqual({ status: 'ignored', reason: 'channel_not_allowlisted' });
      expect(mentionUnallowed).toEqual({ status: 'ignored', reason: 'channel_not_allowlisted' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(unallowlisted.sentPayloads).toHaveLength(0);

      // Mid-flight channel removal via ChannelDelete invalidates active manifest -> stale, never sends!
      const allowed = makeDiscordChannel({ id: CHANNEL_ID });
      const pendingMention = runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'allowed-mid-delete',
          channel: allowed.channel,
          content: `<@${BOT_ID}> mid flight channel delete`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      runtime.gatewayHandler.handleChannelDelete({ guildId: GUILD_ID, id: CHANNEL_ID } as unknown as Parameters<
        typeof runtime.gatewayHandler.handleChannelDelete
      >[0]);
      deferred.resolve(makeOllamaOkResponse('Should never deliver after ChannelDelete.'));

      const midRes = await pendingMention;
      expect(midRes.status).toBe('mention_processed');
      if (midRes.status === 'mention_processed') {
        expect(midRes.outcome.outcome).toBe('stale');
        expect(midRes.delivery.delivered).toBe(false);
      }
      expect(allowed.sentPayloads).toHaveLength(0);
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 1,
        mentions_received: 1,
      });
      expect(runtime.activityStats.getCount(GUILD_ID, 'mentions_replied', metricDate)).toBe(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('6: excludes opted-out passive messages and keeps opted-out direct mentions strictly isolated from shared history', async () => {
    let clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const seenPrompts: string[] = [];
    const fetchMock = vi.fn(async (_url, init) => {
      if (typeof init?.body === 'string') {
        seenPrompts.push(init.body);
      }
      return makeOllamaOkResponse('Solo burn delivered cleanly.');
    });

    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
      clock: () => clock,
    });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();

      // Opted-in shared chatter exists in channel buffer
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'shared-1',
          channel,
          authorId: MEMBER_ID,
          displayName: 'SharedMember',
          content: 'CONFIDENTIAL_OPTED_IN_CHAT_SHOULD_NOT_LEAK',
          createdTimestamp: clock,
        }),
      );

      // Opted-out passive message -> ignored completely, never stored
      const passiveOptOut = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'out-passive',
          channel,
          authorId: OPTED_OUT_ID,
          displayName: 'OptedOutUser',
          content: 'PRIVATE_OPT_OUT_PASSIVE_TEXT',
          createdTimestamp: clock + 100,
        }),
      );
      expect(passiveOptOut).toEqual({ status: 'ignored', reason: 'author_opted_out_ignored' });
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'out-passive', clock + 100)).toBe(false);

      // Opted-out user directly mentions AYYOO while replying to another opted-out message -> isolated turn only!
      clock += 200;
      const otherOptedOutId = '333444555666777999';
      memberPrivacy.optOut(GUILD_ID, otherOptedOutId, 'Primary Guild');
      const mentionOptOut = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'out-mention',
          channel,
          authorId: OPTED_OUT_ID,
          displayName: 'OptedOutUser',
          content: `<@${BOT_ID}> roast my gameplay`,
          mentionedUserIds: [BOT_ID],
          repliedUser: { id: otherOptedOutId, username: 'OtherOut' },
          reference: { guildId: GUILD_ID, channelId: CHANNEL_ID, messageId: 'out-prev', type: 0 },
          createdTimestamp: clock,
        }),
      );

      expect(mentionOptOut.status).toBe('mention_processed');
      if (mentionOptOut.status === 'mention_processed') {
        expect(mentionOptOut.outcome.outcome).toBe('completed');
        expect(mentionOptOut.delivery.delivered).toBe(true);
      }

      expect(sentPayloads).toHaveLength(1);
      // Prompt MUST contain only the isolated turn and ZERO shared channel history
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain('roast my gameplay');
      expect(seenPrompts[0]).not.toContain('CONFIDENTIAL_OPTED_IN_CHAT_SHOULD_NOT_LEAK');
      expect(seenPrompts[0]).not.toContain('PRIVATE_OPT_OUT_PASSIVE_TEXT');

      // Neither opted-out mention nor bot's reply to opted-out turn enters shared buffer!
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'out-mention', clock)).toBe(false);
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'bot-reply-1', clock)).toBe(false);

      // Shared context only incremented messages_observed once (for shared-1); opted-out mention counted in mentions_received/replied only.
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 1,
        mentions_received: 1,
        mentions_replied: 1,
      });
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('7: Quiet Mode suppresses autonomous output while observing eligible messages and answering direct mentions', async () => {
    const clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    guildSettings.setQuietMode(GUILD_ID, true, 'Primary Guild');

    const { runtime, unsubscribeHalt, fetchMock } = setupRuntime({ clock: () => clock });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();

      const passive = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'q-obs-1', channel, content: 'quiet mode passive chat', createdTimestamp: clock }),
      );
      expect(passive).toEqual({ status: 'observed' });
      expect(fetchMock).not.toHaveBeenCalled();

      const mention = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'q-men-1',
          channel,
          content: `<@${BOT_ID}> hello in quiet mode`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock + 100,
        }),
      );
      expect(mention.status).toBe('mention_processed');
      if (mention.status === 'mention_processed') {
        expect(mention.delivery.delivered).toBe(true);
      }
      expect(sentPayloads).toHaveLength(1);
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 2,
        mentions_received: 1,
        mentions_replied: 1,
      });
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('8: Emergency Stop blocks new messages (including external lockfile) and halts in-flight generation before Discord delivery', async () => {
    const clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    tempDir = mkdtempSync(join(tmpdir(), 'ayyoo-m6-estop-'));
    const sentinelPath = join(tempDir, 'EMERGENCY_STOP.lock');
    const localStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), {
      db,
      sentinelPath,
    });

    const deferred = createDeferred<Response>();
    const fetchMock = vi.fn(async () => deferred.promise);
    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
      clock: () => clock,
      emergencyService: localStop,
    });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();

      // 1. Mid-flight Emergency Stop aborts generation & blocks delivery
      const pending = runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'estop-mid-1',
          channel,
          content: `<@${BOT_ID}> before halt`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      localStop.activate(OWNER_ID, 'testing mid-flight halt', null, 'dm', 'owner');
      deferred.resolve(makeOllamaOkResponse('Must never be delivered during Emergency Stop.'));

      const midRes = await pending;
      expect(midRes.status).toBe('mention_processed');
      if (midRes.status === 'mention_processed') {
        expect(midRes.outcome.outcome).toBe('suppressed');
        expect(midRes.delivery.delivered).toBe(false);
      }
      expect(sentPayloads).toHaveLength(0);

      // 2. While halted, new passive messages and mentions are completely rejected
      const haltedObs = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'estop-obs-2', channel, content: 'halted chat' }),
      );
      const haltedMen = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'estop-men-2',
          channel,
          content: `<@${BOT_ID}> halted mention`,
          mentionedUserIds: [BOT_ID],
        }),
      );
      expect(haltedObs).toEqual({ status: 'ignored', reason: 'emergency_stop' });
      expect(haltedMen).toEqual({ status: 'ignored', reason: 'emergency_stop' });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 3. Verify external CLI sentinel file triggers immediate syncExternalHalt()
      const resumeReq = localStop.requestResume(OWNER_ID, 'cli');
      if (resumeReq.ok) {
        localStop.confirmResume(OWNER_ID, resumeReq.challenge.code, 'cli');
      }
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }

    // Fresh instance with only external sentinel written before handleMessageCreate
    const sentinelOnlyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), {
      db,
      sentinelPath,
    });
    writePrivateFileAtomic(
      sentinelPath,
      JSON.stringify({ active: true, since: new Date().toISOString(), actorId: OWNER_ID, reason: 'cli lock' }),
    );
    const secondRun = setupRuntime({ emergencyService: sentinelOnlyStop, clock: () => clock + 500 });
    try {
      const { channel, sentPayloads } = makeDiscordChannel();
      const res = await secondRun.runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'estop-ext-lock',
          channel,
          content: `<@${BOT_ID}> after lockfile`,
          mentionedUserIds: [BOT_ID],
        }),
      );
      expect(res).toEqual({ status: 'ignored', reason: 'emergency_stop' });
      expect(secondRun.fetchMock).not.toHaveBeenCalled();
      expect(sentPayloads).toHaveLength(0);
      expect(secondRun.runtime.activityStats.getCount(GUILD_ID, 'mentions_replied', metricDate)).toBe(0);
    } finally {
      secondRun.runtime.dispose();
      secondRun.unsubscribeHalt();
    }
  });

  it('9 & 13: preserves M5 owner cooldown parity, safety veto stats, and offline fallback + delivery-confirmed mentions_replied', async () => {
    let clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    let mode: 'ok' | 'offline' = 'ok';
    const fetchMock = vi.fn(async () => {
      if (mode === 'offline') {
        throw new TypeError('connect ECONNREFUSED 127.0.0.1:11434');
      }
      return makeOllamaOkResponse('Owner kuda cooldown rule lo ne unnadu.');
    });

    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
      clock: () => clock,
    });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();

      // Owner first mention succeeds
      const owner1 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'own-1',
          channel,
          authorId: OWNER_ID,
          displayName: 'Creator',
          content: `<@${BOT_ID}> check owner cooldown`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      expect(owner1.status).toBe('mention_processed');
      if (owner1.status === 'mention_processed') {
        expect(owner1.delivery.delivered).toBe(true);
      }

      // Owner second mention 2s later is suppressed uniformly by M5 mention_user (8s) cooldown
      clock += 2_000;
      const owner2 = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'own-2',
          channel,
          authorId: OWNER_ID,
          displayName: 'Creator',
          content: `<@${BOT_ID}> bypass attempt`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      expect(owner2.status).toBe('mention_processed');
      if (owner2.status === 'mention_processed') {
        expect(owner2.outcome.outcome).toBe('suppressed');
        expect(owner2.outcome.reason).toBe('cooldown_active');
        expect(owner2.delivery.delivered).toBe(false);
      }
      expect(sentPayloads).toHaveLength(1);

      // Safety veto on sensitive topic blocks delivery & records M5 safety_vetoes
      clock += 10_000;
      const unsafeMention = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'unsafe-1',
          channel,
          authorId: MEMBER_ID,
          content: `<@${BOT_ID}> joke about someone dying from cancer in hospital`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      expect(unsafeMention.status).toBe('mention_processed');
      if (unsafeMention.status === 'mention_processed') {
        expect(unsafeMention.outcome.outcome).toBe('suppressed');
        expect(unsafeMention.outcome.reason).toBe('safety_blocked');
        expect(unsafeMention.delivery.delivered).toBe(false);
      }

      // Advance past M3's 10-minute active selection window so the earlier unsafe chat leaves the window,
      // then test Offline Ollama -> M4/M5 deterministic offline fallback delivered & counted
      clock += 11 * 60_000;
      mode = 'offline';
      const offlineMention = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'offline-1',
          channel,
          authorId: OTHER_MEMBER_ID,
          content: `<@${BOT_ID}> you awake?`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock,
        }),
      );
      expect(offlineMention.status).toBe('mention_processed');
      if (offlineMention.status === 'mention_processed') {
        expect(offlineMention.outcome.outcome).toBe('completed');
        expect(offlineMention.outcome.response?.source).toBe('offline_fallback');
        expect(offlineMention.delivery.delivered).toBe(true);
      }
      expect(sentPayloads).toHaveLength(2);

      const summary = runtime.activityStats.getDailySummary(GUILD_ID, metricDate);
      expect(summary.messages_observed).toBe(4);
      expect(summary.mentions_received).toBe(4);
      expect(summary.mentions_replied).toBe(2);
      expect(summary.safety_vetoes).toBe(1);
      expect(summary.ollama_errors).toBe(1);
      expect(summary.offline_fallback).toBe(1);
      // M7 / M8 counters remain strictly untouched
      expect(summary.autonomous_checks).toBeUndefined();
      expect(summary.autonomous_spoken).toBeUndefined();
      expect(summary.rate_limited).toBeUndefined();
      expect(summary.cmd_roast).toBeUndefined();
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('10 & 11: handles Discord API failures (50013, 10003, 429, missing perms, unsendable, empty/coalesced) safely with privacy-safe logs and mentions_replied=0', async () => {
    let clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const rawLogs: string[] = [];
    const logger = createLogger('debug', {
      destination: {
        write(line: string) {
          rawLogs.push(line);
        },
      },
    });

    const { runtime, unsubscribeHalt } = setupRuntime({
      clock: () => clock,
      logger,
      mentionUserMs: 1,
    });

    try {
      const apiFailures = [
        {
          id: 'err-50013',
          reason: 'missing_permissions',
          channel: makeDiscordChannel({
            sendImpl: async () => {
              throw Object.assign(new Error('Missing Permissions'), {
                code: RESTJSONErrorCodes.MissingPermissions,
                status: 403,
              });
            },
          }).channel,
        },
        {
          id: 'err-50001',
          reason: 'missing_permissions',
          channel: makeDiscordChannel({
            sendImpl: async () => {
              throw Object.assign(new Error('Missing Access'), {
                code: RESTJSONErrorCodes.MissingAccess,
                status: 403,
              });
            },
          }).channel,
        },
        {
          id: 'err-10003',
          reason: 'unknown_channel',
          channel: makeDiscordChannel({
            sendImpl: async () => {
              throw Object.assign(new Error('Unknown Channel'), {
                code: RESTJSONErrorCodes.UnknownChannel,
                status: 404,
              });
            },
          }).channel,
        },
        {
          id: 'err-429',
          reason: 'rate_limited',
          channel: makeDiscordChannel({
            sendImpl: async () => {
              throw Object.assign(new Error('You are being rate limited'), {
                name: 'RateLimitError',
                status: 429,
              });
            },
          }).channel,
        },
        {
          id: 'err-perms-cache',
          reason: 'missing_permissions',
          channel: makeDiscordChannel({
            permissions: { view: true, send: false },
          }).channel,
        },
        {
          id: 'err-null-unconfirmed',
          reason: 'delivery_unconfirmed',
          channel: makeDiscordChannel({
            sendImpl: async () => null,
          }).channel,
        },
        {
          id: 'err-dest-unavail',
          reason: 'destination_unavailable',
          channel: {
            id: CHANNEL_ID,
            type: ChannelType.GuildText,
            isDMBased: () => false,
          } as unknown as ReturnType<typeof makeDiscordChannel>['channel'],
        },
      ] as const;

      for (const testCase of apiFailures) {
        clock += 50;
        const result = await runtime.gatewayHandler.handleMessageCreate(
          makeGuildMessage({
            id: testCase.id,
            channel: testCase.channel,
            authorId: MEMBER_ID,
            displayName: 'PRIVATE_USER_NAME_999',
            content: `<@${BOT_ID}> SECRET_CHAT_PAYLOAD_${testCase.id}`,
            mentionedUserIds: [BOT_ID],
            createdTimestamp: clock,
          }),
        );
        expect(result.status).toBe('mention_processed');
        if (result.status === 'mention_processed') {
          expect(result.outcome.outcome).toBe('completed');
          expect(result.delivery.delivered).toBe(false);
          if (!result.delivery.delivered) {
            expect(result.delivery.reason).toBe(testCase.reason);
          }
        }
      }

      // Generation occurred 7 times, Discord failed all 7 -> mentions_replied MUST remain 0!
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 7,
        mentions_received: 7,
      });
      expect(runtime.activityStats.getCount(GUILD_ID, 'mentions_replied', metricDate)).toBe(0);

      // Coalesced duplicate, empty response, unvalidated response, and pre-delivery allowlist removal never send
      const { channel: safeCh, sentPayloads } = makeDiscordChannel();
      const coalescedSpy = vi.spyOn(runtime.coordinator, 'process').mockResolvedValueOnce({
        outcome: 'completed',
        response: { text: 'Should never send twice', source: 'generated', language: 'english' },
        requestId: 'req-coal',
        coalesced: true,
      } satisfies ConversationOutcome);
      const coalRes = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'coalesced-guard',
          channel: safeCh,
          content: `<@${BOT_ID}> test coalesce guard`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock + 500,
        }),
      );
      coalescedSpy.mockRestore();
      expect(coalRes.status).toBe('mention_processed');
      if (coalRes.status === 'mention_processed') {
        expect(coalRes.delivery).toEqual({ delivered: false, reason: 'coalesced_duplicate' });
      }

      const emptySpy = vi.spyOn(runtime.coordinator, 'process').mockResolvedValueOnce({
        outcome: 'completed',
        response: { text: '   ', source: 'generated', language: 'english' },
        requestId: 'req-empty',
        coalesced: false,
      } satisfies ConversationOutcome);
      const emptyRes = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'empty-out-guard',
          channel: safeCh,
          content: `<@${BOT_ID}> empty guard`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock + 600,
        }),
      );
      emptySpy.mockRestore();
      if (emptyRes.status === 'mention_processed') {
        expect(emptyRes.delivery).toEqual({ delivered: false, reason: 'empty_response' });
      }

      const leakSpy = vi.spyOn(runtime.coordinator, 'process').mockResolvedValueOnce({
        outcome: 'completed',
        response: { text: `Leaking token ${DISCORD_SECRET_TOKEN}`, source: 'generated', language: 'english' },
        requestId: 'req-leak',
        coalesced: false,
      } satisfies ConversationOutcome);
      const leakRes = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'leak-out-guard',
          channel: safeCh,
          content: `<@${BOT_ID}> leak guard`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock + 700,
        }),
      );
      leakSpy.mockRestore();
      if (leakRes.status === 'mention_processed') {
        expect(leakRes.delivery).toEqual({ delivered: false, reason: 'validation_rejected' });
      }

      const deAllowSpy = vi.spyOn(runtime.coordinator, 'process').mockImplementationOnce(async () => {
        channelAllowlist.remove(GUILD_ID, CHANNEL_ID);
        return {
          outcome: 'completed',
          response: { text: 'Valid line but channel was just removed.', source: 'generated', language: 'english' },
          requestId: 'req-deallow',
          coalesced: false,
        };
      });
      const deAllowRes = await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'deallow-out-guard',
          channel: safeCh,
          content: `<@${BOT_ID}> deallow guard`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock + 800,
        }),
      );
      deAllowSpy.mockRestore();
      if (deAllowRes.status === 'mention_processed') {
        expect(deAllowRes.delivery).toEqual({ delivered: false, reason: 'channel_not_allowlisted' });
      }
      expect(sentPayloads).toHaveLength(0);

      // Verify privacy-safe telemetry contains zero content, display names, user IDs, or bot token.
      const combinedLogs = rawLogs.join('\n');
      for (const forbidden of [
        'SECRET_CHAT_PAYLOAD',
        'PRIVATE_USER_NAME_999',
        'Nuvvu wifi cable check',
        MEMBER_ID,
        OWNER_ID,
        DISCORD_SECRET_TOKEN,
      ]) {
        expect(combinedLogs).not.toContain(forbidden);
      }
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('12: deduplicates both concurrent and sequential duplicate MessageCreate Gateway events across stats, coordinator, Ollama, and Discord send', async () => {
    const clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const deferred = createDeferred<Response>();
    const fetchMock = vi.fn(async () => deferred.promise);
    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
      clock: () => clock,
    });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();

      // Passive duplicate check
      const passiveMsg = makeGuildMessage({ id: 'dup-pass-1', channel, content: 'hello once', createdTimestamp: clock });
      const [p1, p2] = await Promise.all([
        runtime.gatewayHandler.handleMessageCreate(passiveMsg),
        runtime.gatewayHandler.handleMessageCreate(passiveMsg),
      ]);
      expect([p1.status, p2.status].sort()).toEqual(['ignored', 'observed']);
      expect(runtime.activityStats.getCount(GUILD_ID, 'messages_observed', metricDate)).toBe(1);

      // Mention concurrent duplicate + sequential replay check
      const mentionMsg = makeGuildMessage({
        id: 'dup-men-1',
        channel,
        content: `<@${BOT_ID}> roast once only`,
        mentionedUserIds: [BOT_ID],
        createdTimestamp: clock + 100,
      });

      const firstPromise = runtime.gatewayHandler.handleMessageCreate(mentionMsg);
      const dupConcurrent = await runtime.gatewayHandler.handleMessageCreate(mentionMsg);
      expect(dupConcurrent).toEqual({ status: 'ignored', reason: 'duplicate_event' });

      deferred.resolve(makeOllamaOkResponse('Single crisp roast only once.'));
      const primary = await firstPromise;
      expect(primary.status).toBe('mention_processed');
      if (primary.status === 'mention_processed') {
        expect(primary.delivery.delivered).toBe(true);
      }

      const dupReplay = await runtime.gatewayHandler.handleMessageCreate(mentionMsg);
      expect(dupReplay).toEqual({ status: 'ignored', reason: 'duplicate_event' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentPayloads).toHaveLength(1);
      expect(runtime.activityStats.getDailySummary(GUILD_ID, metricDate)).toMatchObject({
        messages_observed: 2,
        mentions_received: 1,
        mentions_replied: 1,
      });
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('propagates MessageDelete / MessageBulkDelete (retaining ingested context), MessageUpdate, and GuildDelete cleanly', async () => {
    const clock = 1_700_000_000_000;
    const { runtime, unsubscribeHalt } = setupRuntime({ clock: () => clock });
    const clientEmitter = new EventEmitter();
    runtime.attachGatewayListeners(clientEmitter as unknown as Pick<Client, 'on'>);

    try {
      const { channel } = makeDiscordChannel();
      const msg1 = makeGuildMessage({ id: 'keep-1', channel, content: 'clean line 1', createdTimestamp: clock });
      const msg2 = makeGuildMessage({ id: 'keep-2', channel, content: 'clean line 2', createdTimestamp: clock + 10 });
      const msg3 = makeGuildMessage({ id: 'edit-3', channel, content: 'clean line 3', createdTimestamp: clock + 20 });

      await runtime.gatewayHandler.handleMessageCreate(msg1);
      await runtime.gatewayHandler.handleMessageCreate(msg2);
      await runtime.gatewayHandler.handleMessageCreate(msg3);

      // MessageDelete & MessageBulkDelete preserve ingested context per M3 retention policy
      clientEmitter.emit(Events.MessageDelete, msg1);
      clientEmitter.emit(
        Events.MessageBulkDelete,
        new Collection<string, Message>([[msg2.id, msg2]]) as unknown as Collection<string, Message<true> | PartialMessage<true>>,
        channel,
      );
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'keep-1', clock + 100)).toBe(true);
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'keep-2', clock + 100)).toBe(true);

      // Partial MessageUpdate removes edited message from buffer safely
      clientEmitter.emit(Events.MessageUpdate, msg3, {
        id: 'edit-3',
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        partial: true,
        channel,
      } as unknown as PartialMessage);
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'edit-3', clock + 100)).toBe(false);

      // Transient guild unavailability does NOT wipe buffers, while GuildDelete (kick) wipes RAM cleanly without altering DB
      clientEmitter.emit(Events.GuildDelete, { id: GUILD_ID, available: false });
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'keep-1', clock + 100)).toBe(true);

      clientEmitter.emit(Events.GuildDelete, { id: GUILD_ID, available: true });
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'keep-1', clock + 100)).toBe(false);
      // Persistent guild setting stays untouched
      expect(guildSettings.peek(GUILD_ID).observationEnabled).toBe(true);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });

  it('wires Phase 2A conversationHooks to M3 and blocks stale/unsafe/disposed delivery cleanly', async () => {
    const clock = 1_700_000_000_000;
    const metricDate = toUtcMetricDate(clock);
    const deferred = createDeferred<Response>();
    const fetchMock = vi.fn(async () => deferred.promise);
    const { runtime, unsubscribeHalt } = setupRuntime({
      fetchImpl: fetchMock as unknown as typeof fetch,
      clock: () => clock,
    });

    try {
      const { channel, sentPayloads } = makeDiscordChannel();
      await runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({ id: 'hook-msg-1', channel, authorId: MEMBER_ID, content: 'message before opt-out', createdTimestamp: clock }),
      );
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'hook-msg-1', clock)).toBe(true);

      // Hook triggered by /help opt-out immediately scrubs member history
      runtime.conversationHooks.onMemberOptOut(GUILD_ID, MEMBER_ID);
      expect(runtime.contextManager.buffer.hasMessage(GUILD_ID, CHANNEL_ID, 'hook-msg-1', clock)).toBe(false);

      // Re-allow member and verify dispose() aborts active in-flight mention without Discord send
      memberPrivacy.optIn(GUILD_ID, MEMBER_ID, 'Primary Guild');
      const inFlight = runtime.gatewayHandler.handleMessageCreate(
        makeGuildMessage({
          id: 'dispose-msg-1',
          channel,
          authorId: MEMBER_ID,
          content: `<@${BOT_ID}> cancel on shutdown`,
          mentionedUserIds: [BOT_ID],
          createdTimestamp: clock + 100,
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(runtime.gatewayHandler.activeRequestCount()).toBe(1);

      runtime.dispose();
      deferred.resolve(makeOllamaOkResponse('Never delivered after dispose.'));
      const result = await inFlight;
      expect(result.status).toBe('mention_processed');
      if (result.status === 'mention_processed') {
        expect(result.delivery.delivered).toBe(false);
      }
      expect(sentPayloads).toHaveLength(0);
      expect(runtime.activityStats.getCount(GUILD_ID, 'mentions_replied', metricDate)).toBe(0);
      expect(runtime.contextManager.activeManifestCount()).toBe(0);
    } finally {
      runtime.dispose();
      unsubscribeHalt();
    }
  });
});
