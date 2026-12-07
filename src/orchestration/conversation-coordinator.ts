import type { ContextRetrievalResult, RetrievedConversationContext } from '../conversation/types.js';
import type { GenerateResponseResult } from '../conversation/response-generator.js';
import type { ActivityMetricKey } from '../memory/activity-stats.js';
import { ParticipationDecisionService, validateConversationRequest } from './participation-decision.js';
import { RequestDeduplicator } from './request-deduplicator.js';
import { RequestLifecycleManager } from './request-lifecycle.js';
import type {
  ConversationDependencies,
  ConversationOutcome,
  ConversationRequest,
} from './types.js';

export type LifecycleTelemetryEvent =
  | 'request.received'
  | 'request.coalesced'
  | 'request.rejected'
  | 'request.suppressed'
  | 'request.context_ready'
  | 'request.generation_started'
  | 'request.generation_completed'
  | 'request.cancelled'
  | 'request.stale'
  | 'request.failed';

interface PrivacySafeLogFields {
  readonly event: LifecycleTelemetryEvent;
  readonly requestId: string;
  readonly eventId?: string;
  readonly guildId?: string;
  readonly channelId?: string;
  readonly requestType?: string;
  readonly priority?: string;
  readonly outcome?: string;
  readonly reason?: string;
  readonly coalesced?: boolean;
  readonly responseSource?: string;
  readonly language?: string;
  readonly contextMode?: string;
  readonly messageCount?: number;
  readonly latencyMs?: number;
  readonly queueWaitMs?: number;
  readonly safetyCategory?: string;
  readonly validationReason?: string;
  readonly errorName?: string;
}

type AbortOrigin = 'caller_cancelled' | 'timeout' | 'emergency_stop' | null;

function mapContextFailureToOutcomeKind(reason: Exclude<ContextRetrievalResult, { ok: true }>['reason']): 'rejected' | 'suppressed' {
  switch (reason) {
    case 'malformed_input':
    case 'channel_not_allowlisted':
    case 'caller_opted_out':
      return 'rejected';
    case 'emergency_stop':
    case 'observation_disabled':
    case 'quiet_mode':
    case 'safety_blocked':
    case 'no_eligible_context':
      return 'suppressed';
  }
}

/**
 * Orchestrates M5-A lifecycle state, M5-B deduplication & policy/cooldown admission,
 * M3 context acquisition + guaranteed release, M4 model generation/validation,
 * M1 authoritative counters, linked cancellation/timeouts, and privacy-safe telemetry.
 */
export class ConversationCoordinator {
  public readonly lifecycle: RequestLifecycleManager;
  public readonly deduplicator: RequestDeduplicator;
  public readonly policy: ParticipationDecisionService;
  private readonly now: () => number;

  public constructor(private readonly deps: ConversationDependencies) {
    this.now = deps.now ?? (() => Date.now());
    this.lifecycle = new RequestLifecycleManager({ now: this.now });
    this.deduplicator = new RequestDeduplicator({
      ...deps.dedupConfig,
      now: this.now,
    });
    this.policy = new ParticipationDecisionService({
      guildSettings: deps.guildSettings,
      channelAllowlist: deps.channelAllowlist,
      memberPrivacy: deps.memberPrivacy,
      cooldowns: deps.cooldowns,
      userCooldowns: deps.contextManager.userCooldowns,
      emergencyStop: deps.emergencyStop,
      ...(deps.cooldownConfig ? { cooldownConfig: deps.cooldownConfig } : {}),
      now: this.now,
    });
  }

  public activeRequestCount(): number {
    return this.lifecycle.activeCount();
  }

  public inFlightEventCount(): number {
    return this.deduplicator.inFlightCount();
  }

  public cachedDedupCount(): number {
    return this.deduplicator.cachedCount();
  }

  public async process(rawRequest: ConversationRequest | unknown): Promise<ConversationOutcome> {
    // Stage 1 & 2: Structural validation runs before dedup, policy, cooldowns, or stats.
    const validation = validateConversationRequest(rawRequest);
    if (!validation.valid) {
      const requestId =
        typeof (rawRequest as { requestId?: unknown } | null)?.requestId === 'string' &&
        (rawRequest as { requestId: string }).requestId.trim().length > 0
          ? (rawRequest as { requestId: string }).requestId
          : 'invalid-request';

      this.logTelemetry('info', {
        event: 'request.rejected',
        requestId,
        outcome: 'rejected',
        reason: 'malformed_request',
      });

      return {
        outcome: 'rejected',
        response: null,
        requestId,
        coalesced: false,
        reason: validation.detail,
      };
    }

    const request = validation.request;
    this.logTelemetry('debug', {
      event: 'request.received',
      requestId: request.requestId,
      eventId: request.eventId,
      guildId: request.guildId,
      channelId: request.channelId,
      requestType: request.requestType,
      priority: request.priority,
    });

    let primaryStarted = false;
    const outcome = await this.deduplicator.execute(
      {
        requestId: request.requestId,
        guildId: request.guildId,
        requestType: request.requestType,
        eventId: request.eventId,
        ...(request.signal ? { signal: request.signal } : {}),
      },
      async () => {
        primaryStarted = true;
        return this.executePrimaryRequest(request);
      },
    );

    if (outcome.coalesced) {
      this.logTelemetry('debug', {
        event: outcome.outcome === 'cancelled' ? 'request.cancelled' : 'request.coalesced',
        requestId: request.requestId,
        eventId: request.eventId,
        guildId: request.guildId,
        channelId: request.channelId,
        requestType: request.requestType,
        priority: request.priority,
        outcome: outcome.outcome,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        coalesced: true,
      });
    } else if (!primaryStarted) {
      if (outcome.outcome === 'rejected' && outcome.reason === 'duplicate_event') {
        this.logTelemetry('debug', {
          event: 'request.rejected',
          requestId: request.requestId,
          eventId: request.eventId,
          guildId: request.guildId,
          channelId: request.channelId,
          requestType: request.requestType,
          priority: request.priority,
          outcome: 'rejected',
          reason: 'duplicate_event',
          coalesced: false,
        });
      } else if (outcome.outcome === 'cancelled') {
        this.logTelemetry('debug', {
          event: 'request.cancelled',
          requestId: request.requestId,
          eventId: request.eventId,
          guildId: request.guildId,
          channelId: request.channelId,
          requestType: request.requestType,
          priority: request.priority,
          outcome: 'cancelled',
          reason: outcome.reason,
          coalesced: false,
        });
      }
    }

    return outcome;
  }

  private async executePrimaryRequest(request: ConversationRequest): Promise<ConversationOutcome> {
    this.lifecycle.begin({
      requestId: request.requestId,
      eventId: request.eventId,
      guildId: request.guildId,
      channelId: request.channelId,
      requestType: request.requestType,
      priority: request.priority,
      nowMs: this.now(),
    });

    try {
      this.lifecycle.transition(request.requestId, 'VALIDATING', { nowMs: this.now() });

      if (request.signal?.aborted) {
        this.lifecycle.finish(request.requestId, 'CANCELLED', { reason: 'caller_cancelled', nowMs: this.now() });
        this.logOutcomeEvent('request.cancelled', request, 'cancelled', 'caller_cancelled');
        return {
          outcome: 'cancelled',
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason: 'caller_cancelled',
        };
      }

      // Stage 3: Policy coordination & immediate admission-based cooldown activation.
      this.lifecycle.transition(request.requestId, 'POLICY_CHECKING', { nowMs: this.now() });
      const decision = this.policy.evaluateAndAdmit(request, this.now());
      if (!decision.admitted) {
        const terminal = decision.outcome === 'rejected' ? 'REJECTED' : 'SUPPRESSED';
        this.lifecycle.finish(request.requestId, terminal, { reason: decision.reason, nowMs: this.now() });
        this.logOutcomeEvent(
          decision.outcome === 'rejected' ? 'request.rejected' : 'request.suppressed',
          request,
          decision.outcome,
          decision.reason,
        );
        return {
          outcome: decision.outcome,
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason: decision.reason,
        };
      }

      // Stage 4: Acquire M3 shared or opted-out isolated context (never reconstructing opted-out history).
      const retrieval = this.acquireM3Context(request, decision.contextMode);
      if (!retrieval.ok) {
        return this.handleContextRetrievalFailure(request, retrieval.reason, retrieval.assessment?.category);
      }

      const context = retrieval.value;
      // Guarantee M3 manifest release inside RequestLifecycleManager LIFO cleanup on every terminal exit.
      const cleanupRegistered = this.lifecycle.registerCleanup(request.requestId, () => {
        context.release();
      });
      if (!cleanupRegistered) {
        context.release();
        this.lifecycle.finish(request.requestId, 'FAILED', { reason: 'internal_error', nowMs: this.now() });
        return {
          outcome: 'failed',
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason: 'internal_error',
        };
      }

      this.lifecycle.transition(request.requestId, 'CONTEXT_READY', { nowMs: this.now() });
      this.logTelemetry('debug', {
        event: 'request.context_ready',
        requestId: request.requestId,
        eventId: request.eventId,
        guildId: request.guildId,
        channelId: request.channelId,
        requestType: request.requestType,
        priority: request.priority,
        contextMode: context.mode,
        messageCount: context.messages.length,
      });

      return await this.runGenerationPipeline(request, context, decision.roastLevel);
    } catch (error) {
      this.lifecycle.finish(request.requestId, 'FAILED', { reason: 'internal_error', nowMs: this.now() });
      this.logTelemetry('error', {
        event: 'request.failed',
        requestId: request.requestId,
        eventId: request.eventId,
        guildId: request.guildId,
        channelId: request.channelId,
        requestType: request.requestType,
        priority: request.priority,
        outcome: 'failed',
        reason: 'internal_error',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return {
        outcome: 'failed',
        response: null,
        requestId: request.requestId,
        coalesced: false,
        reason: 'internal_error',
      };
    } finally {
      await this.lifecycle.release(request.requestId);
    }
  }

  private acquireM3Context(
    request: ConversationRequest,
    contextMode: 'shared_mention' | 'shared_autonomous' | 'shared_command' | 'isolated_opt_out' | 'isolated_command',
  ): ContextRetrievalResult {
    if (contextMode === 'isolated_opt_out') {
      if (request.requestType !== 'mention' || !request.isolatedTurn) {
        return { ok: false, reason: 'malformed_input' };
      }
      return this.deps.contextManager.createIsolatedRequestContext({
        guildId: request.guildId,
        channelId: request.channelId,
        mode: 'isolated_opt_out',
        callerId: request.triggerUserId,
        displayName: request.isolatedTurn.displayName,
        content: request.isolatedTurn.content,
        ...(request.triggerMessageId ? { messageId: request.triggerMessageId } : {}),
        createdAtMs: request.createdAtMs,
        ...(request.isolatedTurn.safeNonOptedOutReply !== undefined
          ? { safeNonOptedOutReply: request.isolatedTurn.safeNonOptedOutReply }
          : {}),
      });
    }

    if (contextMode === 'isolated_command') {
      if (request.requestType !== 'command' || !request.standaloneCommand || !request.isolatedTurn) {
        return { ok: false, reason: 'malformed_input' };
      }
      return this.deps.contextManager.createIsolatedRequestContext({
        guildId: request.guildId,
        channelId: request.channelId,
        mode: 'isolated_command',
        skipObservationCheck: true,
        callerId: request.triggerUserId,
        displayName: request.isolatedTurn.displayName,
        content: request.isolatedTurn.content,
        ...(request.triggerMessageId ? { messageId: request.triggerMessageId } : {}),
        createdAtMs: request.createdAtMs,
      });
    }

    return this.deps.contextManager.retrieveSharedContext({
      guildId: request.guildId,
      channelId: request.channelId,
      mode: contextMode,
      callerId: request.triggerUserId,
      ...(request.triggerMessageId ? { triggerMessageId: request.triggerMessageId } : {}),
    });
  }

  private handleContextRetrievalFailure(
    request: ConversationRequest,
    reason: Exclude<ContextRetrievalResult, { ok: true }>['reason'],
    safetyCategory?: NonNullable<Extract<ContextRetrievalResult, { ok: false }>['assessment']>['category'],
  ): ConversationOutcome {
    const mapped = mapContextFailureToOutcomeKind(reason);
    if (reason === 'safety_blocked') {
      this.safeIncrementMetric(request.guildId, 'safety_vetoes');
      this.safeRecordSafetyCooldown(request.guildId, request.channelId);
    }

    this.lifecycle.finish(request.requestId, mapped === 'rejected' ? 'REJECTED' : 'SUPPRESSED', {
      reason,
      nowMs: this.now(),
    });

    this.logTelemetry('info', {
      event: mapped === 'rejected' ? 'request.rejected' : 'request.suppressed',
      requestId: request.requestId,
      eventId: request.eventId,
      guildId: request.guildId,
      channelId: request.channelId,
      requestType: request.requestType,
      priority: request.priority,
      outcome: mapped,
      reason,
      ...(safetyCategory ? { safetyCategory } : {}),
    });

    return {
      outcome: mapped,
      response: null,
      requestId: request.requestId,
      coalesced: false,
      reason,
      ...(safetyCategory ? { safetyCategory } : {}),
    };
  }

  private async runGenerationPipeline(
    request: ConversationRequest,
    context: RetrievedConversationContext,
    roastLevel: 3 | 4 | 5,
  ): Promise<ConversationOutcome> {
    const linkedController = new AbortController();
    let abortOrigin: AbortOrigin = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;
    let unsubscribeHalt: (() => void) | undefined;

    const cleanupHooks = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (request.signal && onCallerAbort) {
        request.signal.removeEventListener('abort', onCallerAbort);
        onCallerAbort = undefined;
      }
      if (unsubscribeHalt) {
        unsubscribeHalt();
        unsubscribeHalt = undefined;
      }
    };

    // Register after context.release() so LIFO cleans up timers/listeners before manifest eviction.
    this.lifecycle.registerCleanup(request.requestId, cleanupHooks);

    if (request.signal) {
      onCallerAbort = () => {
        if (linkedController.signal.aborted) return;
        abortOrigin = 'caller_cancelled';
        linkedController.abort();
      };
      if (request.signal.aborted) {
        onCallerAbort();
      } else {
        request.signal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    unsubscribeHalt = this.deps.emergencyStop.onHalt(() => {
      if (linkedController.signal.aborted) return;
      abortOrigin = 'emergency_stop';
      linkedController.abort();
    });
    if (this.deps.emergencyStop.isActive() && !linkedController.signal.aborted) {
      abortOrigin = 'emergency_stop';
      linkedController.abort();
    }

    if (request.timeoutMs !== undefined && !linkedController.signal.aborted) {
      timeoutTimer = setTimeout(() => {
        if (linkedController.signal.aborted) return;
        abortOrigin = 'timeout';
        linkedController.abort();
      }, request.timeoutMs);
      timeoutTimer.unref?.();
    }

    // Immediate exit before starting Ollama call if cancelled or halted during hook attachment.
    if (linkedController.signal.aborted) {
      cleanupHooks();
      return this.finishLinkedAbort(request, abortOrigin);
    }

    this.lifecycle.transition(request.requestId, 'GENERATING', { nowMs: this.now() });
    this.logTelemetry('debug', {
      event: 'request.generation_started',
      requestId: request.requestId,
      eventId: request.eventId,
      guildId: request.guildId,
      channelId: request.channelId,
      requestType: request.requestType,
      priority: request.priority,
    });

    const commandMode =
      request.requestType === 'command' && request.standaloneCommand ? request.commandMode : undefined;

    const genResult = await this.deps.responseGenerator.generate({
      context,
      roastLevel,
      priority: request.priority,
      isManifestValid: (id) => this.deps.contextManager.isManifestValid(id),
      ...(commandMode ? { commandMode } : {}),
      ...(request.allowOfflineFallback !== undefined
        ? { allowOfflineFallback: request.allowOfflineFallback }
        : {}),
      ...(request.recentBotOutputs ? { recentBotOutputs: request.recentBotOutputs } : {}),
      ...(request.extraTaskDirective ? { extraTaskDirective: request.extraTaskDirective } : {}),
      signal: linkedController.signal,
    });

    // Clear timer/listeners synchronously once async generation finishes.
    cleanupHooks();

    // Post-generation race hardening (M5-D): never emit results if halted, cancelled, timed out, or stale.
    if (this.deps.emergencyStop.isActive() || abortOrigin === 'emergency_stop') {
      return this.finishSuppressed(request, 'emergency_stop');
    }

    if (abortOrigin === 'timeout' || abortOrigin === 'caller_cancelled' || request.signal?.aborted) {
      return this.finishLinkedAbort(request, abortOrigin ?? 'caller_cancelled');
    }

    if (!this.deps.contextManager.isManifestValid(context.manifest.id)) {
      return this.finishStale(request, 'stale_context');
    }

    return this.mapGenerationOutcome(request, genResult);
  }

  private mapGenerationOutcome(
    request: ConversationRequest,
    genResult: GenerateResponseResult,
  ): ConversationOutcome {
    if (genResult.ok) {
      this.lifecycle.transition(request.requestId, 'VALIDATING_RESPONSE', { nowMs: this.now() });

      // Decisions 4, 7 & 8: record authoritative primary stats once and return outcome: 'completed'.
      if (genResult.outcome === 'offline_fallback') {
        this.safeIncrementMetric(request.guildId, 'ollama_errors');
        this.safeIncrementMetric(request.guildId, 'offline_fallback');
      } else if (genResult.outcome === 'queue_saturated') {
        this.safeIncrementMetric(request.guildId, 'queue_saturated');
      }

      this.lifecycle.finish(request.requestId, 'COMPLETED', {
        reason: genResult.outcome,
        nowMs: this.now(),
      });

      this.logTelemetry('info', {
        event: 'request.generation_completed',
        requestId: request.requestId,
        eventId: request.eventId,
        guildId: request.guildId,
        channelId: request.channelId,
        requestType: request.requestType,
        priority: request.priority,
        outcome: 'completed',
        responseSource: genResult.outcome,
        language: genResult.language.replyTarget,
        ...(genResult.outcome === 'generated'
          ? { latencyMs: genResult.latencyMs, queueWaitMs: genResult.queueWaitMs }
          : {}),
      });

      return {
        outcome: 'completed',
        response: {
          text: genResult.text,
          source: genResult.outcome,
          language: genResult.language.replyTarget,
        },
        requestId: request.requestId,
        coalesced: false,
        ...(genResult.outcome === 'generated'
          ? { latencyMs: genResult.latencyMs, queueWaitMs: genResult.queueWaitMs }
          : {}),
      };
    }

    switch (genResult.outcome) {
      case 'suppressed_emergency_stop':
        return this.finishSuppressed(request, 'emergency_stop');

      case 'stale_context':
        return this.finishStale(request, 'stale_context');

      case 'aborted':
        return this.finishLinkedAbort(request, 'caller_cancelled', genResult.reason);

      case 'safety_blocked':
        this.safeIncrementMetric(request.guildId, 'safety_vetoes');
        this.safeRecordSafetyCooldown(request.guildId, request.channelId);
        this.lifecycle.finish(request.requestId, 'SUPPRESSED', {
          reason: 'safety_blocked',
          nowMs: this.now(),
        });
        this.logOutcomeEvent('request.suppressed', request, 'suppressed', 'safety_blocked');
        return {
          outcome: 'suppressed',
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason: 'safety_blocked',
          ...(genResult.safetyCategory ? { safetyCategory: genResult.safetyCategory } : {}),
        };

      case 'validation_rejected': {
        this.lifecycle.transition(request.requestId, 'VALIDATING_RESPONSE', { nowMs: this.now() });
        if (genResult.validationReason === 'safety_filter_blocked') {
          this.safeIncrementMetric(request.guildId, 'safety_vetoes');
          this.safeRecordSafetyCooldown(request.guildId, request.channelId);
        }
        const reason = genResult.validationReason ?? 'validation_rejected';
        this.lifecycle.finish(request.requestId, 'VALIDATION_FAILED', {
          reason,
          nowMs: this.now(),
        });
        this.logTelemetry('info', {
          event: 'request.rejected',
          requestId: request.requestId,
          eventId: request.eventId,
          guildId: request.guildId,
          channelId: request.channelId,
          requestType: request.requestType,
          priority: request.priority,
          outcome: 'validation_failed',
          reason,
          ...(genResult.validationReason ? { validationReason: genResult.validationReason } : {}),
          ...(genResult.safetyCategory ? { safetyCategory: genResult.safetyCategory } : {}),
        });
        return {
          outcome: 'validation_failed',
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason,
          ...(genResult.validationReason ? { validationReason: genResult.validationReason } : {}),
          ...(genResult.safetyCategory ? { safetyCategory: genResult.safetyCategory } : {}),
        };
      }

      case 'queue_saturated': {
        this.safeIncrementMetric(request.guildId, 'queue_saturated');
        const reason = genResult.reason ?? 'queue_saturated';
        this.lifecycle.finish(request.requestId, 'QUEUE_SATURATED', { reason, nowMs: this.now() });
        this.logOutcomeEvent('request.failed', request, 'queue_saturated', reason);
        return {
          outcome: 'queue_saturated',
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason,
        };
      }

      case 'ollama_unavailable': {
        this.safeIncrementMetric(request.guildId, 'ollama_errors');
        const reason = genResult.reason ?? 'ollama_unavailable';
        this.lifecycle.finish(request.requestId, 'OLLAMA_UNAVAILABLE', { reason, nowMs: this.now() });
        this.logOutcomeEvent('request.failed', request, 'ollama_unavailable', reason);
        return {
          outcome: 'ollama_unavailable',
          response: null,
          requestId: request.requestId,
          coalesced: false,
          reason,
        };
      }
    }
  }

  private finishSuppressed(request: ConversationRequest, reason: string): ConversationOutcome {
    this.lifecycle.finish(request.requestId, 'SUPPRESSED', { reason, nowMs: this.now() });
    this.logOutcomeEvent('request.suppressed', request, 'suppressed', reason);
    return {
      outcome: 'suppressed',
      response: null,
      requestId: request.requestId,
      coalesced: false,
      reason,
    };
  }

  private finishStale(request: ConversationRequest, reason: string): ConversationOutcome {
    this.lifecycle.finish(request.requestId, 'STALE', { reason, nowMs: this.now() });
    this.logOutcomeEvent('request.stale', request, 'stale', reason);
    return {
      outcome: 'stale',
      response: null,
      requestId: request.requestId,
      coalesced: false,
      reason,
    };
  }

  private finishLinkedAbort(
    request: ConversationRequest,
    abortOrigin: AbortOrigin,
    fallbackReason?: string,
  ): ConversationOutcome {
    if (abortOrigin === 'emergency_stop') {
      return this.finishSuppressed(request, 'emergency_stop');
    }
    const reason = abortOrigin === 'timeout' ? 'timeout' : fallbackReason ?? 'caller_cancelled';
    this.lifecycle.finish(request.requestId, 'CANCELLED', { reason, nowMs: this.now() });
    this.logOutcomeEvent('request.cancelled', request, 'cancelled', reason);
    return {
      outcome: 'cancelled',
      response: null,
      requestId: request.requestId,
      coalesced: false,
      reason,
    };
  }

  private safeIncrementMetric(guildId: string, metricKey: ActivityMetricKey): void {
    try {
      this.deps.activityStats.increment(guildId, metricKey, { nowMs: this.now() });
    } catch (error) {
      this.logTelemetry('warn', {
        event: 'request.failed',
        requestId: 'stat-write',
        guildId,
        reason: `activity_stat_${metricKey}_failed`,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private safeRecordSafetyCooldown(guildId: string, channelId: string): void {
    try {
      this.policy.recordSafetyVetoCooldown(guildId, channelId, this.now());
    } catch (error) {
      this.logTelemetry('warn', {
        event: 'request.failed',
        requestId: 'safety-cooldown',
        guildId,
        channelId,
        reason: 'safety_cooldown_write_failed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private logOutcomeEvent(
    event: LifecycleTelemetryEvent,
    request: ConversationRequest,
    outcome: string,
    reason: string,
  ): void {
    this.logTelemetry('info', {
      event,
      requestId: request.requestId,
      eventId: request.eventId,
      guildId: request.guildId,
      channelId: request.channelId,
      requestType: request.requestType,
      priority: request.priority,
      outcome,
      reason,
    });
  }

  private logTelemetry(level: 'debug' | 'info' | 'warn' | 'error', fields: PrivacySafeLogFields): void {
    try {
      const { event, ...meta } = fields;
      this.deps.logger[level](meta, event);
    } catch {
      // Never let telemetry logging failure fail conversation orchestration.
    }
  }
}
