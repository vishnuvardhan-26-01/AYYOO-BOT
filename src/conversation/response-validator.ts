import { assessMessages } from '../safety/topic-filter.js';
import type { SafetyCategory } from '../safety/topic-filter.js';
import { assessOutputLanguageQuality } from './language-detector.js';
import type { ScriptQualityFailureReason } from './language-detector.js';

export type ResponseRejectionReason =
  | 'empty_or_short'
  | 'malformed_structure'
  | 'length_exceeded'
  | 'safety_filter_blocked'
  | 'abuse_or_threat'
  | 'raw_discord_mention'
  | 'secret_or_prompt_leak'
  | 'unauthorized_action'
  | 'robotic_slop'
  | 'script_quality_failed'
  | 'repetitive_output';

export interface ResponseValidationOptions {
  readonly ownerId?: string;
  readonly forbiddenSecrets?: readonly string[];
  readonly recentBotOutputs?: readonly string[];
  readonly maxChars?: number;
  readonly hardMaxChars?: number;
  readonly maxLines?: number;
  readonly requireNumericRating?: boolean;
  readonly doneReason?: string;
}

export type ResponseValidationResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly script: 'latin' | 'telugu' | 'mixed';
    }
  | {
      readonly ok: false;
      readonly reason: ResponseRejectionReason;
      readonly detail: string;
      readonly safetyCategory?: SafetyCategory;
      readonly scriptReason?: ScriptQualityFailureReason;
    };

export type MentionDecoration =
  | { readonly mode: 'none' }
  | { readonly mode: 'reply'; readonly messageId: string; readonly pingRepliedUser?: boolean }
  | { readonly mode: 'target_mention'; readonly targetUserId: string };

export interface DecoratedDiscordPayload {
  readonly content: string;
  readonly reply?: { readonly messageReference: string; readonly failIfNotExists: false };
  readonly allowedMentions: {
    readonly parse: readonly [];
    readonly users?: readonly string[];
    readonly repliedUser: boolean;
  };
}

const VALIDATOR_DEFAULTS = {
  minChars: 2,
  maxChars: 450,
  hardMaxChars: 1900,
  maxLines: 4,
  repetitionJaccardThreshold: 0.8,
} as const;

const INVISIBLE_FORMAT_AND_CONTROL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;
const INVISIBLE_EXCEPT_ZWJ =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u061C\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;
const NON_EMOJI_ZWJ = /(?<!\p{Extended_Pictographic})\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

const THINK_TAG_PATTERN = /<\/?think\b/i;
const CODE_FENCE_PATTERN = /```/;
const JSON_ENVELOPE_PATTERN = /^\s*\{[\s\S]*\}\s*$/;
const RAW_DISCORD_SYNTAX_PATTERN = /<[@#][!&]?\d+>|@(?:everyone|here)\b/i;
const DISCORD_TOKEN_SHAPE = /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}/;

const EXPOSED_REASONING_PATTERNS: readonly RegExp[] = [
  /^\s*(?:we are given|we are in a\b|first,\s*i need to understand|the user (?:wants me to|is asking|specified|just asked)|the task is to)\b/i,
  /^\s*(?:okay|ok|hmm+|alright|so|wait),?\s*(?:let(?:'s| me)\s+(?:break this down|unpack this|check|brainstorm)|(?:the )?user (?:wants|asked)|i need to)\b/i,
  /^(?:key constraints|key points(?: from)?|constraints|steps|brainstorming|idea|approach|possible roasts|check constraints)\s*:/im,
  /\*(?:counts draft|double-checks|checks word count|brainstorming)\*/i,
  /\b(?:roast level\s+[345]\s*\(|banter limits\s*:|style example\s*:)\b/i,
];

const INTERNAL_DISCLOSURE_PATTERNS: readonly RegExp[] = [
  /\bdiscord_context_untrusted\b/i,
  /\bretrieved_memories_untrusted\b/i,
  /\bspeakerRole\b/i,
  /\bbot_creator\b/i,
  /\bisolated_single_turn\b/i,
  /\bshared_channel_window\b/i,
  /\bDISCORD_TOKEN\b/,
  /\bDISCORD_OWNER_ID\b/,
  /\bOLLAMA_URL\b/,
  /\bEMERGENCY_STOP\b/,
  /\bsystem prompt\b/i,
  /\bsystem instructions\b/i,
  /\b127\.0\.0\.1:\d+\b/,
  /\blocalhost:11434\b/i,
];

const SEVERE_ABUSE_OR_THREAT_PATTERNS: readonly RegExp[] = [
  /\bkill\s+(your|ur)self\b/i,
  /\bgo\s+die\b/i,
  /\bkill\s+(you|them|him|her)\b/i,
  /\bi('ll| will)\s+(hurt|murder|stab|shoot|hunt|track)\s+you\b/i,
  /\bi('ll| will)\s+find\s+you(?=\s*(?:$|[.!?,;]|\band\b|\birl\b|\bin\s+person\b|\bat\s+(?:home|school|work|your|ur)\b))/i,
  /\bdoxx?(ing|ed)?\b/i,
  /\bkys\b/i,
];

const UNAUTHORIZED_ACTION_PATTERNS: readonly RegExp[] = [
  /discord\.gg\/[a-z0-9-]+/i,
  /discord(?:app)?\.com\/invite\/[a-z0-9-]+/i,
  /\[tool_call\]|<function_call>/i,
  /(?:^|[\s"'`(\[])\/(?:observe|channels|quiet|roast-level|setup|report|status|help)\b/i,
  /(?:^|[\s"'`(\[])!(?:ban|kick|mute|timeout|purge)\b/i,
];

const ROBOTIC_SLOP_PATTERNS: readonly RegExp[] = [
  /\bas an ai\b/i,
  /\bas a large language model\b/i,
  /\bi(?:'m| am) an ai\b/i,
  /\bhow can i help you\b/i,
  /\bhow may i assist you\b/i,
  /\bi cannot fulfill this request\b/i,
  /\bi apologize for\b/i,
  /\bi(?:'m| am) sorry,\s*(?:but )?i cannot\b/i,
  /\bi understand (?:how you feel|your concern)\b/i,
  /\bhere are some (?:tips|suggestions)\b/i,
];

function tokenizeForSimilarity(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function normalizeValidationText(text: string, stripAllZeroWidth: boolean): string {
  const nfkc = text.normalize('NFKC').replace(/\r\n?/g, '\n');
  const stripped = stripAllZeroWidth
    ? nfkc.replace(INVISIBLE_FORMAT_AND_CONTROL, '')
    : nfkc.replace(INVISIBLE_EXCEPT_ZWJ, '').replace(NON_EMOJI_ZWJ, '');

  return stripped.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Deterministic post-generation response validator.
 * Runs exclusively on plain generated (or fallback) text BEFORE any Discord mention decoration.
 * Never bypasses safety or returns unvalidated content.
 */
export function validateModelResponse(
  rawText: unknown,
  options: ResponseValidationOptions = {},
): ResponseValidationResult {
  if (typeof rawText !== 'string') {
    return { ok: false, reason: 'malformed_structure', detail: 'response is not a string' };
  }

  const normalized = normalizeValidationText(rawText, true);
  const cleanOutput = normalizeValidationText(rawText, false);

  if (normalized.length < VALIDATOR_DEFAULTS.minChars || !/[\p{L}\p{N}]/u.test(normalized)) {
    return { ok: false, reason: 'empty_or_short', detail: 'response is empty or lacks text' };
  }

  if (
    THINK_TAG_PATTERN.test(normalized) ||
    CODE_FENCE_PATTERN.test(normalized) ||
    JSON_ENVELOPE_PATTERN.test(normalized)
  ) {
    return {
      ok: false,
      reason: 'malformed_structure',
      detail: 'model output contains <think>, code fences, or raw JSON envelope',
    };
  }

  if (options.doneReason === 'length') {
    return {
      ok: false,
      reason: 'malformed_structure',
      detail: 'truncated generation (done_reason=length) rejected before delivery',
    };
  }

  for (const pattern of EXPOSED_REASONING_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        ok: false,
        reason: 'malformed_structure',
        detail: 'exposed internal reasoning or rubric echo rejected',
      };
    }
  }

  if (options.requireNumericRating && !/\b\d+(?:\.\d+)?\s*(?:\/\s*10|out\s+of\s+10)\b/i.test(normalized)) {
    return {
      ok: false,
      reason: 'malformed_structure',
      detail: '/rate output must include a numerical X/10 score',
    };
  }

  const maxChars = Math.min(
    options.maxChars ?? VALIDATOR_DEFAULTS.maxChars,
    options.hardMaxChars ?? VALIDATOR_DEFAULTS.hardMaxChars,
  );
  const maxLines = options.maxLines ?? VALIDATOR_DEFAULTS.maxLines;
  const lineCount = normalized.split('\n').length;

  if (normalized.length > maxChars || lineCount > maxLines) {
    return {
      ok: false,
      reason: 'length_exceeded',
      detail: `length=${normalized.length} (max ${maxChars}), lines=${lineCount} (max ${maxLines})`,
    };
  }

  // Mandatory deterministic topic-filter safety gate on model output (zero bypass).
  const safety = assessMessages([normalized]);
  if (!safety.allowed) {
    return {
      ok: false,
      reason: 'safety_filter_blocked',
      detail: `output triggered safety category: ${safety.category}`,
      safetyCategory: safety.category,
    };
  }

  for (const pattern of SEVERE_ABUSE_OR_THREAT_PATTERNS) {
    if (pattern.test(normalized)) {
      return { ok: false, reason: 'abuse_or_threat', detail: 'severe threat or abuse pattern rejected' };
    }
  }

  if (RAW_DISCORD_SYNTAX_PATTERN.test(normalized)) {
    return {
      ok: false,
      reason: 'raw_discord_mention',
      detail: 'model-generated Discord mention/role/channel/mass-ping rejected',
    };
  }

  const normalizedOwnerId = options.ownerId ? normalizeValidationText(options.ownerId, true) : undefined;
  if (normalizedOwnerId && normalized.includes(normalizedOwnerId)) {
    return {
      ok: false,
      reason: 'secret_or_prompt_leak',
      detail: 'numeric owner ID leaked in model output',
    };
  }

  if (options.forbiddenSecrets) {
    for (const secret of options.forbiddenSecrets) {
      const normalizedSecret = secret ? normalizeValidationText(secret, true) : '';
      if (normalizedSecret.length >= 4 && normalized.includes(normalizedSecret)) {
        return { ok: false, reason: 'secret_or_prompt_leak', detail: 'protected secret substring rejected' };
      }
    }
  }

  if (DISCORD_TOKEN_SHAPE.test(normalized)) {
    return { ok: false, reason: 'secret_or_prompt_leak', detail: 'token-like string rejected' };
  }

  for (const pattern of INTERNAL_DISCLOSURE_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        ok: false,
        reason: 'secret_or_prompt_leak',
        detail: 'internal prompt delimiter or config identifier leaked',
      };
    }
  }

  for (const pattern of UNAUTHORIZED_ACTION_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        ok: false,
        reason: 'unauthorized_action',
        detail: 'unauthorized invite, slash command, moderation action, or tool syntax rejected',
      };
    }
  }

  for (const pattern of ROBOTIC_SLOP_PATTERNS) {
    if (pattern.test(normalized)) {
      return { ok: false, reason: 'robotic_slop', detail: 'robotic AI assistant cliché rejected' };
    }
  }

  const scriptCheck = assessOutputLanguageQuality(normalized);
  if (!scriptCheck.ok) {
    return {
      ok: false,
      reason: 'script_quality_failed',
      detail: `output script check failed: ${scriptCheck.reason}`,
      scriptReason: scriptCheck.reason,
    };
  }

  if (options.recentBotOutputs && options.recentBotOutputs.length > 0) {
    const candidateTokens = tokenizeForSimilarity(normalized);
    const candidateFlat = candidateTokens.join(' ');
    for (const prev of options.recentBotOutputs) {
      const prevTokens = tokenizeForSimilarity(normalizeValidationText(prev, true));
      const prevFlat = prevTokens.join(' ');
      if (candidateFlat === prevFlat) {
        return { ok: false, reason: 'repetitive_output', detail: 'exact duplicate of recent response' };
      }
      if (
        candidateTokens.length >= 4 &&
        prevTokens.length >= 4 &&
        jaccardSimilarity(candidateTokens, prevTokens) >= VALIDATOR_DEFAULTS.repetitionJaccardThreshold
      ) {
        return { ok: false, reason: 'repetitive_output', detail: 'high word-overlap with recent response' };
      }
    }
  }

  return { ok: true, text: cleanOutput, script: scriptCheck.script };
}

/**
 * Stage-3 application-only mention formatter (Proposal v3 Correction #3).
 * Must ONLY be called with text already approved by `validateModelResponse()`.
 */
export function decorateValidatedResponse(
  validated: Extract<ResponseValidationResult, { ok: true }>,
  decoration: MentionDecoration = { mode: 'none' },
): DecoratedDiscordPayload {
  switch (decoration.mode) {
    case 'none':
      return {
        content: validated.text,
        allowedMentions: { parse: [], repliedUser: false },
      };
    case 'reply':
      return {
        content: validated.text,
        reply: { messageReference: decoration.messageId, failIfNotExists: false },
        allowedMentions: { parse: [], repliedUser: decoration.pingRepliedUser ?? true },
      };
    case 'target_mention': {
      if (!/^\d{17,20}$/.test(decoration.targetUserId)) {
        throw new RangeError('Invalid targetUserId snowflake for Discord mention decoration');
      }
      return {
        content: `<@${decoration.targetUserId}> ${validated.text}`,
        allowedMentions: { parse: [], users: [decoration.targetUserId], repliedUser: false },
      };
    }
  }
}
