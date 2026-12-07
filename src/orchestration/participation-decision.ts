import type { RoastLevel } from '../config/defaults.js';
import { ENTERTAINMENT_COMMAND_MODES } from '../conversation/command-profiles.js';
import type { ManifestMode } from '../conversation/types.js';
import type { InMemoryUserCooldowns } from '../conversation/user-cooldowns.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { ChannelCooldownKind, CooldownStore } from '../memory/cooldowns.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import {
  CONVERSATION_PRIORITIES,
  CONVERSATION_REQUEST_TYPES,
  resolveCooldownConfig,
} from './types.js';
import type {
  ConversationCooldownConfig,
  ConversationRequest,
  ResolvedCooldownConfig,
} from './types.js';

const REQUEST_TYPE_SET = new Set<string>(CONVERSATION_REQUEST_TYPES);
const PRIORITY_SET = new Set<string>(CONVERSATION_PRIORITIES);
const COMMAND_MODE_SET = new Set<string>(ENTERTAINMENT_COMMAND_MODES);

export type RequestValidationResult =
  | { readonly valid: true; readonly request: ConversationRequest }
  | { readonly valid: false; readonly reason: 'malformed_request'; readonly detail: string };

export type ActivatedCooldownScope = 'mention_user' | 'mention_channel' | 'cmd_user' | 'cmd_channel';

export type CooldownRejectionScope = ChannelCooldownKind | 'mention_user' | 'cmd_user';

export type ParticipationRejectionReason =
  | 'malformed_request'
  | 'emergency_stop'
  | 'observation_disabled'
  | 'channel_not_allowlisted'
  | 'quiet_mode'
  | 'caller_opted_out'
  | 'author_opted_out'
  | 'isolated_turn_required'
  | 'cooldown_active';

export type ParticipationDecision =
  | {
      readonly admitted: true;
      readonly contextMode: Extract<
        ManifestMode,
        'shared_mention' | 'shared_autonomous' | 'shared_command' | 'isolated_opt_out' | 'isolated_command'
      >;
      readonly roastLevel: RoastLevel;
      readonly callerOptedOut: boolean;
      readonly activatedCooldowns: readonly ActivatedCooldownScope[];
    }
  | {
      readonly admitted: false;
      readonly outcome: 'rejected' | 'suppressed';
      readonly reason: ParticipationRejectionReason;
      readonly detail: string;
      readonly cooldownScope?: CooldownRejectionScope;
      readonly retryAfterMs?: number;
      readonly activatedCooldowns: readonly [];
    };

export interface ParticipationDecisionDeps {
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly memberPrivacy: MemberPrivacyStore;
  readonly cooldowns: CooldownStore;
  readonly userCooldowns: InMemoryUserCooldowns;
  readonly emergencyStop: EmergencyStopService;
  readonly cooldownConfig?: ConversationCooldownConfig;
  readonly now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidAbortSignalLike(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function validateSafeReplyRef(value: unknown): string | null {
  if (!isPlainRecord(value)) {
    return 'isolatedTurn.safeNonOptedOutReply must be an object when present';
  }
  if (!isNonEmptyString(value.messageId)) {
    return 'isolatedTurn.safeNonOptedOutReply.messageId must be a non-empty string';
  }
  if (!isNonEmptyString(value.authorId)) {
    return 'isolatedTurn.safeNonOptedOutReply.authorId must be a non-empty string';
  }
  if (!isNonEmptyString(value.authorLabel)) {
    return 'isolatedTurn.safeNonOptedOutReply.authorLabel must be a non-empty string';
  }
  if (typeof value.snippet !== 'string') {
    return 'isolatedTurn.safeNonOptedOutReply.snippet must be a string';
  }
  return null;
}

function validateIsolatedTurnPayload(value: unknown): string | null {
  if (!isPlainRecord(value)) {
    return 'isolatedTurn must be an object';
  }
  if (typeof value.displayName !== 'string') {
    return 'isolatedTurn.displayName must be a string';
  }
  if (!isNonEmptyString(value.content)) {
    return 'isolatedTurn.content must be a non-empty string';
  }
  if (value.safeNonOptedOutReply !== undefined && value.safeNonOptedOutReply !== null) {
    return validateSafeReplyRef(value.safeNonOptedOutReply);
  }
  return null;
}

/**
 * Validates normalized M5 request metadata, priority pairings, and `isolatedTurn` boundaries
 * prior to deduplication, cooldown activation, or M3 context access.
 */
export function validateConversationRequest(input: unknown): RequestValidationResult {
  if (!isPlainRecord(input)) {
    return { valid: false, reason: 'malformed_request', detail: 'request must be an object' };
  }

  for (const field of ['requestId', 'eventId', 'guildId', 'channelId', 'triggerUserId'] as const) {
    if (!isNonEmptyString(input[field])) {
      return { valid: false, reason: 'malformed_request', detail: `${field} must be a non-empty string` };
    }
  }

  if (input.triggerMessageId !== undefined && !isNonEmptyString(input.triggerMessageId)) {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'triggerMessageId must be a non-empty string when provided',
    };
  }

  if (typeof input.requestType !== 'string' || !REQUEST_TYPE_SET.has(input.requestType)) {
    return { valid: false, reason: 'malformed_request', detail: 'unsupported requestType' };
  }

  if (typeof input.priority !== 'string' || !PRIORITY_SET.has(input.priority)) {
    return { valid: false, reason: 'malformed_request', detail: 'unsupported priority' };
  }

  if (input.requestType === 'autonomous' && input.priority !== 'autonomous') {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'autonomous requests must use autonomous priority',
    };
  }

  if ((input.requestType === 'mention' || input.requestType === 'command') && input.priority !== 'interactive') {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: `${input.requestType} requests must use interactive priority`,
    };
  }

  if (typeof input.createdAtMs !== 'number' || !Number.isFinite(input.createdAtMs) || input.createdAtMs < 0) {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'createdAtMs must be a non-negative finite millisecond timestamp',
    };
  }

  if (
    input.timeoutMs !== undefined &&
    (typeof input.timeoutMs !== 'number' || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)
  ) {
    return { valid: false, reason: 'malformed_request', detail: 'timeoutMs must be a positive finite number' };
  }

  if (input.signal !== undefined && !isValidAbortSignalLike(input.signal)) {
    return { valid: false, reason: 'malformed_request', detail: 'signal must be an AbortSignal' };
  }

  if (input.allowOfflineFallback !== undefined && typeof input.allowOfflineFallback !== 'boolean') {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'allowOfflineFallback must be a boolean',
    };
  }

  if (input.recentBotOutputs !== undefined) {
    if (!Array.isArray(input.recentBotOutputs) || !input.recentBotOutputs.every((s) => typeof s === 'string')) {
      return {
        valid: false,
        reason: 'malformed_request',
        detail: 'recentBotOutputs must be an array of strings',
      };
    }
  }

  if (input.extraTaskDirective !== undefined && typeof input.extraTaskDirective !== 'string') {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'extraTaskDirective must be a string',
    };
  }

  if (input.standaloneCommand !== undefined && typeof input.standaloneCommand !== 'boolean') {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'standaloneCommand must be a boolean',
    };
  }

  const isStandaloneCommand = input.requestType === 'command' && input.standaloneCommand === true;
  if (input.standaloneCommand === true && input.requestType !== 'command') {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'standaloneCommand is permitted exclusively on command requests',
    };
  }

  if (isStandaloneCommand) {
    if (typeof input.commandMode !== 'string' || !COMMAND_MODE_SET.has(input.commandMode)) {
      return {
        valid: false,
        reason: 'malformed_request',
        detail: 'standaloneCommand requests require a valid commandMode',
      };
    }
    if (input.isolatedTurn === undefined) {
      return {
        valid: false,
        reason: 'malformed_request',
        detail: 'standaloneCommand requests require isolatedTurn',
      };
    }
    const turnErr = validateIsolatedTurnPayload(input.isolatedTurn);
    if (turnErr) {
      return { valid: false, reason: 'malformed_request', detail: turnErr };
    }
    return { valid: true, request: input as unknown as ConversationRequest };
  }

  if (input.commandMode !== undefined) {
    return {
      valid: false,
      reason: 'malformed_request',
      detail: 'commandMode is permitted exclusively on standaloneCommand requests',
    };
  }

  if (input.isolatedTurn !== undefined) {
    if (input.requestType !== 'mention') {
      return {
        valid: false,
        reason: 'malformed_request',
        detail: `isolatedTurn is permitted exclusively for direct mention requests, not ${input.requestType}`,
      };
    }

    const turnErr = validateIsolatedTurnPayload(input.isolatedTurn);
    if (turnErr) {
      return { valid: false, reason: 'malformed_request', detail: turnErr };
    }
  }

  return { valid: true, request: input as unknown as ConversationRequest };
}

/**
 * Coordinates M5 admission policy evaluation and immediate admission-based cooldown activation.
 * Never touches AutonomousRateLimiter (reserved exclusively for M7).
 */
export class ParticipationDecisionService {
  public readonly cooldownConfig: ResolvedCooldownConfig;
  private readonly now: () => number;

  public constructor(private readonly deps: ParticipationDecisionDeps) {
    this.cooldownConfig = resolveCooldownConfig(deps.cooldownConfig);
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Evaluates Emergency Stop, guild settings, strict allowlist, Quiet Mode, privacy routing,
   * and active cooldowns. If all checks pass, immediately activates applicable admission cooldowns
   * which remain consumed regardless of downstream outcomes.
   */
  public evaluateAndAdmit(request: ConversationRequest, nowMs = this.now()): ParticipationDecision {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid clock timestamp nowMs: ${String(nowMs)}`);
    }
    const now = Math.trunc(nowMs);

    const validation = validateConversationRequest(request);
    if (!validation.valid) {
      return {
        admitted: false,
        outcome: 'rejected',
        reason: 'malformed_request',
        detail: validation.detail,
        activatedCooldowns: [],
      };
    }

    if (this.deps.emergencyStop.isActive()) {
      return {
        admitted: false,
        outcome: 'suppressed',
        reason: 'emergency_stop',
        detail: 'global emergency stop is active',
        activatedCooldowns: [],
      };
    }

    const settings = this.deps.guildSettings.peek(request.guildId);
    const isStandaloneCommand = request.requestType === 'command' && request.standaloneCommand === true;

    if (!isStandaloneCommand && !settings.observationEnabled) {
      return {
        admitted: false,
        outcome: 'suppressed',
        reason: 'observation_disabled',
        detail: 'guild observation is disabled',
        activatedCooldowns: [],
      };
    }

    if (!this.deps.channelAllowlist.isAllowed(request.guildId, request.channelId)) {
      return {
        admitted: false,
        outcome: 'rejected',
        reason: 'channel_not_allowlisted',
        detail: 'channel is not in strict guild allowlist',
        activatedCooldowns: [],
      };
    }

    if (request.priority === 'autonomous' && settings.quietMode) {
      return {
        admitted: false,
        outcome: 'suppressed',
        reason: 'quiet_mode',
        detail: 'quiet mode suppresses autonomous participation',
        activatedCooldowns: [],
      };
    }

    const callerOptedOut = this.deps.memberPrivacy.isOptedOut(request.guildId, request.triggerUserId);
    let contextMode: Extract<
      ManifestMode,
      'shared_mention' | 'shared_autonomous' | 'shared_command' | 'isolated_opt_out' | 'isolated_command'
    >;

    if (isStandaloneCommand) {
      contextMode = 'isolated_command';
    } else if (callerOptedOut) {
      if (request.requestType === 'command') {
        return {
          admitted: false,
          outcome: 'rejected',
          reason: 'caller_opted_out',
          detail: 'opted-out callers cannot run isolated command context in M5',
          activatedCooldowns: [],
        };
      }

      if (request.requestType === 'autonomous') {
        return {
          admitted: false,
          outcome: 'suppressed',
          reason: 'author_opted_out',
          detail: 'opted-out member cannot trigger autonomous participation',
          activatedCooldowns: [],
        };
      }

      if (!request.isolatedTurn) {
        return {
          admitted: false,
          outcome: 'rejected',
          reason: 'isolated_turn_required',
          detail: 'opted-out direct mentions must provide isolatedTurn without accessing shared history',
          activatedCooldowns: [],
        };
      }

      contextMode = 'isolated_opt_out';
    } else {
      if (request.requestType === 'mention' && request.isolatedTurn !== undefined) {
        return {
          admitted: false,
          outcome: 'rejected',
          reason: 'malformed_request',
          detail: 'opted-in direct mentions must not supply isolatedTurn',
          activatedCooldowns: [],
        };
      }

      contextMode =
        request.requestType === 'mention'
          ? 'shared_mention'
          : request.requestType === 'autonomous'
            ? 'shared_autonomous'
            : 'shared_command';
    }

    // Check active channel & RAM user cooldowns BEFORE activating any new cooldown.
    const safetyBlocked = this.checkChannelCooldown(request.guildId, 'safety_channel', request.channelId, now);
    if (safetyBlocked) return safetyBlocked;

    if (request.requestType === 'mention') {
      const mentionChannelBlocked = this.checkChannelCooldown(
        request.guildId,
        'mention_channel',
        request.channelId,
        now,
      );
      if (mentionChannelBlocked) return mentionChannelBlocked;

      const mentionUserBlocked = this.checkUserCooldown(
        request.guildId,
        'mention_user',
        request.triggerUserId,
        now,
      );
      if (mentionUserBlocked) return mentionUserBlocked;
    } else if (request.requestType === 'command' && !isStandaloneCommand) {
      const cmdChannelBlocked = this.checkChannelCooldown(
        request.guildId,
        'cmd_channel',
        request.channelId,
        now,
      );
      if (cmdChannelBlocked) return cmdChannelBlocked;

      const cmdUserBlocked = this.checkUserCooldown(
        request.guildId,
        'cmd_user',
        request.triggerUserId,
        now,
      );
      if (cmdUserBlocked) return cmdUserBlocked;
    } else if (request.requestType === 'autonomous') {
      const autoChannelBlocked = this.checkChannelCooldown(
        request.guildId,
        'auto_channel',
        request.channelId,
        now,
      );
      if (autoChannelBlocked) return autoChannelBlocked;

      const autoCheckBlocked = this.checkChannelCooldown(
        request.guildId,
        'auto_check',
        request.channelId,
        now,
      );
      if (autoCheckBlocked) return autoCheckBlocked;
    }

    // Immediate admission-based cooldown activation (Decision 9 & Proposal v4 Clarification 2).
    const activatedCooldowns: ActivatedCooldownScope[] = [];
    if (request.requestType === 'mention') {
      this.deps.userCooldowns.set(
        request.guildId,
        'mention_user',
        request.triggerUserId,
        this.cooldownConfig.mentionUserMs,
        now,
      );
      activatedCooldowns.push('mention_user');

      const chMs = this.cooldownConfig.channelCooldownsMs.mentionChannelMs;
      if (chMs !== null) {
        this.deps.cooldowns.set(request.guildId, 'mention_channel', request.channelId, chMs, {
          nowMs: now,
        });
        activatedCooldowns.push('mention_channel');
      }
    } else if (request.requestType === 'command' && !isStandaloneCommand) {
      this.deps.userCooldowns.set(
        request.guildId,
        'cmd_user',
        request.triggerUserId,
        this.cooldownConfig.cmdUserMs,
        now,
      );
      activatedCooldowns.push('cmd_user');

      const chMs = this.cooldownConfig.channelCooldownsMs.cmdChannelMs;
      if (chMs !== null) {
        this.deps.cooldowns.set(request.guildId, 'cmd_channel', request.channelId, chMs, {
          nowMs: now,
        });
        activatedCooldowns.push('cmd_channel');
      }
    }

    return {
      admitted: true,
      contextMode,
      roastLevel: settings.roastLevel,
      callerOptedOut,
      activatedCooldowns,
    };
  }

  /**
   * Activates `safety_channel` hush cooldown on an M5 safety veto ONLY when explicitly configured.
   * Preserves any longer pre-existing safety hush expiration.
   */
  public recordSafetyVetoCooldown(guildId: string, channelId: string, nowMs = this.now()): boolean {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid clock timestamp nowMs: ${String(nowMs)}`);
    }
    const safetyMs = this.cooldownConfig.channelCooldownsMs.safetyChannelMs;
    if (safetyMs === null) {
      return false;
    }
    this.deps.cooldowns.set(guildId, 'safety_channel', channelId, safetyMs, {
      nowMs: Math.trunc(nowMs),
      preserveLonger: true,
    });
    return true;
  }

  private checkChannelCooldown(
    guildId: string,
    kind: ChannelCooldownKind,
    channelId: string,
    nowMs: number,
  ): Extract<ParticipationDecision, { admitted: false }> | null {
    const remaining = this.deps.cooldowns.remainingMs(guildId, kind, channelId, nowMs);
    if (remaining <= 0) return null;
    return {
      admitted: false,
      outcome: 'suppressed',
      reason: 'cooldown_active',
      detail: `channel cooldown ${kind} is active`,
      cooldownScope: kind,
      retryAfterMs: remaining,
      activatedCooldowns: [],
    };
  }

  private checkUserCooldown(
    guildId: string,
    kind: 'mention_user' | 'cmd_user',
    userId: string,
    nowMs: number,
  ): Extract<ParticipationDecision, { admitted: false }> | null {
    const remaining = this.deps.userCooldowns.remainingMs(guildId, kind, userId, nowMs);
    if (remaining <= 0) return null;
    return {
      admitted: false,
      outcome: 'suppressed',
      reason: 'cooldown_active',
      detail: `user cooldown ${kind} is active`,
      cooldownScope: kind,
      retryAfterMs: remaining,
      activatedCooldowns: [],
    };
  }
}
