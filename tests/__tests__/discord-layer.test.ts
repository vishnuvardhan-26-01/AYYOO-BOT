import { EventEmitter } from 'node:events';
import { Events, MessageFlags, PermissionFlagsBits } from 'discord.js';
import type { ButtonInteraction, ChatInputCommandInteraction, Client, Interaction } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { channelsCommand } from '../../src/bot/commands/channels.js';
import { helpCommand, resetHelpButtonDebounceForTests } from '../../src/bot/commands/help.js';
import { observeCommand } from '../../src/bot/commands/observe.js';
import { quietCommand } from '../../src/bot/commands/quiet.js';
import { reportCommand } from '../../src/bot/commands/report.js';
import { roastLevelCommand } from '../../src/bot/commands/roast-level.js';
import { setupCommand } from '../../src/bot/commands/setup.js';
import { statusCommand } from '../../src/bot/commands/status.js';
import { attachShardLifecycleListeners } from '../../src/bot/gateway-message-handler.js';
import { handleInteraction } from '../../src/bot/interaction-router.js';
import type { OllamaHealth } from '../../src/ai/ollama.js';
import type { BotDependencies, SlashCommand } from '../../src/bot/types.js';
import type { AppConfig } from '../../src/config/environment.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createLogger, createSilentLogger } from '../../src/utils/logger.js';

const OWNER_ID = '900000000000000001';
const ADMIN_ID = '800000000000000002';
const MEMBER_ID = '700000000000000003';
const GUILD_ID = '12345678901234567890';
const GUILD_B_ID = '22345678901234567890';

interface ReplyCapture {
  content: string;
  ephemeral: boolean;
  componentsCount: number;
}

interface StubOptions {
  commandName?: string;
  guildId?: string | null;
  userId?: string;
  isAdmin?: boolean;
  strings?: Record<string, string>;
  integers?: Record<string, number>;
  channels?: Record<string, { id: string; guildId?: string }>;
  cachedGuildChannels?: string[];
  subcommand?: string;
}

function makeDeps(
  ownerId: string | null = OWNER_ID,
  ollamaHealthOverride?: () => Promise<OllamaHealth>,
): {
  deps: BotDependencies;
  cleanup: () => void;
} {
  const db = openDatabase({ path: ':memory:' });
  const guildSettings = new GuildSettingsStore(db);
  const channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
  const memberPrivacy = new MemberPrivacyStore(db, guildSettings);
  const audit = new AuditLog(db);
  const botState = new BotStateStore(db);

  const config: AppConfig = {
    nodeEnv: 'test',
    discord: {
      token: 'test-token-placeholder',
      clientId: '12345678901234567890',
      ...(ownerId === null ? {} : { ownerId }),
    },
    ollama: { url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 1000 },
    database: { path: ':memory:' },
    logLevel: 'info',
  };

  const healthImpl =
    ollamaHealthOverride ?? (async () => ({ available: false as const, model: 'qwen3:4b', error: 'stubbed offline' }));

  const deps: BotDependencies = {
    config,
    logger: createSilentLogger(),
    db,
    guildSettings,
    channelAllowlist,
    memberPrivacy,
    botState,
    audit,
    emergencyStop: new EmergencyStopService(botState, audit, { db }),
    ollama: {
      model: 'qwen3:4b',
      health: healthImpl,
      cachedHealth: healthImpl,
    } as unknown as BotDependencies['ollama'],
    startedAt: Date.now(),
  };

  return { deps, cleanup: () => closeDatabase(db) };
}

function makeInteraction(options: StubOptions = {}): {
  interaction: ChatInputCommandInteraction;
  replies: ReplyCapture[];
  edits: string[];
  calls: string[];
  deferFlags: Array<number | undefined>;
} {
  const replies: ReplyCapture[] = [];
  const edits: string[] = [];
  const calls: string[] = [];
  const deferFlags: Array<number | undefined> = [];
  const { commandName = 'setup', guildId = GUILD_ID, userId = OWNER_ID } = options;

  const cacheSet = options.cachedGuildChannels ? new Set(options.cachedGuildChannels) : null;

  const interaction = {
    commandName,
    guildId,
    createdTimestamp: Date.now() - 42,
    guild: {
      name: 'Test Guild',
      ...(cacheSet
        ? { channels: { cache: { has: (id: string) => cacheSet.has(id) } } }
        : {}),
    },
    user: { id: userId },
    memberPermissions: {
      has: (flag: bigint) => (options.isAdmin ?? true) && flag === PermissionFlagsBits.ManageGuild,
    },
    isChatInputCommand: () => true,
    isButton: () => false,
    inGuild: () => guildId !== null,
    deferred: false,
    replied: false,
    options: {
      getString: (name: string) => options.strings?.[name] ?? null,
      getInteger: (name: string) => options.integers?.[name] ?? null,
      getChannel: (name: string) => options.channels?.[name] ?? null,
      getSubcommand: () => options.subcommand ?? 'view',
    },
    deferReply: async (payload?: { flags?: number }) => {
      calls.push('deferReply');
      deferFlags.push(payload?.flags);
      (interaction as { deferred: boolean }).deferred = true;
      return undefined;
    },
    reply: async (payload: { content: string; flags?: number; components?: unknown[] }) => {
      calls.push('reply');
      replies.push({
        content: payload.content,
        ephemeral: payload.flags === MessageFlags.Ephemeral,
        componentsCount: payload.components?.length ?? 0,
      });
      return undefined;
    },
    editReply: async (payload: { content: string }) => {
      calls.push('editReply');
      edits.push(payload.content);
      return undefined;
    },
    followUp: async (payload: { content: string }) => {
      calls.push('followUp');
      replies.push({ content: payload.content, ephemeral: true, componentsCount: 0 });
      return undefined;
    },
  } as unknown as ChatInputCommandInteraction;

  return { interaction, replies, edits, calls, deferFlags };
}

function makeButtonInteraction(options: {
  customId: string;
  userId?: string;
  guildId?: string | null;
  isAdmin?: boolean;
}): {
  interaction: ButtonInteraction;
  replies: ReplyCapture[];
  updates: Array<{ content: string; componentsCount: number }>;
} {
  const replies: ReplyCapture[] = [];
  const updates: Array<{ content: string; componentsCount: number }> = [];
  const { customId, userId = MEMBER_ID, guildId = GUILD_ID, isAdmin = false } = options;

  const interaction = {
    customId,
    guildId,
    guild: { name: 'Test Guild' },
    user: { id: userId },
    memberPermissions: {
      has: (flag: bigint) => isAdmin && flag === PermissionFlagsBits.ManageGuild,
    },
    isChatInputCommand: () => false,
    isButton: () => true,
    inGuild: () => guildId !== null,
    deferred: false,
    replied: false,
    reply: async (payload: { content: string; flags?: number; components?: unknown[] }) => {
      replies.push({
        content: payload.content,
        ephemeral: payload.flags === MessageFlags.Ephemeral,
        componentsCount: payload.components?.length ?? 0,
      });
      return undefined;
    },
    update: async (payload: { content: string; components?: unknown[] }) => {
      updates.push({
        content: payload.content,
        componentsCount: payload.components?.length ?? 0,
      });
      return undefined;
    },
  } as unknown as ButtonInteraction;

  return { interaction, replies, updates };
}

beforeEach(() => {
  resetHelpButtonDebounceForTests();
});

describe('interaction router', () => {
  it('answers unknown commands instead of staying silent', async () => {
    const { deps, cleanup } = makeDeps();
    const { interaction, replies } = makeInteraction({ commandName: 'nope' });

    await handleInteraction(interaction as unknown as Interaction, deps);

    expect(replies).toHaveLength(1);
    expect(replies[0]?.content).toContain('not registered');
    expect(replies[0]?.ephemeral).toBe(true);

    cleanup();
  });

  it('refuses slash commands outside a guild', async () => {
    const { deps, cleanup } = makeDeps();
    const { interaction, replies } = makeInteraction({ guildId: null });

    await handleInteraction(interaction as unknown as Interaction, deps);

    expect(replies[0]?.content).toContain('only work inside a server');
    cleanup();
  });

  it('ignores unsupported interaction types', async () => {
    const { deps, cleanup } = makeDeps();
    const unknown = { isChatInputCommand: () => false, isButton: () => false } as unknown as Interaction;

    await expect(handleInteraction(unknown, deps)).resolves.toBeUndefined();
    cleanup();
  });

  it('contains a command exception and still answers the user', async () => {
    const { deps, cleanup } = makeDeps();
    const { interaction, replies } = makeInteraction({ commandName: 'status' });

    const mutable = statusCommand as unknown as { execute: SlashCommand['execute'] };
    const original = mutable.execute;
    mutable.execute = async () => {
      throw new Error('boom');
    };

    try {
      await handleInteraction(interaction as unknown as Interaction, deps);
    } finally {
      mutable.execute = original;
    }

    expect(replies[0]?.content).toContain('failed on my side');
    cleanup();
  });
});

describe('owner cross-guild override and admin-only runtime enforcement', () => {
  it('denies ordinary members on /setup and /report with zero database mutations', async () => {
    const { deps, cleanup } = makeDeps();

    const setupRun = makeInteraction({ commandName: 'setup', userId: MEMBER_ID, isAdmin: false });
    await setupCommand.execute({ interaction: setupRun.interaction, deps });
    expect(setupRun.deferFlags).toEqual([MessageFlags.Ephemeral]);
    expect(setupRun.calls).toEqual(['deferReply', 'editReply']);
    expect(setupRun.replies).toHaveLength(0);
    expect(setupRun.edits[0]).toContain('Permission denied');

    const reportRun = makeInteraction({ commandName: 'report', userId: MEMBER_ID, isAdmin: false });
    await reportCommand.execute({ interaction: reportRun.interaction, deps });
    expect(reportRun.replies[0]?.ephemeral).toBe(true);
    expect(reportRun.replies[0]?.content).toContain('Permission denied');

    expect(deps.guildSettings.count()).toBe(0);
    expect(deps.audit.count()).toBe(0);
    cleanup();
  });

  it('does not insert a guild_settings row on /setup read-only inspection and scopes /report by authority', async () => {
    const { deps, cleanup } = makeDeps(OWNER_ID);

    // Seed an audit entry in GUILD_B so we can verify guild_admin in GUILD_ID only sees GUILD_ID metrics.
    deps.guildSettings.setObservation(GUILD_B_ID, true);
    deps.audit.record({ guildId: GUILD_B_ID, actorId: ADMIN_ID, action: 'observation.enable' });

    const setupAdmin = makeInteraction({ commandName: 'setup', userId: ADMIN_ID, isAdmin: true, guildId: GUILD_ID });
    await setupCommand.execute({ interaction: setupAdmin.interaction, deps });
    expect(setupAdmin.deferFlags).toEqual([MessageFlags.Ephemeral]);
    expect(setupAdmin.calls).toEqual(['deferReply', 'editReply']);
    expect(setupAdmin.edits[0]).toContain('Setup & Configuration');
    // Only GUILD_B_ID exists; GUILD_ID was NOT inserted by read-only /setup.
    expect(deps.guildSettings.peek(GUILD_ID).persisted).toBe(false);
    expect(deps.guildSettings.count()).toBe(1);

    const adminReport = makeInteraction({ commandName: 'report', userId: ADMIN_ID, isAdmin: true, guildId: GUILD_ID });
    await reportCommand.execute({ interaction: adminReport.interaction, deps });
    expect(adminReport.edits[0]).toContain('Guild audited changes: **0**');
    expect(adminReport.edits[0]).not.toContain('Servers tracked');

    const ownerReport = makeInteraction({ commandName: 'report', userId: OWNER_ID, isAdmin: false, guildId: GUILD_ID });
    await reportCommand.execute({ interaction: ownerReport.interaction, deps });
    expect(ownerReport.edits[0]).toContain('Servers tracked: **1**');
    expect(ownerReport.edits[0]).toContain('Audited control changes (guild / global)');

    cleanup();
  });

  it('allows DISCORD_OWNER_ID across distinct guilds independently without ManageGuild and audits owner_override', async () => {
    const { deps, cleanup } = makeDeps(OWNER_ID);

    const observeA = makeInteraction({
      commandName: 'observe',
      guildId: GUILD_ID,
      userId: OWNER_ID,
      isAdmin: false,
      strings: { state: 'on' },
    });
    await observeCommand.execute({ interaction: observeA.interaction, deps });
    expect(deps.guildSettings.peek(GUILD_ID).observationEnabled).toBe(true);
    expect(deps.guildSettings.peek(GUILD_B_ID).observationEnabled).toBe(false);
    expect(deps.audit.recent(1)[0]?.actorAuthority).toBe('owner_override');

    const roastB = makeInteraction({
      commandName: 'roast-level',
      guildId: GUILD_B_ID,
      userId: OWNER_ID,
      isAdmin: false,
      integers: { level: 3 },
    });
    await roastLevelCommand.execute({ interaction: roastB.interaction, deps });
    expect(deps.guildSettings.peek(GUILD_B_ID).roastLevel).toBe(3);
    expect(deps.guildSettings.peek(GUILD_ID).roastLevel).toBe(5);
    expect(deps.audit.recent(1)[0]?.actorAuthority).toBe('owner_override');

    cleanup();
  });
});

describe('non-admin read-only status controls and atomic mutation rollback', () => {
  it('returns current status and admin-contact instructions with zero DB mutations or temp pauses', async () => {
    const { deps, cleanup } = makeDeps();

    const obs = makeInteraction({ userId: MEMBER_ID, isAdmin: false, strings: { state: 'on' } });
    await observeCommand.execute({ interaction: obs.interaction, deps });
    expect(obs.replies[0]?.content).toContain('Observation is currently **OFF**');
    expect(obs.replies[0]?.content).toContain('Contact a server administrator');

    const ch = makeInteraction({
      userId: MEMBER_ID,
      isAdmin: false,
      subcommand: 'add',
      channels: { channel: { id: '555', guildId: GUILD_ID } },
    });
    await channelsCommand.execute({ interaction: ch.interaction, deps });
    expect(ch.replies[0]?.content).toContain('Allowlisted channels: **none**');
    expect(ch.replies[0]?.content).toContain('Contact a server administrator');

    const q = makeInteraction({ userId: MEMBER_ID, isAdmin: false, strings: { state: 'on' } });
    await quietCommand.execute({ interaction: q.interaction, deps });
    expect(q.replies[0]?.content).toContain('Quiet mode is currently **OFF**');
    expect(q.replies[0]?.content).toContain('Contact a server administrator');

    const rl = makeInteraction({ userId: MEMBER_ID, isAdmin: false, integers: { level: 3 } });
    await roastLevelCommand.execute({ interaction: rl.interaction, deps });
    expect(rl.replies[0]?.content).toContain('Level 5 — Unhinged');
    expect(rl.replies[0]?.content).toContain('Contact a server administrator');

    expect(deps.guildSettings.count()).toBe(0);
    expect(deps.audit.count()).toBe(0);
    cleanup();
  });

  it('rejects cross-guild channels on /channels add and invalid roast-level integers', async () => {
    const { deps, cleanup } = makeDeps();

    const foreignWithGuildId = makeInteraction({
      userId: ADMIN_ID,
      isAdmin: true,
      subcommand: 'add',
      channels: { channel: { id: '999', guildId: GUILD_B_ID } },
    });
    await channelsCommand.execute({ interaction: foreignWithGuildId.interaction, deps });
    expect(foreignWithGuildId.replies[0]?.content).toContain('belonging to this server');
    expect(deps.channelAllowlist.count(GUILD_ID)).toBe(0);

    const foreignNotInCache = makeInteraction({
      userId: ADMIN_ID,
      isAdmin: true,
      subcommand: 'add',
      channels: { channel: { id: '999' } },
      cachedGuildChannels: ['101', '102'],
    });
    await channelsCommand.execute({ interaction: foreignNotInCache.interaction, deps });
    expect(foreignNotInCache.replies[0]?.content).toContain('belonging to this server');

    const badRoast = makeInteraction({ userId: ADMIN_ID, isAdmin: true, integers: { level: 1 } });
    await roastLevelCommand.execute({ interaction: badRoast.interaction, deps });
    expect(badRoast.replies[0]?.content).toContain('Invalid roast level');
    expect(deps.guildSettings.count()).toBe(0);

    cleanup();
  });

  it('rolls back guild/channel/privacy mutations atomically when audit logging fails', async () => {
    const { deps, cleanup } = makeDeps();

    const mutableAudit = deps.audit as unknown as { record: () => void };
    mutableAudit.record = () => {
      throw new Error('audit failure');
    };

    await expect(
      observeCommand.execute({
        interaction: makeInteraction({ userId: ADMIN_ID, isAdmin: true, strings: { state: 'on' } }).interaction,
        deps,
      }),
    ).rejects.toThrow('audit failure');
    expect(deps.guildSettings.peek(GUILD_ID).observationEnabled).toBe(false);
    expect(deps.guildSettings.count()).toBe(0);

    await expect(
      channelsCommand.execute({
        interaction: makeInteraction({
          userId: ADMIN_ID,
          isAdmin: true,
          subcommand: 'add',
          channels: { channel: { id: '777', guildId: GUILD_ID } },
        }).interaction,
        deps,
      }),
    ).rejects.toThrow('audit failure');
    expect(deps.channelAllowlist.count(GUILD_ID)).toBe(0);

    await expect(
      handleInteraction(
        makeButtonInteraction({
          customId: `help_privacy:opt_out_confirm:${MEMBER_ID}`,
          userId: MEMBER_ID,
        }).interaction as unknown as Interaction,
        deps,
      ),
    ).resolves.toBeUndefined(); // contained by router
    expect(deps.memberPrivacy.isOptedOut(GUILD_ID, MEMBER_ID)).toBe(false);

    cleanup();
  });
});

describe('/status and /help privacy controls', () => {
  it('/status defers before checking cachedHealth() and replies with sanitized public output', async () => {
    let cachedCalled = false;
    const { deps, cleanup } = makeDeps(OWNER_ID, async () => {
      cachedCalled = true;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { available: false, model: 'qwen3:4b', error: 'secret internal url' };
    });

    const { interaction, replies, edits } = makeInteraction({
      commandName: 'status',
      userId: MEMBER_ID,
      isAdmin: false,
    });

    await statusCommand.execute({ interaction, deps });

    expect(cachedCalled).toBe(true);
    expect(interaction.deferred).toBe(true);
    expect(replies).toHaveLength(0);
    expect(edits).toHaveLength(1);

    const text = edits[0] ?? '';
    expect(text).toContain('Server Status');
    expect(text).toContain('Observation: **OFF**');
    expect(text).toContain('AI engine: **Offline**');
    expect(text).toContain('Safety filter: **Active**');
    expect(text).not.toContain(OWNER_ID);
    expect(text).not.toContain('Schema version');
    expect(text).not.toContain('secret internal url');
    expect(deps.guildSettings.count()).toBe(0);

    cleanup();
  });

  it('/status distinguishes Busy, Offline, Available, and Model Unavailable states cleanly', async () => {
    const busyEnv = makeDeps(OWNER_ID, async () => ({
      available: false,
      model: 'qwen3:4b',
      busy: true,
      error: 'Ollama queue is busy; try again shortly',
    }));
    const busyRun = makeInteraction({ commandName: 'status', userId: MEMBER_ID, isAdmin: false });
    await statusCommand.execute({ interaction: busyRun.interaction, deps: busyEnv.deps });
    expect(busyRun.edits[0]).toContain('AI engine: **Busy**');
    expect(busyRun.edits[0]).not.toContain('Offline');
    busyEnv.cleanup();

    const availEnv = makeDeps(OWNER_ID, async () => ({
      available: true,
      version: '0.40.13',
      model: 'qwen3:4b',
      modelPresent: true,
    }));
    const availRun = makeInteraction({ commandName: 'status', userId: MEMBER_ID, isAdmin: false });
    await statusCommand.execute({ interaction: availRun.interaction, deps: availEnv.deps });
    expect(availRun.edits[0]).toContain('AI engine: **Available**');
    availEnv.cleanup();

    const missingModelEnv = makeDeps(OWNER_ID, async () => ({
      available: true,
      version: '0.40.13',
      model: 'qwen3:4b',
      modelPresent: false,
    }));
    const missingRun = makeInteraction({ commandName: 'status', userId: MEMBER_ID, isAdmin: false });
    await statusCommand.execute({ interaction: missingRun.interaction, deps: missingModelEnv.deps });
    expect(missingRun.edits[0]).toContain('AI engine: **Model Unavailable**');
    missingModelEnv.cleanup();
  });

  it('/help lets users confirm Step 2 opt-out immediately after Step 1 prompt while debouncing rapid toggles', async () => {
    const { deps, cleanup } = makeDeps();

    const helpRun = makeInteraction({ commandName: 'help', userId: MEMBER_ID, isAdmin: false });
    await helpCommand.execute({ interaction: helpRun.interaction, deps });
    expect(helpRun.replies[0]?.ephemeral).toBe(true);
    expect(helpRun.replies[0]?.componentsCount).toBe(1);
    expect(deps.guildSettings.count()).toBe(0);

    // Other user cannot click someone else's privacy button.
    const hijack = makeButtonInteraction({
      customId: `help_privacy:opt_out_prompt:${MEMBER_ID}`,
      userId: ADMIN_ID,
    });
    await handleInteraction(hijack.interaction as unknown as Interaction, deps);
    expect(hijack.replies[0]?.content).toContain('Use `/help` yourself');

    // Step 1 prompt -> Step 2 confirm IMMEDIATELY (no debounce reset required!)
    const promptClick = makeButtonInteraction({
      customId: `help_privacy:opt_out_prompt:${MEMBER_ID}`,
      userId: MEMBER_ID,
    });
    await handleInteraction(promptClick.interaction as unknown as Interaction, deps);
    expect(promptClick.updates[0]?.content).toContain('Confirm Personal-Memory Opt-Out');
    expect(deps.memberPrivacy.isOptedOut(GUILD_ID, MEMBER_ID)).toBe(false);

    const confirmClick = makeButtonInteraction({
      customId: `help_privacy:opt_out_confirm:${MEMBER_ID}`,
      userId: MEMBER_ID,
    });
    await handleInteraction(confirmClick.interaction as unknown as Interaction, deps);
    expect(deps.memberPrivacy.isOptedOut(GUILD_ID, MEMBER_ID)).toBe(true);
    expect(deps.memberPrivacy.isOptedOut(GUILD_B_ID, MEMBER_ID)).toBe(false);
    expect(deps.audit.recent(1)[0]?.action).toBe('memory.opt_out');

    // Immediate opt-in right after completed opt-out is debounced.
    const rapidOptIn = makeButtonInteraction({
      customId: `help_privacy:opt_in:${MEMBER_ID}`,
      userId: MEMBER_ID,
    });
    await handleInteraction(rapidOptIn.interaction as unknown as Interaction, deps);
    expect(rapidOptIn.replies[0]?.content).toContain('wait a few seconds');
    expect(deps.memberPrivacy.isOptedOut(GUILD_ID, MEMBER_ID)).toBe(true);

    resetHelpButtonDebounceForTests();

    const optInClick = makeButtonInteraction({
      customId: `help_privacy:opt_in:${MEMBER_ID}`,
      userId: MEMBER_ID,
    });
    await handleInteraction(optInClick.interaction as unknown as Interaction, deps);
    expect(deps.memberPrivacy.isOptedOut(GUILD_ID, MEMBER_ID)).toBe(false);
    expect(deps.audit.recent(1)[0]?.action).toBe('memory.opt_in');

    cleanup();
  });
});

describe('M8.1 diagnostics, /setup defer-first ACK, and shard lifecycle logging', () => {
  it('/setup defers ephemerally before audit write or reply and preserves owner_override behavior', async () => {
    const { deps, cleanup } = makeDeps(OWNER_ID);
    const { interaction, replies, edits, calls, deferFlags } = makeInteraction({
      commandName: 'setup',
      userId: OWNER_ID,
      isAdmin: false,
      guildId: GUILD_ID,
    });

    await setupCommand.execute({ interaction, deps });

    expect(deferFlags).toEqual([MessageFlags.Ephemeral]);
    expect(calls).toEqual(['deferReply', 'editReply']);
    expect(replies).toHaveLength(0);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain('Setup & Configuration');
    expect(deps.audit.recent(1)[0]).toMatchObject({
      action: 'setup.inspect',
      actorAuthority: 'owner_override',
    });

    cleanup();
  });

  it('logs privacy-safe incoming slash interaction diagnostics without user IDs, secrets, or option content', async () => {
    const lines: string[] = [];
    const logger = createLogger('info', {
      destination: {
        write(line: string) {
          lines.push(line);
        },
      },
    });
    const { deps: baseDeps, cleanup } = makeDeps(OWNER_ID);
    const deps: BotDependencies = { ...baseDeps, logger };

    const { interaction } = makeInteraction({
      commandName: 'setup',
      userId: ADMIN_ID,
      isAdmin: true,
      guildId: GUILD_ID,
      strings: { subject: 'SENSITIVE_INPUT_MUST_NOT_LOG' },
    });

    await handleInteraction(interaction as unknown as Interaction, deps);

    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const received = parsed.find((entry) => entry.event === 'discord.interaction.received');
    expect(received).toBeDefined();
    expect(received).toMatchObject({
      event: 'discord.interaction.received',
      interactionType: 'chat_input',
      command: 'setup',
      guildId: GUILD_ID,
    });
    expect(typeof received?.interactionAgeMs).toBe('number');
    expect((received?.interactionAgeMs as number) >= 0).toBe(true);

    const combined = lines.join('\n');
    expect(combined).not.toContain(ADMIN_ID);
    expect(combined).not.toContain('test-token-placeholder');
    expect(combined).not.toContain('SENSITIVE_INPUT_MUST_NOT_LOG');

    cleanup();
  });

  it('logs ShardDisconnect, ShardReconnecting, and ShardResume (plus Emergency Stop warning) without leaking secrets', () => {
    const lines: string[] = [];
    const logger = createLogger('info', {
      destination: {
        write(line: string) {
          lines.push(line);
        },
      },
    });
    const { deps, cleanup } = makeDeps(OWNER_ID);
    const clientEmitter = new EventEmitter();

    attachShardLifecycleListeners(clientEmitter as unknown as Pick<Client, 'on'>, {
      logger,
      emergencyStop: deps.emergencyStop,
    });

    clientEmitter.emit(Events.ShardDisconnect, { code: 1006, reason: 'abnormal', wasClean: false }, 0);
    clientEmitter.emit(Events.ShardReconnecting, 0);
    clientEmitter.emit(Events.ShardResume, 0, 3);

    deps.emergencyStop.activate(OWNER_ID, 'test halt');
    clientEmitter.emit(Events.ShardResume, 0, 1);

    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'discord.shard.disconnect', shardId: 0, code: 1006, wasClean: false }),
        expect.objectContaining({ event: 'discord.shard.reconnecting', shardId: 0 }),
        expect.objectContaining({ event: 'discord.shard.resume', shardId: 0, replayedEvents: 3 }),
        expect.objectContaining({ msg: 'Discord gateway resumed while global emergency stop is ACTIVE' }),
      ]),
    );
    expect(lines.join('\n')).not.toContain('test-token-placeholder');

    cleanup();
  });
});
