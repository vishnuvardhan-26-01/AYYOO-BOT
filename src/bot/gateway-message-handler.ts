import { randomUUID } from 'node:crypto';
import { Events, GatewayIntentBits, Partials } from 'discord.js';
import type {
  Client,
  DMChannel,
  Guild,
  GuildTextBasedChannel,
  Message,
  NonThreadGuildBasedChannel,
  PartialMessage,
  ReadonlyCollection,
  Snowflake,
} from 'discord.js';
import type { OllamaClient } from '../ai/ollama.js';
import type { AppConfig } from '../config/environment.js';
import type { InstanceLock } from '../services/instance-lock.js';
import { sanitizeBufferText } from '../conversation/channel-buffer.js';
import { ContextManager } from '../conversation/context-manager.js';
import { ConversationResponseGenerator } from '../conversation/response-generator.js';
import { CHANNEL_BUFFER_DEFAULTS } from '../conversation/types.js';
import type { ConversationLifecycleHooks } from '../conversation/types.js';
import { ActivityStatsStore } from '../memory/activity-stats.js';
import type { ActivityMetricKey } from '../memory/activity-stats.js';
import { AutonomousRateLimiter } from '../memory/autonomous-rate-limiter.js';
import type { StartupReconcileResult } from '../memory/autonomous-rate-limiter.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import { CooldownStore } from '../memory/cooldowns.js';
import type { DatabaseConnection } from '../memory/database.js';
import { GuildCommandCooldownStore } from '../memory/guild-command-cooldowns.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import { APPROVED_AUTONOMOUS_CONFIG } from '../orchestration/autonomous-decision-engine.js';
import { ConversationCoordinator } from '../orchestration/conversation-coordinator.js';
import { ORCHESTRATION_DEDUP_DEFAULTS } from '../orchestration/request-deduplicator.js';
import type {
  ConversationCooldownConfig,
  ConversationDeduplicationConfig,
  ConversationOutcome,
} from '../orchestration/types.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { Logger } from '../utils/logger.js';
import { AutonomousParticipationManager } from './autonomous-participation-manager.js';
import type { AutonomousParticipationConfig } from './autonomous-participation-manager.js';
import {
  buildMentionConversationRequest,
  normalizeGuildMessageCreate,
  normalizeGuildMessageUpdate,
} from './discord-message-normalizer.js';
import type { DeliverableMessageTarget } from './discord-response-delivery.js';
import { deliverMentionReply } from './discord-response-delivery.js';
import type { DiscordDeliveryResult } from './discord-response-delivery.js';
import { EntertainmentCommandService } from './entertainment-service.js';

export const DISCORD_GATEWAY_INTENTS = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
  GatewayIntentBits.DirectMessages,
] as const;

export const DISCORD_GATEWAY_PARTIALS = [
  Partials.Channel,
  Partials.Message,
] as const;

export const GATEWAY_EVENT_DEDUP_DEFAULTS = {
  maxSeenEvents: 4_096,
  seenEventTtlMs: ORCHESTRATION_DEDUP_DEFAULTS.completedTtlMs,
  maxRecentBotOutputs: 5,
} as const;

export type GatewayMessageHandleResult =
  | { readonly status: 'ignored'; readonly reason: string }
  | { readonly status: 'observed' }
  | {
      readonly status: 'mention_processed';
      readonly outcome: ConversationOutcome;
      readonly delivery: DiscordDeliveryResult;
    };

export interface DiscordGatewayHandlerDeps {
  readonly contextManager: ContextManager;
  readonly coordinator: ConversationCoordinator;
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly activityStats: ActivityStatsStore;
  readonly emergencyStop: EmergencyStopService;
  readonly logger: Logger;
  readonly autonomousManager?: AutonomousParticipationManager;
  readonly instanceLock?: InstanceLock;
  readonly botUserId?: string;
  readonly ownerId?: string;
  readonly forbiddenSecrets?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly maxSeenEvents?: number;
  readonly seenEventTtlMs?: number;
  readonly now?: () => number;
}

/**
 * M6 Discord Gateway adapter connecting guild message events to M3 `ContextManager`,
 * M5 `ConversationCoordinator`, M4 response validation/decoration, Discord delivery,
 * and M6-owned daily activity statistics (`messages_observed`, `mentions_received`, `mentions_replied`).
 * Never triggers autonomous replies (reserved for M7).
 */
export class DiscordGatewayMessageHandler {
  private readonly now: () => number;
  private readonly maxSeenEvents: number;
  private readonly seenEventTtlMs: number;
  private readonly seenMessageEvents = new Map<string, number>();
  private readonly activeRequests = new Set<AbortController>();
  private disposed = false;

  public constructor(private readonly deps: DiscordGatewayHandlerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.maxSeenEvents = deps.maxSeenEvents ?? GATEWAY_EVENT_DEDUP_DEFAULTS.maxSeenEvents;
    this.seenEventTtlMs = deps.seenEventTtlMs ?? GATEWAY_EVENT_DEDUP_DEFAULTS.seenEventTtlMs;

    if (!Number.isInteger(this.maxSeenEvents) || this.maxSeenEvents <= 0) {
      throw new RangeError(`maxSeenEvents must be a positive integer; received ${String(this.maxSeenEvents)}`);
    }
    if (!Number.isInteger(this.seenEventTtlMs) || this.seenEventTtlMs <= 0) {
      throw new RangeError(`seenEventTtlMs must be a positive integer; received ${String(this.seenEventTtlMs)}`);
    }
  }

  public activeRequestCount(): number {
    return this.activeRequests.size;
  }

  public seenEventCount(): number {
    this.purgeExpiredSeenEvents(this.now());
    return this.seenMessageEvents.size;
  }

  /** Cancels in-flight mention orchestrations and M7 autonomous evaluations during shutdown. */
  public dispose(): void {
    this.disposed = true;
    this.deps.autonomousManager?.dispose();
    for (const controller of this.activeRequests) {
      controller.abort();
    }
    this.activeRequests.clear();
    this.seenMessageEvents.clear();
  }

  public async handleMessageCreate(
    message: Message | PartialMessage | null | undefined,
  ): Promise<GatewayMessageHandleResult> {
    if (this.disposed) {
      return { status: 'ignored', reason: 'disposed' };
    }

    // Fencing: a process that lost the single-instance lock must not admit new work.
    if (this.deps.instanceLock && !this.deps.instanceLock.isOwnedCached) {
      return { status: 'ignored', reason: 'ownership_lost' };
    }

    const normalized = normalizeGuildMessageCreate(message, {
      ...(this.deps.botUserId ? { fallbackBotUserId: this.deps.botUserId } : {}),
      now: this.now,
    });
    if (!normalized.eligible) {
      return { status: 'ignored', reason: normalized.reason };
    }

    const { incoming } = normalized;
    const nowMs = Math.trunc(this.now());

    // Synchronize external CLI lockfile/DB halt immediately before intake/stats.
    this.deps.emergencyStop.syncExternalHalt();

    if (this.hasSeenMessageEvent(incoming.guildId, incoming.messageId, nowMs)) {
      this.logSafe('debug', 'discord.message.duplicate_ignored', {
        guildId: incoming.guildId,
        channelId: incoming.channelId,
        eventId: incoming.messageId,
      });
      return { status: 'ignored', reason: 'duplicate_event' };
    }

    const ingestResult = this.deps.contextManager.ingestMessage(incoming);
    if (!ingestResult.accepted) {
      this.logSafe('debug', 'discord.message.admission_rejected', {
        guildId: incoming.guildId,
        channelId: incoming.channelId,
        eventId: incoming.messageId,
        reason: ingestResult.reason,
      });
      return { status: 'ignored', reason: ingestResult.reason };
    }

    // Mark Gateway event ID synchronously before any await so concurrent duplicates cannot double-run.
    this.markSeenMessageEvent(incoming.guildId, incoming.messageId, nowMs);

    const guildName =
      (message as { guild?: { name?: string | null } | null } | null | undefined)?.guild?.name ?? undefined;

    // Single structured per-message diagnostic at debug level (production runs at info,
    // so this stays silent in normal operation). Contains no message content, user ids, or
    // secrets — only event/guild/channel ids, the mention flag, mode, and routing decision.
    this.logSafe('debug', 'discord.message.accepted', {
      eventId: incoming.messageId,
      guildId: incoming.guildId,
      channelId: incoming.channelId,
      mentioned: ingestResult.directMention,
      mode: ingestResult.mode,
      forwardedToAutonomous: !ingestResult.directMention && ingestResult.mode === 'shared',
    });

    if (ingestResult.mode === 'shared') {
      this.safeIncrementMetric(incoming.guildId, 'messages_observed', nowMs, guildName);
    }

    // M7 autonomous participation runs strictly on eligible opted-in passive messages via debounce.
    if (!ingestResult.directMention) {
      if (ingestResult.mode === 'shared') {
        this.deps.autonomousManager?.onObservedMessage({
          guildId: incoming.guildId,
          channelId: incoming.channelId,
          messageId: incoming.messageId,
          authorId: incoming.authorId,
          createdAtMs: incoming.createdAtMs,
          ...(guildName ? { guildName } : {}),
          botUserId: incoming.botUserId,
          botDisplayName: this.resolveBotDisplayName(message as Message),
          targetChannel: {
            guildId: incoming.guildId,
            channelId: incoming.channelId,
            channel: (message as DeliverableMessageTarget).channel,
            guild: (message as DeliverableMessageTarget).guild,
          },
        });
      }
      return { status: 'observed' };
    }

    this.deps.autonomousManager?.onInteractiveMentionStart(incoming.guildId, incoming.channelId);

    const recentBotOutputs =
      ingestResult.mode === 'shared'
        ? this.collectRecentBotOutputs(incoming.guildId, incoming.channelId, nowMs)
        : undefined;

    const requestId = randomUUID();
    const requestController = new AbortController();
    this.activeRequests.add(requestController);

    const request = buildMentionConversationRequest({
      requestId,
      incoming,
      ...(ingestResult.mode === 'isolated' ? { isolatedInput: ingestResult.isolatedInput } : {}),
      ...(recentBotOutputs ? { recentBotOutputs } : {}),
      signal: requestController.signal,
      ...(this.deps.requestTimeoutMs !== undefined ? { timeoutMs: this.deps.requestTimeoutMs } : {}),
    });

    this.safeIncrementMetric(incoming.guildId, 'mentions_received', nowMs, guildName);

    try {
      const outcome = await this.deps.coordinator.process(request);

      if (this.disposed || requestController.signal.aborted) {
        return {
          status: 'mention_processed',
          outcome,
          delivery: { delivered: false, reason: 'shutting_down' },
        };
      }

      const delivery = await deliverMentionReply({
        targetMessage: message as DeliverableMessageTarget,
        botUserId: incoming.botUserId,
        requestId,
        eventId: incoming.messageId,
        outcome,
        deps: {
          emergencyStop: this.deps.emergencyStop,
          channelAllowlist: this.deps.channelAllowlist,
          guildSettings: this.deps.guildSettings,
          logger: this.deps.logger,
          ...(this.deps.ownerId ? { ownerId: this.deps.ownerId } : {}),
          ...(this.deps.forbiddenSecrets ? { forbiddenSecrets: this.deps.forbiddenSecrets } : {}),
          ...(this.deps.instanceLock ? { instanceLock: this.deps.instanceLock } : {}),
          shutdownSignal: requestController.signal,
        },
      });

      if (delivery.delivered) {
        this.safeIncrementMetric(incoming.guildId, 'mentions_replied', this.now(), guildName);

        // Only record bot replies into volatile shared context for opted-in shared turns.
        if (ingestResult.mode === 'shared' && delivery.sentMessageId) {
          this.deps.contextManager.recordBotSharedMessage({
            guildId: incoming.guildId,
            channelId: incoming.channelId,
            messageId: delivery.sentMessageId,
            botUserId: incoming.botUserId,
            displayName: this.resolveBotDisplayName(message as Message),
            content: delivery.validatedText,
            createdAtMs: Math.trunc(this.now()),
            replyTo: {
              messageId: incoming.messageId,
              authorId: incoming.authorId,
              authorLabel: incoming.authorDisplayName,
              snippet: incoming.content,
            },
          });
        }
      }

      return {
        status: 'mention_processed',
        outcome,
        delivery,
      };
    } catch (error) {
      this.logSafe('error', 'discord.mention.coordinator_failed', {
        requestId,
        eventId: incoming.messageId,
        guildId: incoming.guildId,
        channelId: incoming.channelId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return {
        status: 'mention_processed',
        outcome: {
          outcome: 'failed',
          response: null,
          requestId,
          coalesced: false,
          reason: 'internal_error',
        },
        delivery: { delivered: false, reason: 'not_deliverable' },
      };
    } finally {
      this.deps.autonomousManager?.onInteractiveMentionFinish(incoming.guildId, incoming.channelId);
      this.activeRequests.delete(requestController);
    }
  }

  public handleMessageUpdate(
    _oldMessage: Message | PartialMessage | null | undefined,
    newMessage: Message | PartialMessage | null | undefined,
  ): void {
    const updateInput = normalizeGuildMessageUpdate(newMessage, this.now());
    if (!updateInput) return;
    this.deps.autonomousManager?.onMessageUpdated(updateInput.guildId, updateInput.channelId, updateInput.messageId);
    this.deps.contextManager.handleMessageUpdate(updateInput);
  }

  public handleMessageDelete(message: Message | PartialMessage | null | undefined): void {
    if (!message || !message.guildId || !message.channelId || !message.id) return;
    // Preserves M3 policy: Discord message deletion alone does NOT purge eligible ingested context.
    this.deps.contextManager.handleMessageDelete(message.guildId, message.channelId, message.id);
  }

  public handleMessageBulkDelete(
    messages: ReadonlyCollection<Snowflake, Message<true> | PartialMessage<true>>,
    channel: GuildTextBasedChannel,
  ): void {
    const guildId = (channel as { guildId?: string | null }).guildId ?? channel.guild?.id;
    const channelId = channel.id;
    if (!guildId || !channelId) return;
    this.deps.contextManager.handleMessageBulkDelete(guildId, channelId, [...messages.keys()]);
  }

  public handleChannelDelete(channel: DMChannel | NonThreadGuildBasedChannel | null | undefined): void {
    if (!channel || !('guildId' in channel) || !channel.guildId || !channel.id) return;
    this.deps.autonomousManager?.onChannelRemoved(channel.guildId, channel.id);
    this.deps.contextManager.handleChannelRemoved(channel.guildId, channel.id);
  }

  public handleGuildDelete(guild: Guild | null | undefined): void {
    if (!guild || !guild.id || guild.available === false) return;
    // Clears volatile RAM buffers/manifests and autonomous timers when removed from a guild.
    this.deps.autonomousManager?.onObservationDisabled(guild.id);
    this.deps.contextManager.handleObservationDisabled(guild.id);
  }

  private collectRecentBotOutputs(guildId: string, channelId: string, nowMs: number): string[] {
    const entries = this.deps.contextManager.buffer.getMessages(guildId, channelId, { nowMs });
    const botLines: string[] = [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry?.isBot && entry.content) {
        botLines.push(entry.content);
        if (botLines.length >= GATEWAY_EVENT_DEDUP_DEFAULTS.maxRecentBotOutputs) {
          break;
        }
      }
    }
    return botLines.reverse();
  }

  private resolveBotDisplayName(message: Pick<Message, 'guild' | 'client'>): string {
    const raw =
      message.guild?.members?.me?.displayName ??
      message.client?.user?.displayName ??
      message.client?.user?.username ??
      'AYYOO BOT';
    return sanitizeBufferText(raw, CHANNEL_BUFFER_DEFAULTS.maxDisplayNameChars) || 'AYYOO BOT';
  }

  private buildSeenKey(guildId: string, messageId: string): string {
    return JSON.stringify([guildId, messageId]);
  }

  private hasSeenMessageEvent(guildId: string, messageId: string, nowMs: number): boolean {
    const key = this.buildSeenKey(guildId, messageId);
    const expiresAtMs = this.seenMessageEvents.get(key);
    if (expiresAtMs === undefined) return false;
    if (expiresAtMs <= nowMs) {
      this.seenMessageEvents.delete(key);
      return false;
    }
    return true;
  }

  private markSeenMessageEvent(guildId: string, messageId: string, nowMs: number): void {
    this.purgeExpiredSeenEvents(nowMs);
    const key = this.buildSeenKey(guildId, messageId);
    if (this.seenMessageEvents.has(key)) {
      this.seenMessageEvents.delete(key);
    }
    while (this.seenMessageEvents.size >= this.maxSeenEvents) {
      const oldestKey = this.seenMessageEvents.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenMessageEvents.delete(oldestKey);
    }
    this.seenMessageEvents.set(key, nowMs + this.seenEventTtlMs);
  }

  private purgeExpiredSeenEvents(nowMs: number): void {
    for (const [key, expiresAtMs] of this.seenMessageEvents.entries()) {
      if (expiresAtMs <= nowMs) {
        this.seenMessageEvents.delete(key);
      }
    }
  }

  private safeIncrementMetric(
    guildId: string,
    metricKey: ActivityMetricKey,
    nowMs: number,
    guildName?: string,
  ): void {
    try {
      this.deps.activityStats.increment(guildId, metricKey, {
        nowMs: Math.trunc(nowMs),
        ...(guildName ? { guildName } : {}),
      });
    } catch (error) {
      this.logSafe('warn', 'discord.stat_increment_failed', {
        guildId,
        metricKey,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private logSafe(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, unknown>,
  ): void {
    try {
      this.deps.logger[level](fields, event);
    } catch {
      // Logging failures must never disrupt message handling.
    }
  }
}

export interface ConversationGatewayRuntimeDeps {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly db: DatabaseConnection;
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly memberPrivacy: MemberPrivacyStore;
  readonly emergencyStop: EmergencyStopService;
  readonly ollama: OllamaClient;
  readonly instanceLock?: InstanceLock;
  readonly cooldownConfig?: ConversationCooldownConfig;
  readonly dedupConfig?: ConversationDeduplicationConfig;
  readonly autonomousConfig?: AutonomousParticipationConfig;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
}

export interface GatewayAttachmentOptions {
  readonly onDirectMessage?: (message: Message) => Promise<void>;
}

export interface ConversationGatewayRuntime {
  readonly activityStats: ActivityStatsStore;
  readonly cooldowns: CooldownStore;
  readonly guildCommandCooldowns: GuildCommandCooldownStore;
  readonly rateLimiter: AutonomousRateLimiter;
  readonly startupRateReconcile: StartupReconcileResult;
  readonly contextManager: ContextManager;
  readonly responseGenerator: ConversationResponseGenerator;
  readonly coordinator: ConversationCoordinator;
  readonly autonomousManager: AutonomousParticipationManager;
  readonly entertainmentService: EntertainmentCommandService;
  readonly gatewayHandler: DiscordGatewayMessageHandler;
  readonly conversationHooks: ConversationLifecycleHooks;
  attachGatewayListeners(client: Pick<Client, 'on'>, options?: GatewayAttachmentOptions): void;
  dispose(): void;
}

/**
 * Assembles M1–M7 conversation components and exposes lifecycle listeners without
 * coupling Discord gateway registration to AI/database bootstrap.
 */
export function createConversationGatewayRuntime(
  deps: ConversationGatewayRuntimeDeps,
): ConversationGatewayRuntime {
  const nowFn = deps.now ?? (() => Date.now());
  const activityStats = new ActivityStatsStore(deps.db, deps.guildSettings);
  const cooldowns = new CooldownStore(deps.db, deps.guildSettings);
  const guildCommandCooldowns = new GuildCommandCooldownStore(deps.db, deps.guildSettings);
  const rateLimiter = new AutonomousRateLimiter(deps.db, deps.guildSettings);
  const startupRateReconcile = rateLimiter.reconcileOnStartup(nowFn());

  const contextManager = new ContextManager({
    guildSettings: deps.guildSettings,
    channelAllowlist: deps.channelAllowlist,
    memberPrivacy: deps.memberPrivacy,
    emergencyStop: deps.emergencyStop,
    ...(deps.config.discord.ownerId ? { ownerId: deps.config.discord.ownerId } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const responseGenerator = new ConversationResponseGenerator({
    ollama: deps.ollama,
    emergencyStop: deps.emergencyStop,
    ...(deps.config.discord.ownerId ? { ownerId: deps.config.discord.ownerId } : {}),
    forbiddenSecrets: [deps.config.discord.token],
  });

  const resolvedCooldownConfig: ConversationCooldownConfig = {
    ...deps.cooldownConfig,
    channelCooldownsMs: {
      safetyChannelMs: APPROVED_AUTONOMOUS_CONFIG.safetyChannelCooldownMs,
      autoCheckMs: APPROVED_AUTONOMOUS_CONFIG.autoCheckCooldownMs,
      autoChannelMs: APPROVED_AUTONOMOUS_CONFIG.autoChannelCooldownMs,
      ...deps.cooldownConfig?.channelCooldownsMs,
    },
  };

  const coordinator = new ConversationCoordinator({
    contextManager,
    responseGenerator,
    guildSettings: deps.guildSettings,
    channelAllowlist: deps.channelAllowlist,
    memberPrivacy: deps.memberPrivacy,
    cooldowns,
    activityStats,
    emergencyStop: deps.emergencyStop,
    logger: deps.logger,
    cooldownConfig: resolvedCooldownConfig,
    ...(deps.dedupConfig ? { dedupConfig: deps.dedupConfig } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const autonomousRequestTimeoutMs =
    deps.autonomousConfig?.requestTimeoutMs ?? Math.max(deps.config.ollama.timeoutMs + 15_000, 45_000);

  const autonomousManager = new AutonomousParticipationManager({
    contextManager,
    coordinator,
    rateLimiter,
    cooldowns,
    activityStats,
    guildSettings: deps.guildSettings,
    channelAllowlist: deps.channelAllowlist,
    memberPrivacy: deps.memberPrivacy,
    emergencyStop: deps.emergencyStop,
    logger: deps.logger,
    ...(deps.config.discord.ownerId ? { ownerId: deps.config.discord.ownerId } : {}),
    forbiddenSecrets: [deps.config.discord.token],
    config: {
      ...deps.autonomousConfig,
      requestTimeoutMs: autonomousRequestTimeoutMs,
    },
    ...(deps.instanceLock ? { instanceLock: deps.instanceLock } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const resolvedRequestTimeoutMs =
    deps.requestTimeoutMs ?? Math.max(deps.config.ollama.timeoutMs + 30_000, 60_000);

  const entertainmentService = new EntertainmentCommandService({
    coordinator,
    guildSettings: deps.guildSettings,
    channelAllowlist: deps.channelAllowlist,
    cooldowns,
    guildCommandCooldowns,
    activityStats,
    emergencyStop: deps.emergencyStop,
    logger: deps.logger,
    botUserId: deps.config.discord.clientId,
    ...(deps.config.discord.ownerId ? { ownerId: deps.config.discord.ownerId } : {}),
    forbiddenSecrets: [deps.config.discord.token],
    requestTimeoutMs: resolvedRequestTimeoutMs,
    ...(deps.now ? { now: deps.now } : {}),
  });

  const gatewayHandler = new DiscordGatewayMessageHandler({
    contextManager,
    coordinator,
    guildSettings: deps.guildSettings,
    channelAllowlist: deps.channelAllowlist,
    activityStats,
    emergencyStop: deps.emergencyStop,
    logger: deps.logger,
    autonomousManager,
    botUserId: deps.config.discord.clientId,
    ...(deps.instanceLock ? { instanceLock: deps.instanceLock } : {}),
    ...(deps.config.discord.ownerId ? { ownerId: deps.config.discord.ownerId } : {}),
    forbiddenSecrets: [deps.config.discord.token],
    requestTimeoutMs: resolvedRequestTimeoutMs,
    ...(deps.now ? { now: deps.now } : {}),
  });

  const conversationHooks: ConversationLifecycleHooks = {
    onMemberOptOut: (guildId, userId) => {
      autonomousManager.onMemberOptOut(guildId, userId);
      contextManager.lifecycleHooks.onMemberOptOut(guildId, userId);
    },
    onChannelRemoved: (guildId, channelId) => {
      autonomousManager.onChannelRemoved(guildId, channelId);
      contextManager.lifecycleHooks.onChannelRemoved(guildId, channelId);
    },
    onChannelsCleared: (guildId) => {
      autonomousManager.onChannelsCleared(guildId);
      contextManager.lifecycleHooks.onChannelsCleared(guildId);
    },
    onObservationDisabled: (guildId) => {
      autonomousManager.onObservationDisabled(guildId);
      contextManager.lifecycleHooks.onObservationDisabled(guildId);
    },
    onQuietModeEnabled: (guildId) => {
      autonomousManager.onQuietModeEnabled(guildId);
      contextManager.lifecycleHooks.onQuietModeEnabled(guildId);
    },
  };

  const runListenerSafely = (eventName: string, message: string, fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      deps.logger.error(
        {
          event: eventName,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
        message,
      );
    }
  };

  const attachGatewayListeners = (
    client: Pick<Client, 'on'>,
    options: GatewayAttachmentOptions = {},
  ): void => {
    client.on(Events.MessageCreate, (message) => {
      if (!message.inGuild()) {
        if (message.partial || message.author?.bot || message.author?.system) return;
        if (options.onDirectMessage) {
          void options.onDirectMessage(message).catch((error: unknown) => {
            deps.logger.error(
              { err: error, authorId: message.author.id },
              'DM emergency handler crashed',
            );
          });
        }
        return;
      }

      void gatewayHandler.handleMessageCreate(message).catch((error: unknown) => {
        deps.logger.error(
          {
            event: 'discord.message_create.unhandled',
            guildId: message.guildId,
            channelId: message.channelId,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          },
          'guild message handler crashed',
        );
      });
    });

    client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
      runListenerSafely('discord.message_update.failed', 'message update listener failed', () => {
        gatewayHandler.handleMessageUpdate(oldMessage, newMessage);
      });
    });

    client.on(Events.MessageDelete, (message) => {
      runListenerSafely('discord.message_delete.failed', 'message delete listener failed', () => {
        gatewayHandler.handleMessageDelete(message);
      });
    });

    client.on(Events.MessageBulkDelete, (messages, channel) => {
      runListenerSafely(
        'discord.message_bulk_delete.failed',
        'message bulk delete listener failed',
        () => {
          gatewayHandler.handleMessageBulkDelete(messages, channel);
        },
      );
    });

    client.on(Events.ChannelDelete, (channel) => {
      runListenerSafely('discord.channel_delete.failed', 'channel delete listener failed', () => {
        gatewayHandler.handleChannelDelete(channel);
      });
    });

    client.on(Events.GuildDelete, (guild) => {
      runListenerSafely('discord.guild_delete.failed', 'guild delete listener failed', () => {
        gatewayHandler.handleGuildDelete(guild);
      });
    });
  };

  return {
    activityStats,
    cooldowns,
    guildCommandCooldowns,
    rateLimiter,
    startupRateReconcile,
    contextManager,
    responseGenerator,
    coordinator,
    autonomousManager,
    entertainmentService,
    gatewayHandler,
    conversationHooks,
    attachGatewayListeners,
    dispose: () => {
      entertainmentService.dispose();
      gatewayHandler.dispose();
    },
  };
}

/**
 * Gateway close codes that Discord treats as non-recoverable: retrying or resuming can
 * never succeed without a configuration change, so the process must exit for a supervisor
 * to restart it with corrected settings.
 */
const FATAL_GATEWAY_CLOSE_CODES: ReadonlySet<number> = new Set([
  4004, // authentication failed (bad token)
  4010, // invalid shard
  4011, // sharding required
  4012, // invalid API version
  4013, // invalid intent(s)
  4014, // disallowed intent(s)
]);

/**
 * Attaches privacy-safe shard lifecycle diagnostics (`ShardDisconnect`, `ShardReconnecting`,
 * `ShardResume`) without logging tokens, message content, or user data.
 *
 * When `onFatalShutdown` is provided and the gateway reports a non-recoverable close code,
 * it is invoked so the process can exit instead of reconnecting forever.
 */
export function attachShardLifecycleListeners(
  client: Pick<Client, 'on'>,
  deps: {
    readonly logger: Logger;
    readonly emergencyStop: EmergencyStopService;
    readonly onFatalShutdown?: (reason: string) => void;
  },
): void {
  client.on(Events.ShardDisconnect, (closeEvent, shardId) => {
    deps.logger.warn(
      {
        event: 'discord.shard.disconnect',
        shardId,
        code: closeEvent.code,
        wasClean: closeEvent.wasClean,
      },
      'Discord gateway shard disconnected',
    );

    if (!closeEvent.wasClean && FATAL_GATEWAY_CLOSE_CODES.has(closeEvent.code)) {
      deps.logger.fatal(
        { event: 'discord.shard.fatal', shardId, code: closeEvent.code },
        'Discord gateway reported a non-recoverable close code — forcing shutdown',
      );
      deps.onFatalShutdown?.(`discord gateway fatal close code ${closeEvent.code}`);
    }
  });

  client.on(Events.ShardReconnecting, (shardId) => {
    deps.logger.info(
      {
        event: 'discord.shard.reconnecting',
        shardId,
      },
      'Discord gateway shard reconnecting',
    );
  });

  client.on(Events.ShardResume, (shardId, replayedEvents) => {
    deps.logger.info(
      {
        event: 'discord.shard.resume',
        shardId,
        replayedEvents,
      },
      'Discord gateway shard resumed',
    );
    if (deps.emergencyStop.syncExternalHalt() || deps.emergencyStop.isActive()) {
      deps.logger.warn('Discord gateway resumed while global emergency stop is ACTIVE');
    }
  });
}
