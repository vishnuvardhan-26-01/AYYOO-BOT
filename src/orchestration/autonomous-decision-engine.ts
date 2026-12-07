import { CHANNEL_BUFFER_DEFAULTS } from '../conversation/types.js';
import type { BufferedMessage } from '../conversation/types.js';

/**
 * Owner-approved M7 autonomous participation parameters.
 * Do not modify without explicit owner approval.
 */
export const APPROVED_AUTONOMOUS_CONFIG = {
  evaluationDebounceMs: 6_000,
  autoCheckCooldownMs: 60_000,
  autoChannelCooldownMs: 600_000,
  safetyChannelCooldownMs: 300_000,
  minHumanMessagesSinceBot: 2,
  minRecentHumanMessages: 2,
  recentActivityWindowMs: 300_000,
  maxTrackedChannels: CHANNEL_BUFFER_DEFAULTS.maxTrackedChannels,
} as const;

export const AUTONOMOUS_EXTRA_TASK_DIRECTIVE =
  'Join naturally in 1-2 punchy sentences reacting to the active chat banter. Never explain why you joined, never force a greeting, and never sound like an assistant.';

export type AutonomousSkipReason =
  | 'no_eligible_context'
  | 'trigger_missing'
  | 'safety_blocked'
  | 'consecutive_bot_guard'
  | 'insufficient_human_messages_since_bot'
  | 'insufficient_recent_activity'
  | 'recent_direct_mention'
  | 'low_conversational_substance'
  | 'ongoing_rapid_1on1_exchange';

export interface AutonomousDecisionThresholds {
  readonly minHumanMessagesSinceBot?: number;
  readonly minRecentHumanMessages?: number;
  readonly recentActivityWindowMs?: number;
  readonly maxSelectionAgeMs?: number;
}

export interface AutonomousEvaluationInput {
  readonly messages: readonly BufferedMessage[];
  readonly triggerMessageId: string;
  readonly nowMs: number;
  readonly thresholds?: AutonomousDecisionThresholds;
}

export type AutonomousDecisionResult =
  | {
      readonly speak: true;
      readonly reason: 'conversational_opportunity';
      readonly triggerMessageId: string;
      readonly triggerUserId: string;
      readonly recentHumanCount: number;
      readonly humanMessagesSinceBot: number;
      readonly extraTaskDirective: string;
    }
  | {
      readonly speak: false;
      readonly reason: AutonomousSkipReason;
      readonly recentHumanCount: number;
      readonly humanMessagesSinceBot: number;
    };

const TRIVIAL_ACK_TOKENS = new Set([
  'ok',
  'okay',
  'k',
  'kk',
  'lol',
  'lmao',
  'rofl',
  'haha',
  'hahaha',
  'gg',
  'wp',
  'nice',
  'cool',
  'true',
  'real',
  'same',
  'yes',
  'yeah',
  'yep',
  'yup',
  'no',
  'nah',
  'nope',
  'bro',
  'mowa',
  'mava',
  'hmm',
  'hm',
  'oh',
  'rip',
  'f',
  'w',
  'l',
  '+1',
]);

const URL_ONLY_OR_TAG_STRIP = /https?:\/\/\S+|<[@#][!&]?\d+>/gi;
const RAPID_1ON1_GAP_MS = 3_500;
const MIN_SUBSTANTIVE_RECENT_MESSAGES = 2;

function hasConversationalSubstance(rawContent: string): boolean {
  const withoutLinksOrTags = rawContent
    .replace(URL_ONLY_OR_TAG_STRIP, ' ')
    .replace(/[^\p{L}\p{N}\s?!]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (withoutLinksOrTags.length === 0) {
    return false;
  }

  const tokens = withoutLinksOrTags.split(' ').filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return false;
  }

  if (tokens.length === 1) {
    const single = tokens[0] ?? '';
    return !TRIVIAL_ACK_TOKENS.has(single) && single.length >= 4;
  }

  // Two short ack words like "ok bro" or "lol nice" stay non-substantive unless longer.
  if (tokens.length === 2 && tokens.every((token) => TRIVIAL_ACK_TOKENS.has(token))) {
    return false;
  }

  return true;
}

function isCommandOrUtilityNoise(rawContent: string): boolean {
  const trimmed = rawContent.trim();
  return /^[!/][a-z0-9_-]{1,32}\b/i.test(trimmed);
}

/**
 * Detects tightly alternating back-and-forth 1:1 coordination/support turns without multi-party
 * banter or questions/banter hooks so the bot avoids interrupting focused two-person conversations.
 */
function isOngoingRapid1on1SupportExchange(recentHumanMessages: readonly BufferedMessage[]): boolean {
  if (recentHumanMessages.length < 4) {
    return false;
  }

  const tail = recentHumanMessages.slice(-4);
  const speakers = new Set(tail.map((msg) => msg.authorId));
  if (speakers.size !== 2) {
    return false;
  }

  let strictlyAlternating = true;
  let allRapid = true;
  for (let i = 1; i < tail.length; i += 1) {
    const prev = tail[i - 1]!;
    const curr = tail[i]!;
    if (prev.authorId === curr.authorId) {
      strictlyAlternating = false;
      break;
    }
    if (curr.createdAtMs - prev.createdAtMs > RAPID_1ON1_GAP_MS) {
      allRapid = false;
      break;
    }
  }

  if (!strictlyAlternating || !allRapid) {
    return false;
  }

  const hasBanterOrExclamation = tail.some((msg) => /[!?]/.test(msg.content));
  return !hasBanterOrExclamation;
}

function validatePositiveThreshold(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer; received ${String(value)}`);
  }
  return value;
}

/**
 * Pure deterministic Tier-1 participation gate engine for M7.
 * Evaluates volatile M3 channel buffer snapshots with zero model calls, zero random draws,
 * and strict anti-spam/silence guarantees.
 */
export class AutonomousParticipationDecisionEngine {
  public readonly minHumanMessagesSinceBot: number;
  public readonly minRecentHumanMessages: number;
  public readonly recentActivityWindowMs: number;
  public readonly maxSelectionAgeMs: number;

  public constructor(thresholds: AutonomousDecisionThresholds = {}) {
    this.minHumanMessagesSinceBot = validatePositiveThreshold(
      thresholds.minHumanMessagesSinceBot,
      APPROVED_AUTONOMOUS_CONFIG.minHumanMessagesSinceBot,
      'minHumanMessagesSinceBot',
    );
    this.minRecentHumanMessages = validatePositiveThreshold(
      thresholds.minRecentHumanMessages,
      APPROVED_AUTONOMOUS_CONFIG.minRecentHumanMessages,
      'minRecentHumanMessages',
    );
    this.recentActivityWindowMs = validatePositiveThreshold(
      thresholds.recentActivityWindowMs,
      APPROVED_AUTONOMOUS_CONFIG.recentActivityWindowMs,
      'recentActivityWindowMs',
    );
    this.maxSelectionAgeMs = validatePositiveThreshold(
      thresholds.maxSelectionAgeMs,
      CHANNEL_BUFFER_DEFAULTS.maxSelectionAgeMs,
      'maxSelectionAgeMs',
    );
  }

  public evaluate(input: AutonomousEvaluationInput): AutonomousDecisionResult {
    const { messages, triggerMessageId, nowMs } = input;
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError(`Invalid clock timestamp nowMs: ${String(nowMs)}`);
    }

    if (messages.length === 0) {
      return {
        speak: false,
        reason: 'no_eligible_context',
        recentHumanCount: 0,
        humanMessagesSinceBot: 0,
      };
    }

    // Enforce existing M3 context freshness window for selectable messages while preserving
    // full buffer visibility for consecutive-bot / 5-message history inspection.
    const selectableCutoffMs = nowMs - this.maxSelectionAgeMs;
    const activeSelection = messages.filter((msg) => msg.createdAtMs > selectableCutoffMs);

    if (activeSelection.length === 0) {
      return {
        speak: false,
        reason: 'no_eligible_context',
        recentHumanCount: 0,
        humanMessagesSinceBot: 0,
      };
    }

    if (messages.some((msg) => msg.safetyStatus === 'unsafe')) {
      return {
        speak: false,
        reason: 'safety_blocked',
        recentHumanCount: 0,
        humanMessagesSinceBot: 0,
      };
    }

    const triggerEntry = activeSelection.find((msg) => msg.messageId === triggerMessageId);
    if (!triggerEntry || triggerEntry.isBot) {
      return {
        speak: false,
        reason: 'trigger_missing',
        recentHumanCount: 0,
        humanMessagesSinceBot: 0,
      };
    }

    const latest = messages[messages.length - 1];
    if (!latest || latest.isBot) {
      return {
        speak: false,
        reason: 'consecutive_bot_guard',
        recentHumanCount: 0,
        humanMessagesSinceBot: 0,
      };
    }

    let lastBotIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.isBot) {
        lastBotIdx = i;
        break;
      }
    }

    const humanMessagesSinceBot = (lastBotIdx >= 0 ? messages.slice(lastBotIdx + 1) : messages).filter(
      (msg) => !msg.isBot,
    ).length;

    const recentCutoffMs = nowMs - Math.min(this.recentActivityWindowMs, this.maxSelectionAgeMs);
    const recentHumanMessages = activeSelection.filter(
      (msg) => !msg.isBot && msg.createdAtMs > recentCutoffMs,
    );
    const recentHumanCount = recentHumanMessages.length;

    // Require >= 5 human messages since bot last spoke whenever a prior bot message exists in buffer.
    if (lastBotIdx >= 0 && humanMessagesSinceBot < this.minHumanMessagesSinceBot) {
      return {
        speak: false,
        reason: 'insufficient_human_messages_since_bot',
        recentHumanCount,
        humanMessagesSinceBot,
      };
    }

    if (recentHumanCount < this.minRecentHumanMessages) {
      return {
        speak: false,
        reason: 'insufficient_recent_activity',
        recentHumanCount,
        humanMessagesSinceBot,
      };
    }

    // Avoid jumping into the middle of a just-handled direct mention exchange.
    const recentTail = recentHumanMessages.slice(-2);
    if (recentTail.some((msg) => msg.mentionsBot)) {
      return {
        speak: false,
        reason: 'recent_direct_mention',
        recentHumanCount,
        humanMessagesSinceBot,
      };
    }

    if (isCommandOrUtilityNoise(triggerEntry.content) || !hasConversationalSubstance(triggerEntry.content)) {
      return {
        speak: false,
        reason: 'low_conversational_substance',
        recentHumanCount,
        humanMessagesSinceBot,
      };
    }

    const substantiveCount = recentHumanMessages.filter(
      (msg) => !isCommandOrUtilityNoise(msg.content) && hasConversationalSubstance(msg.content),
    ).length;
    if (substantiveCount < MIN_SUBSTANTIVE_RECENT_MESSAGES) {
      return {
        speak: false,
        reason: 'low_conversational_substance',
        recentHumanCount,
        humanMessagesSinceBot,
      };
    }

    if (isOngoingRapid1on1SupportExchange(recentHumanMessages)) {
      return {
        speak: false,
        reason: 'ongoing_rapid_1on1_exchange',
        recentHumanCount,
        humanMessagesSinceBot,
      };
    }

    return {
      speak: true,
      reason: 'conversational_opportunity',
      triggerMessageId: triggerEntry.messageId,
      triggerUserId: triggerEntry.authorId,
      recentHumanCount,
      humanMessagesSinceBot,
      extraTaskDirective: AUTONOMOUS_EXTRA_TASK_DIRECTIVE,
    };
  }
}
