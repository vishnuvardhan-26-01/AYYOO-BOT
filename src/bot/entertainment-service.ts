import { randomUUID } from 'node:crypto';
import { MessageFlags } from 'discord.js';
import type { ChatInputCommandInteraction, GuildMember, User } from 'discord.js';
import { ENTERTAINMENT_COMMAND_COOLDOWN_DEFAULTS } from '../config/defaults.js';
import { sanitizeBufferText } from '../conversation/channel-buffer.js';
import type { EntertainmentCommandMode } from '../conversation/command-profiles.js';
import { decorateValidatedResponse, validateModelResponse } from '../conversation/response-validator.js';
import { CHANNEL_BUFFER_DEFAULTS } from '../conversation/types.js';
import type { ActivityMetricKey, ActivityStatsStore } from '../memory/activity-stats.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { CooldownStore } from '../memory/cooldowns.js';
import type { GuildCommandCooldownKey, GuildCommandCooldownStore } from '../memory/guild-command-cooldowns.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { ConversationCoordinator } from '../orchestration/conversation-coordinator.js';
import { ORCHESTRATION_DEDUP_DEFAULTS } from '../orchestration/request-deduplicator.js';
import { isDeliverableOutcome } from '../orchestration/types.js';
import type { ConversationOutcome, StandaloneCommandConversationRequest } from '../orchestration/types.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { Logger } from '../utils/logger.js';

const MAX_SUBJECT_CHARS = 300;
const MAX_VERDICT_CHARS = 400;
const MAX_SEEN_INTERACTIONS = 2_048;
const SEEN_INTERACTION_TTL_MS = ORCHESTRATION_DEDUP_DEFAULTS.completedTtlMs;

export interface EntertainmentServiceDeps {
  readonly coordinator: ConversationCoordinator;
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly cooldowns: CooldownStore;
  readonly guildCommandCooldowns: GuildCommandCooldownStore;
  readonly activityStats: ActivityStatsStore;
  readonly emergencyStop: EmergencyStopService;
  readonly logger: Logger;
  readonly botUserId: string;
  readonly ownerId?: string;
  readonly forbiddenSecrets?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
}

export type EntertainmentCommandExecutionResult =
  | { readonly status: 'delivered'; readonly requestId: string }
  | { readonly status: 'rejected'; readonly reason: string }
  | { readonly status: 'cooldown'; readonly reason: 'guild_cooldown_active'; readonly retryAfterMs: number }
  | { readonly status: 'ignored'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string };

const COMMAND_MODE_TO_METRIC: Record<EntertainmentCommandMode, ActivityMetricKey> = {
  roast: 'cmd_roast',
  brutal_roast: 'cmd_brutal_roast',
  chaos: 'cmd_chaos',
  quote: 'cmd_quote',
  verdict: 'cmd_verdict',
  rate: 'cmd_rate',
};

function isCooldownedCommand(mode: EntertainmentCommandMode): mode is GuildCommandCooldownKey {
  return mode === 'roast' || mode === 'brutal_roast';
}

function cooldownDurationFor(key: GuildCommandCooldownKey): number {
  return key === 'brutal_roast'
    ? ENTERTAINMENT_COMMAND_COOLDOWN_DEFAULTS.brutalRoastMs
    : ENTERTAINMENT_COMMAND_COOLDOWN_DEFAULTS.roastMs;
}

function formatRemainingDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  if (seconds === 0) return `${minutes}m`;
  return `${minutes}m ${seconds}s`;
}

function resolveDisplayName(
  member: { readonly displayName?: string | null } | null | undefined,
  user:
    | {
        readonly displayName?: string | null;
        readonly globalName?: string | null;
        readonly username?: string | null;
      }
    | null
    | undefined,
): string {
  const raw = member?.displayName ?? user?.displayName ?? user?.globalName ?? user?.username ?? 'member';
  return sanitizeBufferText(raw, CHANNEL_BUFFER_DEFAULTS.maxDisplayNameChars) || 'member';
}

function buildIsolatedCommandContent(
  mode: EntertainmentCommandMode,
  targetLabel: string | null,
  cleanSubject: string,
): string {
  switch (mode) {
    case 'roast':
      return targetLabel
        ? `Roast target "${targetLabel}"${cleanSubject ? ` — focus: ${cleanSubject}` : ''}`
        : `Roast subject: ${cleanSubject}`;
    case 'brutal_roast':
      return targetLabel
        ? `Brutal roast target "${targetLabel}"${cleanSubject ? ` — focus: ${cleanSubject}` : ''}`
        : `Brutal roast subject: ${cleanSubject}`;
    case 'chaos':
      return cleanSubject
        ? `Chaos theme: ${cleanSubject}`
        : 'Deliver an unpredictable chaotic friend-group take.';
    case 'quote':
      return cleanSubject
        ? `Quote topic: ${cleanSubject}`
        : 'Deliver an original deadpan funny AYYOO quote.';
    case 'verdict':
      return `Situation for verdict: ${cleanSubject}`;
    case 'rate':
      return targetLabel
        ? `Rate member "${targetLabel}"${cleanSubject ? ` for: ${cleanSubject}` : ''} out of 10`
        : `Rate "${cleanSubject}" out of 10`;
  }
}

function mapFailureUserMessage(outcome: ConversationOutcome, overriddenReason?: string): string {
  if (overriddenReason === 'brutal_roast_disabled') {
    return 'Brutal roast mode was disabled by the server owner before delivery.';
  }
  if (overriddenReason === 'emergency_stop' || outcome.reason === 'emergency_stop') {
    return 'AYYOO BOT is currently paused under Global Emergency Stop.';
  }
  if (overriddenReason === 'channel_not_allowlisted' || outcome.reason === 'channel_not_allowlisted') {
    return 'This channel is no longer in the allowed entertainment channel list.';
  }
  if (outcome.outcome === 'ollama_unavailable') {
    if (outcome.reason === 'execution_timeout') {
      return 'Local AI engine timed out while warming up or generating — try again in a bit.';
    }
    if (outcome.reason === 'model_missing') {
      return 'Configured local AI model is unavailable in Ollama right now — check local model setup.';
    }
    return 'Local AI engine is offline right now — try again in a bit.';
  }
  if (outcome.outcome === 'cancelled' && outcome.reason === 'timeout') {
    return 'Local AI request timed out before completing — try again in a bit.';
  }
  if (outcome.outcome === 'queue_saturated') {
    return 'Local AI queue is busy right now — wait a few seconds and try again.';
  }
  if (
    (outcome.outcome === 'suppressed' && outcome.reason === 'safety_blocked') ||
    (outcome.outcome === 'validation_failed' && outcome.validationReason === 'safety_filter_blocked')
  ) {
    return 'Skipping this one cleanly to stay inside safety boundaries.';
  }
  return 'Could not generate a clean response right now — try again.';
}

/**
 * Coordinates M8 entertainment slash commands cleanly on top of accepted M1–M6 infrastructure:
 *  - strict allowlist enforcement independent of `/observe` & Quiet Mode
 *  - guild-owner `brutal_roast_enabled` gate (disabled by default)
 *  - server-wide atomic SQLite cooldowns for `/roast` (5m) and `/brutal-roast` (10m)
 *  - isolated M3/M4/M5 execution without touching shared channel buffers or M7 state
 *  - duplicate interaction guard and exact-once privacy-safe aggregate telemetry
 */
export class EntertainmentCommandService {
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly activeControllers = new Set<AbortController>();
  private readonly seenInteractions = new Map<string, number>();
  private disposed = false;

  public constructor(private readonly deps: EntertainmentServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.requestTimeoutMs = deps.requestTimeoutMs ?? 105_000;
  }

  public activeRequestCount(): number {
    return this.activeControllers.size;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.seenInteractions.clear();
  }

  public async executeSlashCommand(
    interaction: ChatInputCommandInteraction,
    commandMode: EntertainmentCommandMode,
  ): Promise<EntertainmentCommandExecutionResult> {
    if (this.disposed) {
      await this.safeEphemeralReply(interaction, 'Bot is shutting down right now — try again shortly.');
      return { status: 'ignored', reason: 'disposed' };
    }

    if (!interaction.inGuild() || !interaction.guildId || !interaction.channelId) {
      await this.safeEphemeralReply(interaction, 'Entertainment commands only work inside a server.');
      return { status: 'rejected', reason: 'not_in_guild' };
    }

    const guildId = interaction.guildId;
    const channelId = interaction.channelId;
    const guildName = interaction.guild?.name ?? undefined;
    const nowMs = Math.trunc(this.now());

    if (this.hasSeenInteraction(guildId, interaction.id, nowMs)) {
      return { status: 'ignored', reason: 'duplicate_interaction' };
    }

    const targetValidation = await this.validateAndResolveInputs(interaction, commandMode);
    if (!targetValidation.ok) {
      await this.safeEphemeralReply(interaction, targetValidation.message);
      return { status: 'rejected', reason: targetValidation.reason };
    }

    // Check Emergency Stop & strict allowlist BEFORE admitting or consuming cooldowns.
    this.deps.emergencyStop.syncExternalHalt();
    if (this.deps.emergencyStop.isActive()) {
      await this.safeEphemeralReply(interaction, 'AYYOO BOT is currently paused under Global Emergency Stop.');
      return { status: 'rejected', reason: 'emergency_stop' };
    }

    if (!this.deps.channelAllowlist.isAllowed(guildId, channelId)) {
      await this.safeEphemeralReply(
        interaction,
        'Entertainment commands only work in allowlisted channels. An admin can allowlist this channel with `/channels add`.',
      );
      return { status: 'rejected', reason: 'channel_not_allowlisted' };
    }

    if (commandMode === 'brutal_roast' && !this.deps.guildSettings.peek(guildId).brutalRoastEnabled) {
      await this.safeEphemeralReply(
        interaction,
        'Brutal roast mode is currently disabled on this server. Only the Discord server owner can enable it via `/brutal-roast-config action:enable`.',
      );
      return { status: 'rejected', reason: 'brutal_roast_disabled' };
    }

    if (this.deps.cooldowns.isActive(guildId, 'safety_channel', channelId, nowMs)) {
      await this.safeEphemeralReply(
        interaction,
        'AYYOO is temporarily quiet in this channel for safety. Try again in a few minutes.',
      );
      return { status: 'rejected', reason: 'safety_channel_active' };
    }

    // Record interaction ID synchronously before cooldown / async calls to block gateway replays.
    this.markSeenInteraction(guildId, interaction.id, nowMs);

    if (isCooldownedCommand(commandMode)) {
      const durationMs = cooldownDurationFor(commandMode);
      const acq = this.deps.guildCommandCooldowns.tryAcquire(guildId, commandMode, durationMs, {
        nowMs,
        ...(guildName ? { guildName } : {}),
      });
      if (!acq.acquired) {
        this.safeIncrementMetric(guildId, 'entertainment_cooldown_rejections', nowMs, guildName);
        const cmdLabel = commandMode === 'brutal_roast' ? '/brutal-roast' : '/roast';
        await this.safeEphemeralReply(
          interaction,
          `${cmdLabel} is on server-wide cooldown. Try again in **${formatRemainingDuration(acq.retryAfterMs)}**.`,
        );
        return {
          status: 'cooldown',
          reason: 'guild_cooldown_active',
          retryAfterMs: acq.retryAfterMs,
        };
      }
    }

    try {
      await interaction.deferReply();
    } catch (error) {
      this.safeIncrementMetric(guildId, 'entertainment_generation_failures', this.now(), guildName);
      this.logSafe('warn', 'entertainment.defer_failed', {
        guildId,
        channelId,
        commandMode,
        eventId: interaction.id,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { status: 'failed', reason: 'discord_defer_failed' };
    }

    const requestId = randomUUID();
    const controller = new AbortController();
    this.activeControllers.add(controller);

    const callerMember = interaction.member as { readonly displayName?: string | null } | null;
    const callerDisplayName = resolveDisplayName(callerMember, interaction.user);
    const promptContent = buildIsolatedCommandContent(
      commandMode,
      targetValidation.targetDisplayName,
      targetValidation.cleanSubject,
    );

    const request: StandaloneCommandConversationRequest = {
      requestId,
      eventId: interaction.id,
      guildId,
      channelId,
      requestType: 'command',
      priority: 'interactive',
      standaloneCommand: true,
      commandMode,
      triggerUserId: interaction.user.id,
      createdAtMs: nowMs,
      signal: controller.signal,
      timeoutMs: this.requestTimeoutMs,
      allowOfflineFallback: false,
      isolatedTurn: {
        displayName: callerDisplayName,
        content: promptContent,
      },
    };

    try {
      const outcome = await this.deps.coordinator.process(request);
      if (outcome.coalesced) {
        return { status: 'ignored', reason: 'duplicate_interaction' };
      }

      this.deps.emergencyStop.syncExternalHalt();
      const postBlockReason = this.checkPostGenerationGate(guildId, channelId, commandMode, controller.signal);

      if (postBlockReason || !isDeliverableOutcome(outcome)) {
        const isPolicyInterruption =
          postBlockReason === 'emergency_stop' ||
          postBlockReason === 'channel_not_allowlisted' ||
          postBlockReason === 'brutal_roast_disabled' ||
          postBlockReason === 'disposed' ||
          outcome.reason === 'emergency_stop' ||
          outcome.reason === 'channel_not_allowlisted';

        if (!isPolicyInterruption) {
          this.safeIncrementMetric(guildId, 'entertainment_generation_failures', this.now(), guildName);
        }

        const msg = mapFailureUserMessage(outcome, postBlockReason ?? undefined);
        await this.replaceDeferredWithEphemeralError(interaction, msg);
        return {
          status: 'failed',
          reason: postBlockReason ?? outcome.reason ?? outcome.outcome,
        };
      }

      const validated = validateModelResponse(outcome.response.text, {
        ...(this.deps.ownerId ? { ownerId: this.deps.ownerId } : {}),
        ...(this.deps.forbiddenSecrets ? { forbiddenSecrets: this.deps.forbiddenSecrets } : {}),
        ...(commandMode === 'rate' ? { requireNumericRating: true } : {}),
      });

      if (!validated.ok) {
        this.safeIncrementMetric(guildId, 'entertainment_generation_failures', this.now(), guildName);
        await this.replaceDeferredWithEphemeralError(
          interaction,
          validated.reason === 'safety_filter_blocked'
            ? 'Skipping this one cleanly to stay inside safety boundaries.'
            : 'Could not generate a clean response right now — try again.',
        );
        return { status: 'failed', reason: validated.reason };
      }

      const payload = decorateValidatedResponse(
        validated,
        targetValidation.targetUserId
          ? { mode: 'target_mention', targetUserId: targetValidation.targetUserId }
          : { mode: 'none' },
      );

      try {
        await interaction.editReply(payload);
      } catch (error) {
        this.safeIncrementMetric(guildId, 'entertainment_generation_failures', this.now(), guildName);
        this.logSafe('warn', 'entertainment.delivery_failed', {
          requestId,
          eventId: interaction.id,
          guildId,
          channelId,
          commandMode,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return { status: 'failed', reason: 'discord_delivery_failed' };
      }

      const finishMs = Math.trunc(this.now());
      this.safeIncrementMetric(guildId, 'entertainment_commands_used', finishMs, guildName);
      this.safeIncrementMetric(guildId, COMMAND_MODE_TO_METRIC[commandMode], finishMs, guildName);

      this.logSafe('info', 'entertainment.command.delivered', {
        requestId,
        eventId: interaction.id,
        guildId,
        channelId,
        commandMode,
      });

      return { status: 'delivered', requestId };
    } catch (error) {
      this.safeIncrementMetric(guildId, 'entertainment_generation_failures', this.now(), guildName);
      this.logSafe('error', 'entertainment.command.failed', {
        requestId,
        eventId: interaction.id,
        guildId,
        channelId,
        commandMode,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      await this.replaceDeferredWithEphemeralError(
        interaction,
        'That command failed unexpectedly on my side — try again shortly.',
      );
      return { status: 'failed', reason: 'internal_error' };
    } finally {
      this.activeControllers.delete(controller);
    }
  }

  private checkPostGenerationGate(
    guildId: string,
    channelId: string,
    commandMode: EntertainmentCommandMode,
    signal: AbortSignal,
  ): string | null {
    if (this.disposed || signal.aborted) return 'disposed';
    if (this.deps.emergencyStop.isActive()) return 'emergency_stop';
    if (!this.deps.channelAllowlist.isAllowed(guildId, channelId)) return 'channel_not_allowlisted';
    if (commandMode === 'brutal_roast' && !this.deps.guildSettings.peek(guildId).brutalRoastEnabled) {
      return 'brutal_roast_disabled';
    }
    return null;
  }

  private async validateAndResolveInputs(
    interaction: ChatInputCommandInteraction,
    commandMode: EntertainmentCommandMode,
  ): Promise<
    | {
        readonly ok: true;
        readonly targetUserId: string | null;
        readonly targetDisplayName: string | null;
        readonly cleanSubject: string;
      }
    | { readonly ok: false; readonly reason: string; readonly message: string }
  > {
    const rawSubject = this.readStringOption(interaction, commandMode);
    const maxLen = commandMode === 'verdict' ? MAX_VERDICT_CHARS : MAX_SUBJECT_CHARS;
    const cleanSubject = sanitizeBufferText(rawSubject ?? '', maxLen);

    const hasTargetOption =
      commandMode === 'roast' || commandMode === 'brutal_roast' || commandMode === 'rate';
    const targetUser: User | null = hasTargetOption
      ? (interaction.options.getUser('target') ?? null)
      : null;

    if (commandMode === 'verdict' && cleanSubject.length === 0) {
      return {
        ok: false,
        reason: 'missing_input',
        message: 'Provide a situation for AYYOO to judge.',
      };
    }

    if ((commandMode === 'roast' || commandMode === 'brutal_roast' || commandMode === 'rate') && !targetUser && cleanSubject.length === 0) {
      return {
        ok: false,
        reason: 'missing_input',
        message: 'Provide either a server member `target` or a `subject`.',
      };
    }

    if (!targetUser) {
      return {
        ok: true,
        targetUserId: null,
        targetDisplayName: null,
        cleanSubject,
      };
    }

    const activeBotId = interaction.client?.user?.id ?? this.deps.botUserId;
    if (targetUser.id === activeBotId || targetUser.bot) {
      return {
        ok: false,
        reason: 'invalid_bot_target',
        message: 'Pick an actual server member or subject — bots cannot be targeted.',
      };
    }

    const member = await this.resolveGuildMember(interaction, targetUser);
    if (!member) {
      return {
        ok: false,
        reason: 'target_not_in_guild',
        message: 'That user could not be verified as a member of this server.',
      };
    }

    return {
      ok: true,
      targetUserId: targetUser.id,
      targetDisplayName: resolveDisplayName(member as { readonly displayName?: string | null }, targetUser),
      cleanSubject,
    };
  }

  private readStringOption(interaction: ChatInputCommandInteraction, mode: EntertainmentCommandMode): string | null {
    switch (mode) {
      case 'roast':
      case 'brutal_roast':
      case 'rate':
        return interaction.options.getString('subject');
      case 'chaos':
        return interaction.options.getString('theme');
      case 'quote':
        return interaction.options.getString('topic');
      case 'verdict':
        return interaction.options.getString('situation');
    }
  }

  private async resolveGuildMember(
    interaction: ChatInputCommandInteraction,
    targetUser: User,
  ): Promise<GuildMember | { readonly displayName?: string | null } | null> {
    const rawMember = interaction.options.getMember('target');
    if (rawMember && typeof rawMember === 'object') {
      return rawMember as GuildMember;
    }

    const cached = interaction.guild?.members?.cache?.get(targetUser.id);
    if (cached) {
      return cached;
    }

    if (interaction.guild?.members && typeof interaction.guild.members.fetch === 'function') {
      try {
        const fetched = await interaction.guild.members.fetch(targetUser.id);
        return fetched ?? null;
      } catch {
        return null;
      }
    }

    return null;
  }

  private async replaceDeferredWithEphemeralError(
    interaction: ChatInputCommandInteraction,
    content: string,
  ): Promise<void> {
    if (typeof interaction.deleteReply === 'function') {
      await interaction.deleteReply().catch(() => undefined);
    }
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }

  private async safeEphemeralReply(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }

  private hasSeenInteraction(guildId: string, interactionId: string, nowMs: number): boolean {
    const key = JSON.stringify([guildId, interactionId]);
    const expiresAt = this.seenInteractions.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this.seenInteractions.delete(key);
      return false;
    }
    return true;
  }

  private markSeenInteraction(guildId: string, interactionId: string, nowMs: number): void {
    for (const [k, exp] of this.seenInteractions.entries()) {
      if (exp <= nowMs) this.seenInteractions.delete(k);
    }
    const key = JSON.stringify([guildId, interactionId]);
    if (this.seenInteractions.has(key)) this.seenInteractions.delete(key);
    while (this.seenInteractions.size >= MAX_SEEN_INTERACTIONS) {
      const oldest = this.seenInteractions.keys().next().value;
      if (oldest === undefined) break;
      this.seenInteractions.delete(oldest);
    }
    this.seenInteractions.set(key, nowMs + SEEN_INTERACTION_TTL_MS);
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
      this.logSafe('warn', 'entertainment.stat_increment_failed', {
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
      // Telemetry failures must never disrupt slash command handling.
    }
  }
}
