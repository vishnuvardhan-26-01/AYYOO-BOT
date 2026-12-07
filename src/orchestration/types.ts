import type { EntertainmentCommandMode } from '../conversation/command-profiles.js';
import type { ContextManager } from '../conversation/context-manager.js';
import type { ConversationResponseGenerator } from '../conversation/response-generator.js';
import type { ResponseRejectionReason } from '../conversation/response-validator.js';
import { USER_COOLDOWN_DEFAULTS } from '../conversation/types.js';
import type { InternalReplyRef } from '../conversation/types.js';
import type { ActivityStatsStore } from '../memory/activity-stats.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { CooldownStore } from '../memory/cooldowns.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import type { SafetyCategory } from '../safety/topic-filter.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { Logger } from '../utils/logger.js';

export const CONVERSATION_REQUEST_TYPES = ['mention', 'autonomous', 'command'] as const;
export type ConversationRequestType = (typeof CONVERSATION_REQUEST_TYPES)[number];

export const CONVERSATION_PRIORITIES = ['interactive', 'autonomous'] as const;
export type ConversationPriority = (typeof CONVERSATION_PRIORITIES)[number];

export const CONVERSATION_RESPONSE_SOURCES = [
  'generated',
  'offline_fallback',
  'queue_saturated',
] as const;
export type ConversationResponseSource = (typeof CONVERSATION_RESPONSE_SOURCES)[number];

export const CONVERSATION_TERMINAL_OUTCOMES = [
  'completed',
  'rejected',
  'suppressed',
  'cancelled',
  'stale',
  'queue_saturated',
  'ollama_unavailable',
  'validation_failed',
  'failed',
] as const;
export type ConversationOutcomeKind = (typeof CONVERSATION_TERMINAL_OUTCOMES)[number];

/**
 * RAM-only user cooldown defaults inherited unchanged from M3.
 * Persistent channel cooldown durations are intentionally NOT defaulted here and must be injected explicitly.
 */
export const ORCHESTRATION_COOLDOWN_DEFAULTS = {
  mentionUserMs: USER_COOLDOWN_DEFAULTS.mentionUserMs,
  cmdUserMs: USER_COOLDOWN_DEFAULTS.cmdUserMs,
} as const;

/**
 * Untrusted single-turn payload aligned with M3 IsolatedMentionInput and ContextManager.createIsolatedRequestContext.
 * Permitted exclusively for opted-out direct mentions (`requestType: 'mention'`).
 */
export interface IsolatedTurnInput {
  readonly displayName: string;
  readonly content: string;
  readonly safeNonOptedOutReply?: InternalReplyRef | null;
}

export interface ConversationRequestBase {
  readonly requestId: string;
  readonly eventId: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly triggerUserId: string;
  readonly triggerMessageId?: string;
  readonly createdAtMs: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly allowOfflineFallback?: boolean;
  readonly recentBotOutputs?: readonly string[];
  readonly extraTaskDirective?: string;
}

export interface MentionConversationRequest extends ConversationRequestBase {
  readonly requestType: 'mention';
  readonly priority: 'interactive';
  readonly isolatedTurn?: IsolatedTurnInput;
}

export interface AutonomousConversationRequest extends ConversationRequestBase {
  readonly requestType: 'autonomous';
  readonly priority: 'autonomous';
  readonly isolatedTurn?: never;
}

export interface SharedCommandConversationRequest extends ConversationRequestBase {
  readonly requestType: 'command';
  readonly priority: 'interactive';
  readonly standaloneCommand?: false;
  readonly commandMode?: never;
  readonly isolatedTurn?: never;
}

export interface StandaloneCommandConversationRequest extends ConversationRequestBase {
  readonly requestType: 'command';
  readonly priority: 'interactive';
  readonly standaloneCommand: true;
  readonly commandMode: EntertainmentCommandMode;
  readonly isolatedTurn: IsolatedTurnInput;
}

export type CommandConversationRequest =
  | SharedCommandConversationRequest
  | StandaloneCommandConversationRequest;

/**
 * Normalized gateway/adapter-independent request submitted to the future M5 orchestrator.
 * Never carries discord.js runtime objects or caller-injected system prompts.
 */
export type ConversationRequest =
  | MentionConversationRequest
  | AutonomousConversationRequest
  | CommandConversationRequest;

export interface ConversationResponsePayload {
  readonly text: string;
  readonly source: ConversationResponseSource;
  readonly language: string;
}

export type ConversationOutcome =
  | {
      readonly outcome: 'completed';
      readonly response: ConversationResponsePayload;
      readonly requestId: string;
      readonly coalesced: boolean;
      readonly latencyMs?: number;
      readonly queueWaitMs?: number;
      readonly reason?: string;
    }
  | {
      readonly outcome: Exclude<ConversationOutcomeKind, 'completed'>;
      readonly response: null;
      readonly requestId: string;
      readonly coalesced: boolean;
      readonly reason: string;
      readonly safetyCategory?: SafetyCategory;
      readonly validationReason?: ResponseRejectionReason;
    };

export interface ConversationChannelCooldownConfig {
  readonly mentionChannelMs?: number;
  readonly cmdChannelMs?: number;
  readonly safetyChannelMs?: number;
  readonly autoChannelMs?: number;
  readonly autoCheckMs?: number;
}

export interface ConversationCooldownConfig {
  readonly mentionUserMs?: number;
  readonly cmdUserMs?: number;
  readonly channelCooldownsMs?: ConversationChannelCooldownConfig;
}

export interface ResolvedChannelCooldownConfig {
  readonly mentionChannelMs: number | null;
  readonly cmdChannelMs: number | null;
  readonly safetyChannelMs: number | null;
  readonly autoChannelMs: number | null;
  readonly autoCheckMs: number | null;
}

export interface ResolvedCooldownConfig {
  readonly mentionUserMs: number;
  readonly cmdUserMs: number;
  readonly channelCooldownsMs: ResolvedChannelCooldownConfig;
}

export interface ConversationDeduplicationConfig {
  readonly maxCompletedEntries?: number;
  readonly completedTtlMs?: number;
}

/**
 * M5 dependency bag connecting M1–M4 services. M4 ConversationResponseGenerator is the sole
 * M5-facing generation dependency (M1 AutonomousRateLimiter and M2 OllamaClient health probes
 * remain outside M5 coordination).
 */
export interface ConversationDependencies {
  readonly contextManager: ContextManager;
  readonly responseGenerator: ConversationResponseGenerator;
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly memberPrivacy: MemberPrivacyStore;
  readonly cooldowns: CooldownStore;
  readonly activityStats: ActivityStatsStore;
  readonly emergencyStop: EmergencyStopService;
  readonly logger: Logger;
  readonly cooldownConfig?: ConversationCooldownConfig;
  readonly dedupConfig?: ConversationDeduplicationConfig;
  readonly now?: () => number;
}

export function isDeliverableOutcome(
  outcome: ConversationOutcome,
): outcome is Extract<ConversationOutcome, { outcome: 'completed' }> {
  return outcome.outcome === 'completed' && outcome.response !== null;
}

function validateUserCooldownDuration(value: number | undefined, fallback: number, label: string): number {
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

function validateOptionalChannelCooldownDuration(value: number | undefined, label: string): number | null {
  if (value === undefined || value === 0) return null;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite millisecond duration; received ${String(value)}`);
  }
  const truncated = Math.trunc(value);
  if (truncated <= 0) {
    throw new RangeError(`${label} must be 0 or truncate to >= 1 millisecond; received ${String(value)}`);
  }
  return truncated;
}

/**
 * Validates cooldown configuration while preserving M3 user-cooldown defaults and ensuring
 * persistent channel cooldown durations are never silently invented.
 */
export function resolveCooldownConfig(config: ConversationCooldownConfig = {}): ResolvedCooldownConfig {
  const ch = config.channelCooldownsMs ?? {};
  return {
    mentionUserMs: validateUserCooldownDuration(
      config.mentionUserMs,
      ORCHESTRATION_COOLDOWN_DEFAULTS.mentionUserMs,
      'mentionUserMs',
    ),
    cmdUserMs: validateUserCooldownDuration(
      config.cmdUserMs,
      ORCHESTRATION_COOLDOWN_DEFAULTS.cmdUserMs,
      'cmdUserMs',
    ),
    channelCooldownsMs: {
      mentionChannelMs: validateOptionalChannelCooldownDuration(ch.mentionChannelMs, 'mentionChannelMs'),
      cmdChannelMs: validateOptionalChannelCooldownDuration(ch.cmdChannelMs, 'cmdChannelMs'),
      safetyChannelMs: validateOptionalChannelCooldownDuration(ch.safetyChannelMs, 'safetyChannelMs'),
      autoChannelMs: validateOptionalChannelCooldownDuration(ch.autoChannelMs, 'autoChannelMs'),
      autoCheckMs: validateOptionalChannelCooldownDuration(ch.autoCheckMs, 'autoCheckMs'),
    },
  };
}
