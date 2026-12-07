import { randomUUID } from 'node:crypto';
import type { ContextManager } from '../conversation/context-manager.js';
import type { InstanceLock } from '../services/instance-lock.js';
import type { ActivityStatsStore } from '../memory/activity-stats.js';
import type { ActivityMetricKey } from '../memory/activity-stats.js';
import type { AutonomousRateLimiter } from '../memory/autonomous-rate-limiter.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { CooldownStore } from '../memory/cooldowns.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import {
  APPROVED_AUTONOMOUS_CONFIG,
  AutonomousParticipationDecisionEngine,
} from '../orchestration/autonomous-decision-engine.js';
import type { AutonomousDecisionThresholds } from '../orchestration/autonomous-decision-engine.js';
import type { ConversationCoordinator } from '../orchestration/conversation-coordinator.js';
import type { AutonomousConversationRequest, ConversationOutcome } from '../orchestration/types.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { Logger } from '../utils/logger.js';
import { deliverAutonomousReply } from './discord-response-delivery.js';
import type { AutonomousChannelTarget, AutonomousDeliveryResult } from './discord-response-delivery.js';

export interface AutonomousParticipationConfig {
  readonly evaluationDebounceMs?: number;
  readonly autoCheckCooldownMs?: number;
  readonly autoChannelCooldownMs?: number;
  readonly safetyChannelCooldownMs?: number;
  readonly maxTrackedChannels?: number;
  readonly requestTimeoutMs?: number;
  readonly decisionThresholds?: AutonomousDecisionThresholds;
}

export interface AutonomousObservedMessageInput {
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly createdAtMs: number;
  readonly guildName?: string;
  readonly botUserId: string;
  readonly botDisplayName: string;
  readonly targetChannel: AutonomousChannelTarget;
}

export interface AutonomousManagerDeps {
  readonly contextManager: ContextManager;
  readonly coordinator: ConversationCoordinator;
  readonly rateLimiter: AutonomousRateLimiter;
  readonly cooldowns: CooldownStore;
  readonly activityStats: ActivityStatsStore;
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly memberPrivacy: MemberPrivacyStore;
  readonly emergencyStop: EmergencyStopService;
  readonly logger: Logger;
  readonly ownerId?: string;
  readonly forbiddenSecrets?: readonly string[];
  readonly config?: AutonomousParticipationConfig;
  readonly instanceLock?: InstanceLock;
  readonly now?: () => number;
}

export type AutonomousEvaluationRunResult =
  | { readonly status: 'ignored'; readonly reason: string }
  | { readonly status: 'skipped'; readonly reason: string }
  | { readonly status: 'rate_limited'; readonly retryAfterMs: number }
  | {
      readonly status: 'completed';
      readonly outcome: ConversationOutcome;
      readonly delivery: AutonomousDeliveryResult;
    };

interface PendingChannelEvaluation {
  readonly key: string;
  readonly guildId: string;
  readonly channelId: string;
  triggerMessageId: string;
  triggerUserId: string;
  triggerCreatedAtMs: number;
  guildName?: string;
  botUserId: string;
  botDisplayName: string;
  targetChannel: AutonomousChannelTarget;
  timer: ReturnType<typeof setTimeout>;
  readonly promise: Promise<AutonomousEvaluationRunResult>;
  resolve: (result: AutonomousEvaluationRunResult) => void;
}

interface InFlightEvaluation {
  readonly key: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly triggerMessageId: string;
  readonly triggerUserId: string;
  readonly controller: AbortController;
  readonly promise: Promise<AutonomousEvaluationRunResult>;
}

const MAX_RECENT_BOT_OUTPUTS = 5;
const MAX_DELIVERED_TRIGGERS = 512;

function validatePositiveDuration(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite millisecond duration; received ${String(value)}`);
  }
  const truncated = Math.trunc(value);
  if (truncated <= 0) {
    throw new RangeError(`${label} must truncate to >= 1 millisecond; received ${String(value)}`);
  }
  return truncated;
}

function buildChannelKey(guildId: string, channelId: string): string {
  return JSON.stringify([guildId, channelId]);
}

function buildTriggerDeliveryKey(guildId: string, channelId: string, triggerMessageId: string): string {
  return JSON.stringify([guildId, channelId, triggerMessageId]);
}

function isM5SafetyOutcome(outcome: ConversationOutcome): boolean {
  return (
    (outcome.outcome === 'suppressed' && outcome.reason === 'safety_blocked') ||
    (outcome.outcome === 'validation_failed' && outcome.validationReason === 'safety_filter_blocked')
  );
}

function isCancellationOrPolicySuppression(
  outcome: ConversationOutcome,
  aborted: boolean,
  disposed: boolean,
): boolean {
  if (disposed || aborted) return true;
  if (outcome.outcome === 'cancelled' || outcome.outcome === 'stale') return true;
  if (outcome.outcome === 'suppressed') {
    return (
      outcome.reason === 'emergency_stop' ||
      outcome.reason === 'quiet_mode' ||
      outcome.reason === 'observation_disabled' ||
      outcome.reason === 'channel_not_allowlisted' ||
      outcome.reason === 'author_opted_out' ||
      outcome.reason === 'cooldown_active'
    );
  }
  return outcome.outcome === 'rejected' || outcome.outcome === 'failed';
}

/**
 * Coordinates M7 autonomous participation:
 *  - bounded trailing 6,000 ms per-channel evaluation debounce & burst coalescing
 *  - strict single-flight evaluation lock per channel & interactive mention preemption
 *  - Tier-1 deterministic gates prior to quota reservation or Ollama generation
 *  - M1 `AutonomousRateLimiter` reserve -> commit / release / ambiguous lifecycle
 *  - post-settlement `auto_check` (60s), delivery-linked `auto_channel` (600s), and `safety_channel` (300s)
 *  - M5 orchestration, M4 standalone formatting, confirmed Discord delivery, and M7 metrics
 */
export class AutonomousParticipationManager {
  public readonly evaluationDebounceMs: number;
  public readonly autoCheckCooldownMs: number;
  public readonly autoChannelCooldownMs: number;
  public readonly safetyChannelCooldownMs: number;
  public readonly maxTrackedChannels: number;
  public readonly decisionEngine: AutonomousParticipationDecisionEngine;

  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly pendingEvaluations = new Map<string, PendingChannelEvaluation>();
  private readonly inFlightChannels = new Map<string, InFlightEvaluation>();
  private readonly interactiveChannelCounts = new Map<string, number>();
  private readonly deliveredTriggers = new Set<string>();
  private readonly unsubscribeEmergencyStop: () => void;
  private disposed = false;

  public constructor(private readonly deps: AutonomousManagerDeps) {
    this.now = deps.now ?? (() => Date.now());
    const cfg = deps.config ?? {};

    this.evaluationDebounceMs = validatePositiveDuration(
      cfg.evaluationDebounceMs,
      APPROVED_AUTONOMOUS_CONFIG.evaluationDebounceMs,
      'evaluationDebounceMs',
    );
    this.autoCheckCooldownMs = validatePositiveDuration(
      cfg.autoCheckCooldownMs,
      APPROVED_AUTONOMOUS_CONFIG.autoCheckCooldownMs,
      'autoCheckCooldownMs',
    );
    this.autoChannelCooldownMs = validatePositiveDuration(
      cfg.autoChannelCooldownMs,
      APPROVED_AUTONOMOUS_CONFIG.autoChannelCooldownMs,
      'autoChannelCooldownMs',
    );
    this.safetyChannelCooldownMs = validatePositiveDuration(
      cfg.safetyChannelCooldownMs,
      APPROVED_AUTONOMOUS_CONFIG.safetyChannelCooldownMs,
      'safetyChannelCooldownMs',
    );
    this.maxTrackedChannels = validatePositiveDuration(
      cfg.maxTrackedChannels,
      APPROVED_AUTONOMOUS_CONFIG.maxTrackedChannels,
      'maxTrackedChannels',
    );
    this.requestTimeoutMs = validatePositiveDuration(cfg.requestTimeoutMs, 45_000, 'requestTimeoutMs');

    this.decisionEngine = new AutonomousParticipationDecisionEngine(cfg.decisionThresholds);

    this.unsubscribeEmergencyStop = deps.emergencyStop.onHalt(() => {
      this.cancelAll('emergency_stop');
    });
  }

  public pendingCount(): number {
    return this.pendingEvaluations.size;
  }

  public inFlightCount(): number {
    return this.inFlightChannels.size;
  }

  /**
   * Schedules or refreshes the 6,000 ms trailing debounce window for an eligible passive
   * shared message. Returns the scheduled evaluation promise when queued, or null when skipped
   * before scheduling (disposed, Emergency Stop, Quiet Mode, unallowlisted, or active channel work).
   */
  public onObservedMessage(input: AutonomousObservedMessageInput): Promise<AutonomousEvaluationRunResult> | null {
    if (this.disposed) return null;
    if (!input.guildId || !input.channelId || !input.messageId || !input.authorId) return null;

    const key = buildChannelKey(input.guildId, input.channelId);

    this.deps.emergencyStop.syncExternalHalt();
    if (this.deps.emergencyStop.isActive()) {
      this.cancelChannel(input.guildId, input.channelId, 'emergency_stop');
      return null;
    }

    if (!this.deps.channelAllowlist.isAllowed(input.guildId, input.channelId)) {
      this.cancelChannel(input.guildId, input.channelId, 'channel_not_allowlisted');
      return null;
    }

    const settings = this.deps.guildSettings.peek(input.guildId);
    if (!settings.observationEnabled || settings.quietMode) {
      this.cancelChannel(input.guildId, input.channelId, settings.quietMode ? 'quiet_mode' : 'observation_disabled');
      return null;
    }

    // Do not overlap with an active interactive mention or an already running channel evaluation.
    if ((this.interactiveChannelCounts.get(key) ?? 0) > 0 || this.inFlightChannels.has(key)) {
      return null;
    }

    const existing = this.pendingEvaluations.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.triggerMessageId = input.messageId;
      existing.triggerUserId = input.authorId;
      existing.triggerCreatedAtMs = input.createdAtMs;
      existing.guildName = input.guildName;
      existing.botUserId = input.botUserId;
      existing.botDisplayName = input.botDisplayName;
      existing.targetChannel = input.targetChannel;
      existing.timer = this.scheduleTimer(existing);

      // Refresh LRU ordering.
      this.pendingEvaluations.delete(key);
      this.pendingEvaluations.set(key, existing);
      return existing.promise;
    }

    while (this.pendingEvaluations.size >= this.maxTrackedChannels) {
      const oldestKey = this.pendingEvaluations.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.pendingEvaluations.get(oldestKey);
      if (evicted) {
        clearTimeout(evicted.timer);
        this.pendingEvaluations.delete(oldestKey);
        evicted.resolve({ status: 'ignored', reason: 'channel_lru_evicted' });
      }
    }

    let resolveFn!: (result: AutonomousEvaluationRunResult) => void;
    const promise = new Promise<AutonomousEvaluationRunResult>((resolve) => {
      resolveFn = resolve;
    });

    const entry: PendingChannelEvaluation = {
      key,
      guildId: input.guildId,
      channelId: input.channelId,
      triggerMessageId: input.messageId,
      triggerUserId: input.authorId,
      triggerCreatedAtMs: input.createdAtMs,
      ...(input.guildName ? { guildName: input.guildName } : {}),
      botUserId: input.botUserId,
      botDisplayName: input.botDisplayName,
      targetChannel: input.targetChannel,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      promise,
      resolve: resolveFn,
    };

    entry.timer = this.scheduleTimer(entry);
    this.pendingEvaluations.set(key, entry);
    return promise;
  }

  /** Marks an interactive mention active in `(guildId, channelId)` and preempts autonomous work. */
  public onInteractiveMentionStart(guildId: string, channelId: string): void {
    const key = buildChannelKey(guildId, channelId);
    this.interactiveChannelCounts.set(key, (this.interactiveChannelCounts.get(key) ?? 0) + 1);
    this.cancelChannel(guildId, channelId, 'interactive_mention_preempted');
  }

  public onInteractiveMentionFinish(guildId: string, channelId: string): void {
    const key = buildChannelKey(guildId, channelId);
    const next = (this.interactiveChannelCounts.get(key) ?? 0) - 1;
    if (next <= 0) {
      this.interactiveChannelCounts.delete(key);
    } else {
      this.interactiveChannelCounts.set(key, next);
    }
  }

  public onChannelRemoved(guildId: string, channelId: string): void {
    this.cancelChannel(guildId, channelId, 'channel_removed');
  }

  public onChannelsCleared(guildId: string): void {
    this.cancelGuild(guildId, 'channels_cleared');
  }

  public onObservationDisabled(guildId: string): void {
    this.cancelGuild(guildId, 'observation_disabled');
  }

  public onQuietModeEnabled(guildId: string): void {
    this.cancelGuild(guildId, 'quiet_mode');
  }

  public onMemberOptOut(guildId: string, userId: string): void {
    for (const pending of [...this.pendingEvaluations.values()]) {
      if (pending.guildId === guildId && pending.triggerUserId === userId) {
        this.cancelChannel(guildId, pending.channelId, 'author_opted_out');
      }
    }
    for (const active of [...this.inFlightChannels.values()]) {
      if (active.guildId === guildId && active.triggerUserId === userId) {
        active.controller.abort();
      }
    }
  }

  public onMessageUpdated(guildId: string, channelId: string, messageId: string): void {
    const key = buildChannelKey(guildId, channelId);
    const active = this.inFlightChannels.get(key);
    if (active && active.triggerMessageId === messageId) {
      active.controller.abort();
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEmergencyStop();
    this.cancelAll('disposed');
    this.interactiveChannelCounts.clear();
    this.deliveredTriggers.clear();
  }

  private scheduleTimer(entry: PendingChannelEvaluation): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.pendingEvaluations.get(entry.key) !== entry) {
        return;
      }
      this.pendingEvaluations.delete(entry.key);
      void this.runChannelEvaluation(entry).then(entry.resolve, () => {
        entry.resolve({ status: 'ignored', reason: 'internal_error' });
      });
    }, this.evaluationDebounceMs);
    timer.unref?.();
    return timer;
  }

  private cancelChannel(guildId: string, channelId: string, reason: string): void {
    const key = buildChannelKey(guildId, channelId);
    const pending = this.pendingEvaluations.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingEvaluations.delete(key);
      pending.resolve({ status: 'ignored', reason });
    }
    const active = this.inFlightChannels.get(key);
    if (active && !active.controller.signal.aborted) {
      active.controller.abort();
    }
  }

  private cancelGuild(guildId: string, reason: string): void {
    for (const pending of [...this.pendingEvaluations.values()]) {
      if (pending.guildId === guildId) {
        this.cancelChannel(guildId, pending.channelId, reason);
      }
    }
    for (const active of [...this.inFlightChannels.values()]) {
      if (active.guildId === guildId && !active.controller.signal.aborted) {
        active.controller.abort();
      }
    }
  }

  private cancelAll(reason: string): void {
    for (const pending of [...this.pendingEvaluations.values()]) {
      clearTimeout(pending.timer);
      this.pendingEvaluations.delete(pending.key);
      pending.resolve({ status: 'ignored', reason });
    }
    for (const active of [...this.inFlightChannels.values()]) {
      if (!active.controller.signal.aborted) {
        active.controller.abort();
      }
    }
  }

  private async runChannelEvaluation(
    entry: PendingChannelEvaluation,
  ): Promise<AutonomousEvaluationRunResult> {
    const { key, guildId, channelId, triggerMessageId, triggerUserId, guildName } = entry;

    // Pre-check fast gates BEFORE starting a formal evaluation or touching `autonomous_checks`.
    if (this.disposed) {
      return { status: 'ignored', reason: 'disposed' };
    }
    if (this.inFlightChannels.has(key)) {
      return { status: 'ignored', reason: 'evaluation_already_in_flight' };
    }
    if ((this.interactiveChannelCounts.get(key) ?? 0) > 0) {
      return { status: 'ignored', reason: 'interactive_mention_active' };
    }

    this.deps.emergencyStop.syncExternalHalt();
    if (this.deps.emergencyStop.isActive()) {
      return { status: 'ignored', reason: 'emergency_stop' };
    }

    if (!this.deps.channelAllowlist.isAllowed(guildId, channelId)) {
      return { status: 'ignored', reason: 'channel_not_allowlisted' };
    }

    const settings = this.deps.guildSettings.peek(guildId);
    if (!settings.observationEnabled) {
      return { status: 'ignored', reason: 'observation_disabled' };
    }
    if (settings.quietMode) {
      return { status: 'ignored', reason: 'quiet_mode' };
    }

    if (this.deps.memberPrivacy.isOptedOut(guildId, triggerUserId)) {
      return { status: 'ignored', reason: 'author_opted_out' };
    }

    const checkNowMs = Math.trunc(this.now());
    if (this.deps.cooldowns.isActive(guildId, 'safety_channel', channelId, checkNowMs)) {
      return { status: 'ignored', reason: 'safety_cooldown_active' };
    }
    if (this.deps.cooldowns.isActive(guildId, 'auto_channel', channelId, checkNowMs)) {
      return { status: 'ignored', reason: 'auto_channel_cooldown_active' };
    }
    if (this.deps.cooldowns.isActive(guildId, 'auto_check', channelId, checkNowMs)) {
      return { status: 'ignored', reason: 'auto_check_cooldown_active' };
    }

    const controller = new AbortController();
    let resolveInFlight!: (res: AutonomousEvaluationRunResult) => void;
    const inFlightPromise = new Promise<AutonomousEvaluationRunResult>((resolve) => {
      resolveInFlight = resolve;
    });

    const inFlight: InFlightEvaluation = {
      key,
      guildId,
      channelId,
      triggerMessageId,
      triggerUserId,
      controller,
      promise: inFlightPromise,
    };
    this.inFlightChannels.set(key, inFlight);

    let autoCheckApplied = false;
    let autoChannelApplied = false;
    let safetyCooldownApplied = false;

    const applyAutoCheckOnce = (ts: number): void => {
      if (autoCheckApplied || this.disposed) return;
      autoCheckApplied = true;
      this.safeSetCooldown(guildId, 'auto_check', channelId, this.autoCheckCooldownMs, {
        nowMs: ts,
        ...(guildName ? { guildName } : {}),
      });
    };

    const applyAutoChannelOnce = (ts: number): void => {
      if (autoChannelApplied || this.disposed) return;
      autoChannelApplied = true;
      this.safeSetCooldown(guildId, 'auto_channel', channelId, this.autoChannelCooldownMs, {
        nowMs: ts,
        ...(guildName ? { guildName } : {}),
      });
    };

    const applySafetyCooldownOnce = (ts: number): void => {
      if (safetyCooldownApplied || this.disposed) return;
      safetyCooldownApplied = true;
      this.safeSetCooldown(guildId, 'safety_channel', channelId, this.safetyChannelCooldownMs, {
        nowMs: ts,
        preserveLonger: true,
        ...(guildName ? { guildName } : {}),
      });
    };

    let reservationId: number | null = null;
    let reservationSettled = false;

    try {
      // Formal check starts -> count strictly once per settled channel evaluation.
      this.safeIncrementMetric(guildId, 'autonomous_checks', checkNowMs, guildName);

      // Read volatile 30-minute M3 buffer so we enforce both 5-msg bot gap and 5-min recency cleanly.
      const rawMessages = this.deps.contextManager.buffer.getMessages(guildId, channelId, {
        nowMs: checkNowMs,
      });
      const eligibleMessages = [];
      for (const msg of rawMessages) {
        if (!msg.isBot && this.deps.memberPrivacy.isOptedOut(guildId, msg.authorId)) {
          this.deps.contextManager.buffer.scrubAuthorInGuild(guildId, msg.authorId);
          continue;
        }
        eligibleMessages.push(msg);
      }

      const decision = this.decisionEngine.evaluate({
        messages: eligibleMessages,
        triggerMessageId,
        nowMs: checkNowMs,
      });

      if (!decision.speak) {
        const settleMs = Math.trunc(this.now());
        if (decision.reason === 'safety_blocked') {
          applySafetyCooldownOnce(settleMs);
        }
        applyAutoCheckOnce(settleMs);
        this.safeIncrementMetric(guildId, 'autonomous_skipped', settleMs, guildName);
        this.logSafe('debug', 'autonomous.check.skipped', {
          guildId,
          channelId,
          eventId: triggerMessageId,
          reason: decision.reason,
          recentHumanCount: decision.recentHumanCount,
          humanMessagesSinceBot: decision.humanMessagesSinceBot,
        });
        const skipResult: AutonomousEvaluationRunResult = {
          status: 'skipped',
          reason: decision.reason,
        };
        resolveInFlight(skipResult);
        return skipResult;
      }

      if (this.disposed || controller.signal.aborted || this.deps.emergencyStop.isActive()) {
        const cancelResult: AutonomousEvaluationRunResult = {
          status: 'ignored',
          reason: 'cancelled_before_reserve',
        };
        resolveInFlight(cancelResult);
        return cancelResult;
      }

      // Atomically reserve M1 hourly rate-limit capacity BEFORE invoking Ollama / M5.
      const reserveNowMs = Math.trunc(this.now());
      const reserveResult = this.deps.rateLimiter.reserve(guildId, channelId, {
        nowMs: reserveNowMs,
        ...(guildName ? { guildName } : {}),
      });

      if (!reserveResult.reserved) {
        applyAutoCheckOnce(reserveNowMs);
        this.safeIncrementMetric(guildId, 'rate_limited', reserveNowMs, guildName);
        this.logSafe('info', 'autonomous.rate_limited', {
          guildId,
          channelId,
          eventId: triggerMessageId,
          activeCount: reserveResult.activeCount,
          retryAfterMs: reserveResult.retryAfterMs,
        });
        const limitedResult: AutonomousEvaluationRunResult = {
          status: 'rate_limited',
          retryAfterMs: reserveResult.retryAfterMs,
        };
        resolveInFlight(limitedResult);
        return limitedResult;
      }

      reservationId = reserveResult.reservationId;

      this.logSafe('debug', 'autonomous.queue.accepted', {
        guildId,
        channelId,
        eventId: decision.triggerMessageId,
      });

      const recentBotOutputs = eligibleMessages
        .filter((m) => m.isBot && m.content.trim().length > 0)
        .slice(-MAX_RECENT_BOT_OUTPUTS)
        .map((m) => m.content);

      const requestId = randomUUID();
      const request: AutonomousConversationRequest = {
        requestId,
        eventId: decision.triggerMessageId,
        guildId,
        channelId,
        requestType: 'autonomous',
        priority: 'autonomous',
        triggerUserId: decision.triggerUserId,
        triggerMessageId: decision.triggerMessageId,
        createdAtMs: entry.triggerCreatedAtMs,
        signal: controller.signal,
        timeoutMs: this.requestTimeoutMs,
        extraTaskDirective: decision.extraTaskDirective,
        ...(recentBotOutputs.length > 0 ? { recentBotOutputs } : {}),
      };

      const outcome = await this.deps.coordinator.process(request);

      this.logSafe('debug', 'autonomous.generation.finished', {
        guildId,
        channelId,
        eventId: decision.triggerMessageId,
        outcome: outcome.outcome,
      });

      if (outcome.outcome !== 'completed' || this.disposed || controller.signal.aborted) {
        this.safeReleaseReservation(reservationId);
        reservationSettled = true;

        const settleMs = Math.trunc(this.now());
        const safetyVeto = !this.disposed && !controller.signal.aborted && isM5SafetyOutcome(outcome);

        if (safetyVeto) {
          // ConversationCoordinator applies safety_channel when safetyChannelMs is configured.
          const m5AppliedSafetyCooldown =
            typeof this.deps.coordinator.policy?.cooldownConfig?.channelCooldownsMs?.safetyChannelMs === 'number';
          if (m5AppliedSafetyCooldown) {
            safetyCooldownApplied = true;
          } else {
            applySafetyCooldownOnce(settleMs);
          }
          this.safeIncrementMetric(guildId, 'autonomous_skipped', settleMs, guildName);
        }

        const abortedOrCancelled = isCancellationOrPolicySuppression(
          outcome,
          controller.signal.aborted,
          this.disposed,
        );

        // Preserve zero cooldown leakage on cancellation, E-Stop, preemption, or invalidation.
        if (!abortedOrCancelled || safetyVeto) {
          applyAutoCheckOnce(settleMs);
        }

        const result: AutonomousEvaluationRunResult = {
          status: 'completed',
          outcome,
          delivery: {
            delivered: false,
            wireOutcome: 'pre_delivery_failure',
            reason:
              this.disposed || controller.signal.aborted
                ? 'shutting_down'
                : 'not_deliverable',
          },
        };
        resolveInFlight(result);
        return result;
      }

      // Duplicate delivery guard prior to REST call.
      const dedupTriggerKey = buildTriggerDeliveryKey(guildId, channelId, decision.triggerMessageId);
      if (this.deliveredTriggers.has(dedupTriggerKey)) {
        this.safeReleaseReservation(reservationId);
        reservationSettled = true;
        const dupResult: AutonomousEvaluationRunResult = {
          status: 'completed',
          outcome,
          delivery: {
            delivered: false,
            wireOutcome: 'pre_delivery_failure',
            reason: 'coalesced_duplicate',
          },
        };
        resolveInFlight(dupResult);
        return dupResult;
      }

      const delivery = await deliverAutonomousReply({
        targetChannel: entry.targetChannel,
        triggerUserId: decision.triggerUserId,
        botUserId: entry.botUserId,
        requestId,
        eventId: decision.triggerMessageId,
        outcome,
        deps: {
          emergencyStop: this.deps.emergencyStop,
          channelAllowlist: this.deps.channelAllowlist,
          guildSettings: this.deps.guildSettings,
          memberPrivacy: this.deps.memberPrivacy,
          cooldowns: this.deps.cooldowns,
          logger: this.deps.logger,
          ...(this.deps.ownerId ? { ownerId: this.deps.ownerId } : {}),
          ...(this.deps.forbiddenSecrets ? { forbiddenSecrets: this.deps.forbiddenSecrets } : {}),
          ...(this.deps.instanceLock ? { instanceLock: this.deps.instanceLock } : {}),
          shutdownSignal: controller.signal,
          now: this.now,
        },
      });

      const finishMs = Math.trunc(this.now());

      this.logSafe('debug', 'autonomous.delivery.finished', {
        guildId,
        channelId,
        eventId: decision.triggerMessageId,
        wireOutcome: delivery.wireOutcome,
        ...(!delivery.delivered ? { reason: delivery.reason } : {}),
      });

      if (delivery.wireOutcome === 'delivered') {
        this.recordDeliveredTrigger(dedupTriggerKey);
        this.safeCommitReservation(reservationId, finishMs);
        reservationSettled = true;
        this.safeIncrementMetric(guildId, 'autonomous_spoken', finishMs, guildName);
        applyAutoChannelOnce(finishMs);
        applyAutoCheckOnce(finishMs);

        if (delivery.sentMessageId) {
          this.deps.contextManager.recordBotSharedMessage({
            guildId,
            channelId,
            messageId: delivery.sentMessageId,
            botUserId: entry.botUserId,
            displayName: entry.botDisplayName,
            content: delivery.validatedText,
            createdAtMs: finishMs,
            replyTo: null,
          });
        }
      } else if (delivery.wireOutcome === 'ambiguous_failure') {
        // Conservatively retain rate slot + activate auto_channel; increment neither spoken nor skipped.
        this.safeMarkAmbiguousReservation(reservationId, finishMs, delivery.reason);
        reservationSettled = true;
        applyAutoChannelOnce(finishMs);
        applyAutoCheckOnce(finishMs);
      } else {
        // Definitive pre-delivery failure: release reservation cleanly and do not trigger auto_channel.
        this.safeReleaseReservation(reservationId);
        reservationSettled = true;

        const cancelledPreSend =
          this.disposed ||
          controller.signal.aborted ||
          delivery.reason === 'shutting_down' ||
          delivery.reason === 'emergency_stop' ||
          delivery.reason === 'quiet_mode' ||
          delivery.reason === 'observation_disabled' ||
          delivery.reason === 'channel_not_allowlisted' ||
          delivery.reason === 'caller_opted_out';

        if (!cancelledPreSend) {
          applyAutoCheckOnce(finishMs);
        }
      }

      const finalResult: AutonomousEvaluationRunResult = {
        status: 'completed',
        outcome,
        delivery,
      };
      resolveInFlight(finalResult);
      return finalResult;
    } catch (error) {
      this.logSafe('error', 'autonomous.evaluation.failed', {
        guildId,
        channelId,
        eventId: triggerMessageId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      const errResult: AutonomousEvaluationRunResult = {
        status: 'ignored',
        reason: 'internal_error',
      };
      resolveInFlight(errResult);
      return errResult;
    } finally {
      if (reservationId !== null && !reservationSettled) {
        this.safeReleaseReservation(reservationId);
      }
      if (this.inFlightChannels.get(key) === inFlight) {
        this.inFlightChannels.delete(key);
      }
    }
  }

  private recordDeliveredTrigger(key: string): void {
    while (this.deliveredTriggers.size >= MAX_DELIVERED_TRIGGERS) {
      const oldest = this.deliveredTriggers.values().next().value;
      if (oldest === undefined) break;
      this.deliveredTriggers.delete(oldest);
    }
    this.deliveredTriggers.add(key);
  }

  private safeCommitReservation(reservationId: number, finishMs: number): void {
    try {
      this.deps.rateLimiter.commit(reservationId, { finishMs });
    } catch (error) {
      this.logSafe('warn', 'autonomous.rate_commit_failed', {
        reservationId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private safeReleaseReservation(reservationId: number): void {
    try {
      this.deps.rateLimiter.releaseOnDefinitiveFailure(reservationId);
    } catch (error) {
      this.logSafe('warn', 'autonomous.rate_release_failed', {
        reservationId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private safeMarkAmbiguousReservation(reservationId: number, failMs: number, errorCode: string): void {
    try {
      this.deps.rateLimiter.markAmbiguous(reservationId, { failMs, errorCode });
    } catch (error) {
      this.logSafe('warn', 'autonomous.rate_ambiguous_failed', {
        reservationId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private safeSetCooldown(
    guildId: string,
    kind: 'auto_check' | 'auto_channel' | 'safety_channel',
    channelId: string,
    durationMs: number,
    options: { readonly nowMs: number; readonly preserveLonger?: boolean; readonly guildName?: string },
  ): void {
    try {
      this.deps.cooldowns.set(guildId, kind, channelId, durationMs, options);
    } catch (error) {
      this.logSafe('warn', 'autonomous.cooldown_write_failed', {
        guildId,
        channelId,
        kind,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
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
      this.logSafe('warn', 'autonomous.stat_increment_failed', {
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
      // Telemetry errors must never disrupt autonomous participation.
    }
  }
}
