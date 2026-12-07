import { PermissionFlagsBits } from 'discord.js';
import type { ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/ai/ollama.js';
import { channelsCommand } from '../../src/bot/commands/channels.js';
import { HELP_PRIVACY_PREFIX, handleHelpPrivacyButton, resetHelpButtonDebounceForTests } from '../../src/bot/commands/help.js';
import { observeCommand } from '../../src/bot/commands/observe.js';
import { quietCommand } from '../../src/bot/commands/quiet.js';
import type { BotDependencies } from '../../src/bot/types.js';
import type { AppConfig } from '../../src/config/environment.js';
import { ChannelBufferStore } from '../../src/conversation/channel-buffer.js';
import { ContextManager } from '../../src/conversation/context-manager.js';
import type { IncomingGuildMessage } from '../../src/conversation/types.js';
import { InMemoryUserCooldowns } from '../../src/conversation/user-cooldowns.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createSilentLogger } from '../../src/utils/logger.js';

const OWNER_ID = '900000000000000001';
const BOT_ID = '999000000000000001';
const GUILD_A = '111111111111111111';
const GUILD_B = '222222222222222222';
const CH_1 = '333333333333333331';
const CH_2 = '333333333333333332';

function makeEnv(nowInit = 1_700_000_000_000) {
  let nowMs = nowInit;
  const db = openDatabase({ path: ':memory:' });
  const guildSettings = new GuildSettingsStore(db);
  const channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
  const memberPrivacy = new MemberPrivacyStore(db, guildSettings);
  const botState = new BotStateStore(db);
  const audit = new AuditLog(db);
  const emergencyStop = new EmergencyStopService(botState, audit, { db });

  const buffer = new ChannelBufferStore();
  const userCooldowns = new InMemoryUserCooldowns();
  const manager = new ContextManager({
    guildSettings,
    channelAllowlist,
    memberPrivacy,
    emergencyStop,
    buffer,
    userCooldowns,
    ownerId: OWNER_ID,
    now: () => nowMs,
  });

  // Enable observation and allowlist GUILD_A/CH_1 and GUILD_B/CH_1 cleanly.
  guildSettings.setObservation(GUILD_A, true, 'Guild A');
  channelAllowlist.add(GUILD_A, CH_1, OWNER_ID);
  guildSettings.setObservation(GUILD_B, true, 'Guild B');
  channelAllowlist.add(GUILD_B, CH_1, OWNER_ID);

  return {
    db,
    guildSettings,
    channelAllowlist,
    memberPrivacy,
    emergencyStop,
    buffer,
    userCooldowns,
    manager,
    getNow: () => nowMs,
    advanceTime: (ms: number) => {
      nowMs += ms;
    },
    close: () => closeDatabase(db),
  };
}

function makeMsg(overrides: Partial<IncomingGuildMessage> = {}): IncomingGuildMessage {
  return {
    guildId: GUILD_A,
    channelId: CH_1,
    channelType: 'GuildText',
    messageId: `msg-${Math.random().toString(36).slice(2, 9)}`,
    authorId: 'user-1',
    authorDisplayName: 'Ravi',
    isBot: false,
    isSystem: false,
    isWebhook: false,
    content: 'bro this match was total chaos',
    createdAtMs: 1_700_000_000_000,
    mentionsBotUser: false,
    botUserId: BOT_ID,
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetHelpButtonDebounceForTests();
  vi.restoreAllMocks();
});

describe('ChannelBufferStore — bounds, expiration, isolation, and reference scrubbing', () => {
  it('enforces per-channel ring cap, text clipping, TTL expiration, and channel LRU cap', () => {
    const store = new ChannelBufferStore({
      maxMessagesPerChannel: 3,
      maxMessageAgeMs: 60_000,
      maxCharsPerMessage: 10,
      maxTrackedChannels: 2,
    });

    const t0 = 100_000;
    for (let i = 1; i <= 5; i += 1) {
      store.push(
        {
          messageId: `m${i}`,
          guildId: GUILD_A,
          channelId: CH_1,
          authorId: `u${i}`,
          displayName: `User ${i}`,
          isBot: false,
          isCreator: false,
          content: `message-${i}-very-long-content`,
          createdAtMs: t0 + i * 1_000,
          editedAtMs: null,
          replyTo: null,
          mentionsBot: false,
          safetyStatus: 'safe',
        },
        t0 + i * 1_000,
      );
    }

    const retained = store.getMessages(GUILD_A, CH_1, { nowMs: t0 + 6_000 });
    expect(retained.map((m) => m.messageId)).toEqual(['m3', 'm4', 'm5']);
    expect(retained[0]?.content.length).toBeLessThanOrEqual(10);
    expect(retained[0]?.content.endsWith('…')).toBe(true);

    // Expire m3 and m4 after 60s TTL; m5 created at t0+5s expires after t0+65s.
    const partialExpired = store.getMessages(GUILD_A, CH_1, { nowMs: t0 + 64_500 });
    expect(partialExpired.map((m) => m.messageId)).toEqual(['m5']);
    expect(store.getMessages(GUILD_A, CH_1, { nowMs: t0 + 65_000 })).toEqual([]);

    // Re-populate CH_1, then CH_2, then GUILD_B/CH_1 -> LRU evicts least recently touched channel (CH_1 in GUILD_A).
    store.push(
      {
        messageId: 'a1',
        guildId: GUILD_A,
        channelId: CH_1,
        authorId: 'u1',
        displayName: 'U1',
        isBot: false,
        isCreator: false,
        content: 'oldest ch',
        createdAtMs: t0 + 70_000,
        editedAtMs: null,
        replyTo: null,
        mentionsBot: false,
        safetyStatus: 'safe',
      },
      t0 + 70_000,
    );
    store.push(
      {
        messageId: 'a2',
        guildId: GUILD_A,
        channelId: CH_2,
        authorId: 'u2',
        displayName: 'U2',
        isBot: false,
        isCreator: false,
        content: 'newer ch',
        createdAtMs: t0 + 71_000,
        editedAtMs: null,
        replyTo: null,
        mentionsBot: false,
        safetyStatus: 'safe',
      },
      t0 + 71_000,
    );
    store.push(
      {
        messageId: 'b1',
        guildId: GUILD_B,
        channelId: CH_1,
        authorId: 'u3',
        displayName: 'U3',
        isBot: false,
        isCreator: false,
        content: 'third ch',
        createdAtMs: t0 + 72_000,
        editedAtMs: null,
        replyTo: null,
        mentionsBot: false,
        safetyStatus: 'safe',
      },
      t0 + 72_000,
    );

    expect(store.trackedChannelCount()).toBe(2);
    expect(store.hasMessage(GUILD_A, CH_1, 'a1', t0 + 72_000)).toBe(false);
    expect(store.hasMessage(GUILD_A, CH_2, 'a2', t0 + 72_000)).toBe(true);
    expect(store.hasMessage(GUILD_B, CH_1, 'b1', t0 + 72_000)).toBe(true);
  });

  it('maintains strict guild and channel isolation across shared reads', () => {
    const env = makeEnv();
    env.channelAllowlist.add(GUILD_A, CH_2, OWNER_ID);

    env.manager.ingestMessage(makeMsg({ guildId: GUILD_A, channelId: CH_1, messageId: 'm-a1', content: 'guild A ch 1' }));
    env.manager.ingestMessage(makeMsg({ guildId: GUILD_A, channelId: CH_2, messageId: 'm-a2', content: 'guild A ch 2' }));
    env.manager.ingestMessage(makeMsg({ guildId: GUILD_B, channelId: CH_1, messageId: 'm-b1', content: 'guild B ch 1' }));

    const ctxA1 = env.manager.retrieveSharedContext({ guildId: GUILD_A, channelId: CH_1, mode: 'shared_mention' });
    const ctxB1 = env.manager.retrieveSharedContext({ guildId: GUILD_B, channelId: CH_1, mode: 'shared_mention' });

    expect(ctxA1.ok).toBe(true);
    expect(ctxB1.ok).toBe(true);
    if (ctxA1.ok && ctxB1.ok) {
      expect(ctxA1.value.messages.map((m) => m.content)).toEqual(['guild A ch 1']);
      expect(ctxB1.value.messages.map((m) => m.content)).toEqual(['guild B ch 1']);
      ctxA1.value.release();
      ctxB1.value.release();
    }

    env.close();
  });
});

describe('InMemoryUserCooldowns — RAM-only, bounded, opt-out scrub', () => {
  it('tracks mention/command cooldowns without touching SQLite and scrubs cleanly on opt-out', () => {
    const cooldowns = new InMemoryUserCooldowns({ maxEntries: 3 });
    const t0 = 10_000;

    expect(cooldowns.isActive(GUILD_A, 'mention_user', 'u1', t0)).toBe(false);
    cooldowns.set(GUILD_A, 'mention_user', 'u1', 8_000, t0);
    cooldowns.set(GUILD_A, 'cmd_user', 'u1', 20_000, t0);
    cooldowns.set(GUILD_A, 'mention_user', 'u2', 8_000, t0 + 100);
    // Sibling guild remains isolated
    cooldowns.set(GUILD_B, 'mention_user', 'u1', 8_000, t0 + 200);

    expect(cooldowns.size()).toBe(3); // Bounded maxEntries = 3 evicted oldest touched ('u1' mention)
    expect(cooldowns.clearUser(GUILD_A, 'u1')).toBe(1); // clears remaining u1 cmd in GUILD_A
    expect(cooldowns.isActive(GUILD_B, 'mention_user', 'u1', t0 + 500)).toBe(true);
    expect(cooldowns.isActive(GUILD_B, 'mention_user', 'u1', t0 + 8_200)).toBe(false);
  });
});

describe('Opted-out member isolation & isolated direct-mention contexts', () => {
  it('excludes opted-out non-mention messages, isolates opted-out @mentions, and blocks opted-out shared reads', () => {
    const env = makeEnv();
    const optedOutUser = 'user-opted-out';
    const optedInUser = 'user-normal';

    env.memberPrivacy.optOut(GUILD_A, optedOutUser, 'Guild A');

    // Opted-in user posts first
    const inRes = env.manager.ingestMessage(
      makeMsg({ messageId: 'm-in-1', authorId: optedInUser, authorDisplayName: 'Kiran', content: 'ping 400ms again' }),
    );
    expect(inRes.accepted).toBe(true);
    expect(inRes.accepted && inRes.mode).toBe('shared');

    // Opted-out user sends normal passive chat -> rejected cleanly, NEVER stored in buffer.
    const outPassive = env.manager.ingestMessage(
      makeMsg({
        messageId: 'm-out-passive',
        authorId: optedOutUser,
        authorDisplayName: 'PrivateUser',
        content: 'secret passive chat from opted out member',
        mentionsBotUser: false,
      }),
    );
    expect(outPassive).toEqual({ accepted: false, reason: 'author_opted_out_ignored', buffered: false });
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm-out-passive', env.getNow())).toBe(false);

    // Opted-out user directly @mentions AYYOO -> allowed ONLY in isolated transient request context (NOT buffered!).
    const outMention = env.manager.ingestMessage(
      makeMsg({
        messageId: 'm-out-mention',
        authorId: optedOutUser,
        authorDisplayName: 'PrivateUser',
        content: '<@bot> roast my wifi',
        mentionsBotUser: true,
        reference: {
          guildId: GUILD_A,
          channelId: CH_1,
          messageId: 'm-in-1',
          authorId: optedInUser,
          authorDisplayName: 'Kiran',
          content: 'ping 400ms again',
        },
      }),
    );
    expect(outMention.accepted).toBe(true);
    if (!outMention.accepted || outMention.mode !== 'isolated') throw new Error('expected isolated mode');
    expect(outMention.buffered).toBe(false);
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm-out-mention', env.getNow())).toBe(false);

    // Build isolated context -> zero shared history from ChannelBufferStore!
    const getMessagesSpy = vi.spyOn(env.buffer, 'getMessages');
    const isoCtx = env.manager.createIsolatedRequestContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'isolated_opt_out',
      callerId: optedOutUser,
      displayName: outMention.isolatedInput.displayName,
      content: outMention.isolatedInput.content,
      messageId: outMention.isolatedInput.messageId,
      createdAtMs: outMention.isolatedInput.createdAtMs,
      safeNonOptedOutReply: outMention.isolatedInput.safeNonOptedOutReply,
    });
    expect(getMessagesSpy).not.toHaveBeenCalled();
    expect(isoCtx.ok).toBe(true);
    if (isoCtx.ok) {
      expect(isoCtx.value.mode).toBe('isolated');
      expect(isoCtx.value.messages).toHaveLength(1);
      expect(isoCtx.value.messages[0]?.tainted).toBe(true);
      expect(isoCtx.value.manifest.sourceMessageIds.size).toBe(0);
      expect(isoCtx.value.manifest.isolatedOptOutCallerId).toBe(optedOutUser);
      isoCtx.value.release();
    }

    // Opted-out caller attempting retrieveSharedContext (e.g. /quote path) is blocked BEFORE touching buffer.
    const blockedShared = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_command',
      callerId: optedOutUser,
    });
    expect(blockedShared).toEqual({ ok: false, reason: 'caller_opted_out' });
    expect(getMessagesSpy).not.toHaveBeenCalled();

    // Shared context for opted-in users never contains anything from optedOutUser.
    const sharedForIn = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_mention',
      callerId: optedInUser,
    });
    expect(sharedForIn.ok).toBe(true);
    if (sharedForIn.ok) {
      const joined = JSON.stringify(sharedForIn.value.messages);
      expect(joined).not.toContain('opted out');
      expect(joined).not.toContain('roast my wifi');
      expect(joined).not.toContain(optedInUser); // Raw numeric/Discord authorId stripped from UntrustedContextMessage!
      expect(joined).not.toContain(optedOutUser);
      sharedForIn.value.release();
    }

    env.close();
  });

  it('scrubs pre-existing messages, replyTo snippets, and RAM cooldowns when user opts out or clicks /help confirm', async () => {
    const env = makeEnv();
    const userA = '700000000000000001';
    const userB = '700000000000000002';

    env.manager.ingestMessage(
      makeMsg({
        messageId: 'm1',
        authorId: userA,
        authorDisplayName: 'Teja',
        content: 'teja old take before opt-out',
        createdAtMs: env.getNow(),
      }),
    );
    env.manager.ingestMessage(
      makeMsg({
        messageId: 'm2',
        authorId: userB,
        authorDisplayName: 'Sai',
        content: 'lmao true',
        createdAtMs: env.getNow() + 100,
        reference: {
          guildId: GUILD_A,
          channelId: CH_1,
          messageId: 'm1',
          authorId: userA,
          authorDisplayName: 'Teja',
          content: 'teja old take before opt-out',
        },
      }),
    );
    env.userCooldowns.set(GUILD_A, 'mention_user', userA, 8_000, env.getNow());
    env.userCooldowns.set(GUILD_A, 'cmd_user', userA, 20_000, env.getNow());

    const sharedBefore = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_autonomous',
    });
    expect(sharedBefore.ok).toBe(true);
    if (!sharedBefore.ok) return;
    expect(env.manager.isManifestValid(sharedBefore.value.manifest.id)).toBe(true);

    // Verify delete-before-opt-out: deleting m1 on Discord keeps m1 and replyTo, THEN /help opt-out STILL scrubs both!
    const preOptOutDel = env.manager.handleMessageDelete(GUILD_A, CH_1, 'm1');
    expect(preOptOutDel).toEqual({ removed: false, invalidatedManifests: 0, retained: true });
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm1', env.getNow())).toBe(true);
    expect(env.manager.isManifestValid(sharedBefore.value.manifest.id)).toBe(true);

    // Trigger real Phase 2A /help opt-out confirm button wired with conversationHooks.
    const config: AppConfig = {
      nodeEnv: 'test',
      discord: { token: 'test-token-placeholder', clientId: BOT_ID, ownerId: OWNER_ID },
      ollama: { url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 1000 },
      database: { path: ':memory:' },
      logLevel: 'info',
    };
    const botDeps: BotDependencies = {
      config,
      logger: createSilentLogger(),
      db: env.db,
      guildSettings: env.guildSettings,
      channelAllowlist: env.channelAllowlist,
      memberPrivacy: env.memberPrivacy,
      botState: new BotStateStore(env.db),
      audit: new AuditLog(env.db),
      emergencyStop: env.emergencyStop,
      ollama: { model: 'qwen3:4b' } as unknown as BotDependencies['ollama'],
      conversationHooks: env.manager.lifecycleHooks,
      startedAt: env.getNow(),
    };

    const button = {
      inGuild: () => true,
      guildId: GUILD_A,
      guild: { name: 'Guild A' },
      customId: `${HELP_PRIVACY_PREFIX}opt_out_confirm:${userA}`,
      user: { id: userA },
      memberPermissions: { has: () => false },
      update: async () => undefined,
      reply: async () => undefined,
    } as unknown as ButtonInteraction;

    await handleHelpPrivacyButton(button, botDeps);

    // m1 is scrubbed, m2's replyTo snippet quoting userA is scrubbed, userA's RAM cooldowns are cleared, manifest is invalid.
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm1', env.getNow())).toBe(false);
    const remainingM2 = env.buffer.getMessage(GUILD_A, CH_1, 'm2', env.getNow());
    expect(remainingM2).not.toBeNull();
    expect(remainingM2?.replyTo).toBeNull();
    expect(env.userCooldowns.isActive(GUILD_A, 'mention_user', userA, env.getNow())).toBe(false);
    expect(env.userCooldowns.isActive(GUILD_A, 'cmd_user', userA, env.getNow())).toBe(false);
    expect(env.manager.validateManifest(sharedBefore.value.manifest.id)).toEqual({
      valid: false,
      reason: 'member_opted_out',
    });

    sharedBefore.value.release();
    env.close();
  });
});

describe('MessageUpdate, Delete Retention, BulkDelete & Cross-Channel Boundaries', () => {
  it('retains deleted and bulk-deleted messages, reply snippets, and manifests while enforcing edits and TTL eviction', () => {
    const env = makeEnv();

    env.manager.ingestMessage(
      makeMsg({ messageId: 'm1', authorId: 'u1', content: 'first joke', createdAtMs: env.getNow() }),
    );
    env.manager.ingestMessage(
      makeMsg({
        messageId: 'm2',
        authorId: 'u2',
        content: 'haha good one',
        createdAtMs: env.getNow() + 100,
        reference: {
          guildId: GUILD_A,
          channelId: CH_1,
          messageId: 'm1',
          authorId: 'u1',
          authorDisplayName: 'U1',
          content: 'first joke',
        },
      }),
    );

    const ctx1 = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_autonomous',
      triggerMessageId: 'm2',
    });
    expect(ctx1.ok).toBe(true);
    if (!ctx1.ok) return;

    // 1) Single Discord deletion retains m1, m2.replyTo snippet, and manifest validity!
    const singleDel = env.manager.handleMessageDelete(GUILD_A, CH_1, 'm1');
    expect(singleDel).toEqual({ removed: false, invalidatedManifests: 0, retained: true });
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm1', env.getNow())).toBe(true);
    expect(env.buffer.getMessage(GUILD_A, CH_1, 'm2', env.getNow())?.replyTo?.snippet).toBe('first joke');
    expect(env.manager.isManifestValid(ctx1.value.manifest.id)).toBe(true);

    // 2) Normal edit updates text + replyTo snippet AND invalidates pre-edit manifest.
    const editOk = env.manager.handleMessageUpdate({
      guildId: GUILD_A,
      channelId: CH_1,
      channelType: 'GuildText',
      messageId: 'm1',
      authorId: 'u1',
      isPartial: false,
      content: 'edited safer joke',
    });
    expect(editOk.action).toBe('updated');
    expect(editOk.invalidatedManifests).toBe(1);
    expect(env.manager.validateManifest(ctx1.value.manifest.id)).toEqual({
      valid: false,
      reason: 'message_edited',
    });
    expect(env.buffer.getMessage(GUILD_A, CH_1, 'm2', env.getNow())?.replyTo?.snippet).toBe('edited safer joke');
    ctx1.value.release();

    // 3) Unsafe edit flags message unsafe, invalidates context, and blocks subsequent retrieval.
    const unsafeEdit = env.manager.handleMessageUpdate({
      guildId: GUILD_A,
      channelId: CH_1,
      channelType: 'GuildText',
      messageId: 'm1',
      authorId: 'u1',
      isPartial: false,
      content: 'grandmother is in icu hospital now',
    });
    expect(unsafeEdit.action).toBe('updated');
    expect(env.manager.retrieveSharedContext({ guildId: GUILD_A, channelId: CH_1, mode: 'shared_mention' })).toMatchObject(
      { ok: false, reason: 'safety_blocked' },
    );

    // Clear unsafe m1 via safe edit back to normal banter, then verify partial edit still fails closed.
    env.manager.handleMessageUpdate({
      guildId: GUILD_A,
      channelId: CH_1,
      channelType: 'GuildText',
      messageId: 'm1',
      authorId: 'u1',
      isPartial: false,
      content: 'back to normal banter',
    });

    const ctx2 = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_mention',
      triggerMessageId: 'm2',
    });
    expect(ctx2.ok).toBe(true);
    if (!ctx2.ok) return;
    const partialEdit = env.manager.handleMessageUpdate({
      guildId: GUILD_A,
      channelId: CH_1,
      channelType: 'GuildText',
      messageId: 'm2',
      isPartial: true,
    });
    expect(partialEdit.action).toBe('removed');
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm2', env.getNow())).toBe(false);
    expect(env.manager.validateManifest(ctx2.value.manifest.id)).toEqual({
      valid: false,
      reason: 'message_edited_partial',
    });
    ctx2.value.release();

    // 4) Bulk delete leaves previously ingested messages and reply snippets intact in RAM + manifests valid.
    env.manager.handleMessageUpdate({
      guildId: GUILD_A,
      channelId: CH_1,
      channelType: 'GuildText',
      messageId: 'm1',
      authorId: 'u1',
      isPartial: false,
      content: 'clean',
    });
    env.manager.ingestMessage(makeMsg({ messageId: 'b1', authorId: 'u1', content: 'bulk one', createdAtMs: env.getNow() + 200 }));
    env.manager.ingestMessage(
      makeMsg({
        messageId: 'b2',
        authorId: 'u2',
        content: 'bulk two',
        createdAtMs: env.getNow() + 300,
        reference: {
          guildId: GUILD_A,
          channelId: CH_1,
          messageId: 'b1',
          authorId: 'u1',
          authorDisplayName: 'U1',
          content: 'bulk one',
        },
      }),
    );
    const ctxBulk = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_autonomous',
      triggerMessageId: 'b2',
    });
    expect(ctxBulk.ok).toBe(true);
    if (!ctxBulk.ok) return;

    const bulk = env.manager.handleMessageBulkDelete(GUILD_A, CH_1, ['b1', 'b2', 'uncached-id']);
    expect(bulk).toEqual({ removedCount: 0, invalidatedManifests: 0, retainedCount: 2 });
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'b1', env.getNow())).toBe(true);
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'b2', env.getNow())).toBe(true);
    expect(env.buffer.getMessage(GUILD_A, CH_1, 'b2', env.getNow())?.replyTo?.snippet).toBe('bulk one');
    expect(env.manager.isManifestValid(ctxBulk.value.manifest.id)).toBe(true);

    // 5) Buffer capacity (25-msg ring limit) still evicts deleted-on-Discord messages cleanly.
    for (let i = 0; i < 25; i += 1) {
      env.manager.ingestMessage(
        makeMsg({
          messageId: `cap-${i}`,
          authorId: 'u1',
          content: `capacity push ${i}`,
          createdAtMs: env.getNow() + 400 + i,
        }),
      );
    }
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'b1', env.getNow())).toBe(false);
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'b2', env.getNow())).toBe(false);
    expect(env.manager.validateManifest(ctxBulk.value.manifest.id)).toEqual({
      valid: false,
      reason: 'source_expired',
    });
    ctxBulk.value.release();

    // 6) Normal TTL expiration (30 min) still evicts deleted-on-Discord messages cleanly.
    env.manager.ingestMessage(makeMsg({ messageId: 'ttl-del', authorId: 'u1', content: 'ephemeral delete test', createdAtMs: env.getNow() + 500 }));
    env.manager.handleMessageDelete(GUILD_A, CH_1, 'ttl-del');
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'ttl-del', env.getNow())).toBe(true);
    env.advanceTime(30 * 60 * 1000 + 600);
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'ttl-del', env.getNow())).toBe(false);

    env.close();
  });

  it('ignores cross-channel references, forwards, non-allowlisted channels, threads, and bots', () => {
    const env = makeEnv();

    expect(env.manager.ingestMessage(makeMsg({ channelId: 'not-allowlisted' })).accepted).toBe(false);
    expect(env.manager.ingestMessage(makeMsg({ channelType: 'PublicThread' })).accepted).toBe(false);
    expect(env.manager.ingestMessage(makeMsg({ isBot: true })).accepted).toBe(false);
    expect(env.manager.ingestMessage(makeMsg({ guildId: '' })).accepted).toBe(false);

    // Cross-channel reference and forwarded snapshots are stripped (never enter replyTo).
    const crossRef = env.manager.ingestMessage(
      makeMsg({
        messageId: 'cross-1',
        authorId: 'u1',
        content: 'look at this',
        reference: {
          guildId: GUILD_A,
          channelId: 'secret-mod-channel',
          messageId: 'sec-1',
          authorId: 'mod1',
          authorDisplayName: 'Mod',
          content: 'secret staff text',
        },
      }),
    );
    expect(crossRef.accepted).toBe(true);
    expect(env.buffer.getMessage(GUILD_A, CH_1, 'cross-1', env.getNow())?.replyTo).toBeNull();

    env.close();
  });
});

describe('M2 Priority Queue Integration, Emergency Stop & Phase 2A Command Hooks', () => {
  it('keeps queued M2 Ollama chat valid across Discord delete, while cancelling on genuine opt-out invalidation', async () => {
    const env = makeEnv();
    env.channelAllowlist.add(GUILD_A, CH_2, OWNER_ID);
    env.manager.ingestMessage(makeMsg({ guildId: GUILD_A, channelId: CH_1, messageId: 'm-active', authorId: 'u1', content: 'first msg' }));
    env.manager.ingestMessage(makeMsg({ guildId: GUILD_A, channelId: CH_1, messageId: 'm-deleted-trigger', authorId: 'u2', content: 'embarrassing msg deleted on discord' }));
    env.manager.ingestMessage(makeMsg({ guildId: GUILD_A, channelId: CH_2, messageId: 'm-optout-trigger', authorId: 'u3', content: 'user3 opts out while queued' }));

    const deletedTriggerCtx = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_mention',
      triggerMessageId: 'm-deleted-trigger',
    });
    const optOutCtx = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_2,
      mode: 'shared_mention',
      triggerMessageId: 'm-optout-trigger',
    });
    expect(deletedTriggerCtx.ok).toBe(true);
    expect(optOutCtx.ok).toBe(true);
    if (!deletedTriggerCtx.ok || !optOutCtx.ok) return;

    let releaseFirst!: () => void;
    let fetchCalls = 0;
    globalThis.fetch = ((_url: unknown, init?: { body?: unknown }) => {
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
      const tag = body.messages?.[0]?.content ?? '';
      if (tag === 'blocker') {
        return new Promise<Response>((resolve) => {
          releaseFirst = () =>
            resolve(
              new Response(JSON.stringify({ message: { content: 'blocker-done' } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ message: { content: `replied:${tag}` } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as typeof globalThis.fetch;

    const ollama = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });
    const blocker = ollama.chat({ messages: [{ role: 'user', content: 'blocker' }] });
    await Promise.resolve();

    const retainedChat = ollama.chat(
      { messages: [{ role: 'user', content: 'deleted-still-valid' }] },
      { priority: 'interactive', isStale: () => !env.manager.isManifestValid(deletedTriggerCtx.value.manifest.id) },
    );
    const optedOutChat = ollama.chat(
      { messages: [{ role: 'user', content: 'optout-cancelled' }] },
      { priority: 'interactive', isStale: () => !env.manager.isManifestValid(optOutCtx.value.manifest.id) },
    );

    // 1) Deleting m-deleted-trigger on Discord keeps its manifest valid and completes HTTP call.
    env.manager.handleMessageDelete(GUILD_A, CH_1, 'm-deleted-trigger');
    // 2) Member opt-out of u3 genuinely invalidates optOutCtx and skips HTTP fetch before execution.
    env.memberPrivacy.optOut(GUILD_A, 'u3', 'Guild A');
    env.manager.lifecycleHooks.onMemberOptOut(GUILD_A, 'u3');

    releaseFirst();

    const [blockerRes, retainedRes, optedOutRes] = await Promise.all([blocker, retainedChat, optedOutChat]);
    expect(blockerRes).toMatchObject({ ok: true, content: 'blocker-done' });
    expect(retainedRes).toMatchObject({ ok: true, outcome: 'ok', content: 'replied:deleted-still-valid' });
    expect(optedOutRes).toMatchObject({ ok: false, outcome: 'stale', reason: 'stale_before_fetch' });
    expect(fetchCalls).toBe(2); // blocker + retainedChat ran; optedOutChat skipped HTTP fetch cleanly.

    deletedTriggerCtx.value.release();
    optOutCtx.value.release();
    env.close();
  });

  it('respects Emergency Stop, /channels remove, /observe off, and /quiet on hooks', async () => {
    const env = makeEnv();
    env.manager.ingestMessage(makeMsg({ messageId: 'm1', authorId: 'u1', content: 'banter line' }));
    const autoCtx = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_autonomous',
      triggerMessageId: 'm1',
    });
    const mentionCtx = env.manager.retrieveSharedContext({
      guildId: GUILD_A,
      channelId: CH_1,
      mode: 'shared_mention',
      triggerMessageId: 'm1',
    });
    expect(autoCtx.ok).toBe(true);
    expect(mentionCtx.ok).toBe(true);
    if (!autoCtx.ok || !mentionCtx.ok) return;

    // 1) Emergency Stop blocks new ingest/retrieval AND fails manifest validation cleanly.
    env.emergencyStop.activate(OWNER_ID, 'stop test', null, 'dm', 'owner');
    expect(env.manager.ingestMessage(makeMsg({ messageId: 'm2' })).accepted).toBe(false);
    expect(env.manager.validateManifest(mentionCtx.value.manifest.id)).toEqual({
      valid: false,
      reason: 'emergency_stop',
    });
    const req = env.emergencyStop.requestResume(OWNER_ID, 'dm');
    if (req.ok) env.emergencyStop.confirmResume(OWNER_ID, req.challenge.code, 'dm', null, 'owner');
    expect(env.manager.isManifestValid(mentionCtx.value.manifest.id)).toBe(true);

    // 2) /quiet state:on invalidates autonomous manifests while keeping buffer + mention manifest alive!
    const botDeps: BotDependencies = {
      config: {
        nodeEnv: 'test',
        discord: { token: 'test-token-placeholder', clientId: BOT_ID, ownerId: OWNER_ID },
        ollama: { url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 1000 },
        database: { path: ':memory:' },
        logLevel: 'info',
      },
      logger: createSilentLogger(),
      db: env.db,
      guildSettings: env.guildSettings,
      channelAllowlist: env.channelAllowlist,
      memberPrivacy: env.memberPrivacy,
      botState: new BotStateStore(env.db),
      audit: new AuditLog(env.db),
      emergencyStop: env.emergencyStop,
      ollama: { model: 'qwen3:4b' } as unknown as BotDependencies['ollama'],
      conversationHooks: env.manager.lifecycleHooks,
      startedAt: env.getNow(),
    };

    const runAdmin = async (cmdName: 'quiet' | 'channels' | 'observe', opts: { str?: string; sub?: string }) => {
      const interaction = {
        guildId: GUILD_A,
        guild: { name: 'Guild A' },
        user: { id: OWNER_ID },
        memberPermissions: { has: (f: bigint) => f === PermissionFlagsBits.ManageGuild },
        options: {
          getString: () => opts.str ?? null,
          getSubcommand: () => opts.sub ?? 'remove',
          getChannel: () => ({ id: CH_1, guildId: GUILD_A }),
        },
        reply: async () => undefined,
      } as unknown as ChatInputCommandInteraction;

      if (cmdName === 'quiet') await quietCommand.execute({ interaction, deps: botDeps });
      if (cmdName === 'channels') await channelsCommand.execute({ interaction, deps: botDeps });
      if (cmdName === 'observe') await observeCommand.execute({ interaction, deps: botDeps });
    };

    await runAdmin('quiet', { str: 'on' });
    expect(env.manager.validateManifest(autoCtx.value.manifest.id)).toEqual({ valid: false, reason: 'quiet_enabled' });
    expect(env.manager.isManifestValid(mentionCtx.value.manifest.id)).toBe(true);

    // 3) /channels remove clears channel buffer and invalidates mention manifest too.
    await runAdmin('channels', { sub: 'remove' });
    expect(env.buffer.hasMessage(GUILD_A, CH_1, 'm1', env.getNow())).toBe(false);
    expect(env.manager.validateManifest(mentionCtx.value.manifest.id)).toEqual({
      valid: false,
      reason: 'channel_removed',
    });

    // 4) /observe state:off clears remaining guild channels cleanly.
    env.channelAllowlist.add(GUILD_A, CH_2, OWNER_ID);
    env.manager.ingestMessage(makeMsg({ channelId: CH_2, messageId: 'm-ch2', content: 'in ch2' }));
    expect(env.buffer.hasMessage(GUILD_A, CH_2, 'm-ch2', env.getNow())).toBe(true);
    await runAdmin('observe', { str: 'off' });
    expect(env.buffer.hasMessage(GUILD_A, CH_2, 'm-ch2', env.getNow())).toBe(false);

    autoCtx.value.release();
    mentionCtx.value.release();
    env.close();
  });
});
