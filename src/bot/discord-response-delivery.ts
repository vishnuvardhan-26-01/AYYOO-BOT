import { PermissionFlagsBits, RESTJSONErrorCodes } from 'discord.js';
import type { Message } from 'discord.js';
import {
  decorateValidatedResponse,
  validateModelResponse,
} from '../conversation/response-validator.js';
import type { DecoratedDiscordPayload, MentionDecoration } from '../conversation/response-validator.js';
import { isDefinitivePreDeliveryHttpStatus } from '../memory/autonomous-rate-limiter.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { CooldownStore } from '../memory/cooldowns.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import { isDeliverableOutcome } from '../orchestration/types.js';
import type { ConversationOutcome } from '../orchestration/types.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { InstanceLock } from '../services/instance-lock.js';
import type { Logger } from '../utils/logger.js';

export type DeliveryFailureReason =
  | 'not_deliverable'
  | 'coalesced_duplicate'
  | 'empty_response'
  | 'validation_rejected'
  | 'shutting_down'
  | 'ownership_lost'
  | 'emergency_stop'
  | 'channel_not_allowlisted'
  | 'observation_disabled'
  | 'quiet_mode'
  | 'caller_opted_out'
  | 'safety_channel_active'
  | 'auto_channel_active'
  | 'destination_unavailable'
  | 'missing_permissions'
  | 'unknown_channel'
  | 'unknown_message'
  | 'rate_limited'
  | 'delivery_unconfirmed'
  | 'discord_api_error';

export type DiscordDeliveryResult =
  | {
      readonly delivered: true;
      readonly sentMessageId: string | null;
      readonly validatedText: string;
    }
  | {
      readonly delivered: false;
      readonly reason: DeliveryFailureReason;
      readonly discordErrorCode?: number;
      readonly httpStatus?: number;
      readonly errorName?: string;
    };

export interface SendableChannelLike {
  send(options: DecoratedDiscordPayload): Promise<unknown>;
  isDMBased?: () => boolean;
  deleted?: boolean;
  permissionsFor?: (
    memberOrUser: unknown,
  ) => { has(permission: bigint): boolean } | null;
}

export interface DeliverableMessageTarget {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly channel: SendableChannelLike | null | undefined;
  readonly guild?: {
    readonly members?: { readonly me?: unknown };
    readonly channels?: { readonly cache?: { readonly size: number; has(id: string): boolean } };
  } | null;
}

export interface DeliverMentionReplyDeps {
  readonly emergencyStop: EmergencyStopService;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly guildSettings: GuildSettingsStore;
  readonly logger: Logger;
  readonly ownerId?: string;
  readonly forbiddenSecrets?: readonly string[];
  readonly shutdownSignal?: AbortSignal;
  readonly instanceLock?: InstanceLock;
}

export interface DeliverMentionReplyParams {
  readonly targetMessage: DeliverableMessageTarget | Message<true>;
  readonly botUserId: string;
  readonly requestId: string;
  readonly eventId: string;
  readonly outcome: ConversationOutcome;
  readonly deps: DeliverMentionReplyDeps;
}

function extractErrorField(error: unknown, key: 'code' | 'status'): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const val = (error as Record<string, unknown>)[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

export type AutonomousWireOutcome = 'delivered' | 'pre_delivery_failure' | 'ambiguous_failure';

export type AutonomousDeliveryResult =
  | {
      readonly delivered: true;
      readonly wireOutcome: 'delivered';
      readonly sentMessageId: string | null;
      readonly validatedText: string;
    }
  | {
      readonly delivered: false;
      readonly wireOutcome: Exclude<AutonomousWireOutcome, 'delivered'>;
      readonly reason: DeliveryFailureReason;
      readonly discordErrorCode?: number;
      readonly httpStatus?: number;
      readonly errorName?: string;
    };

export interface AutonomousChannelTarget {
  readonly guildId: string;
  readonly channelId: string;
  readonly channel: SendableChannelLike | null | undefined;
  readonly guild?: DeliverableMessageTarget['guild'];
}

export interface DeliverAutonomousReplyDeps extends DeliverMentionReplyDeps {
  readonly memberPrivacy: MemberPrivacyStore;
  readonly cooldowns: CooldownStore;
  readonly now?: () => number;
}

export interface DeliverAutonomousReplyParams {
  readonly targetChannel: AutonomousChannelTarget;
  readonly triggerUserId: string;
  readonly botUserId: string;
  readonly requestId: string;
  readonly eventId: string;
  readonly outcome: ConversationOutcome;
  readonly deps: DeliverAutonomousReplyDeps;
}

function classifyDiscordError(error: unknown): {
  readonly reason: DeliveryFailureReason;
  readonly wireOutcome: Exclude<AutonomousWireOutcome, 'delivered'>;
  readonly discordErrorCode?: number;
  readonly httpStatus?: number;
  readonly errorName: string;
} {
  const code = extractErrorField(error, 'code');
  const status = extractErrorField(error, 'status');
  const errorName = error instanceof Error ? error.name : 'UnknownError';
  const definitiveStatus = isDefinitivePreDeliveryHttpStatus(status);

  if (
    code === RESTJSONErrorCodes.MissingPermissions ||
    code === RESTJSONErrorCodes.MissingAccess
  ) {
    return {
      reason: 'missing_permissions',
      wireOutcome: 'pre_delivery_failure',
      ...(code !== undefined ? { discordErrorCode: code } : {}),
      ...(status !== undefined ? { httpStatus: status } : {}),
      errorName,
    };
  }

  if (code === RESTJSONErrorCodes.UnknownChannel) {
    return {
      reason: 'unknown_channel',
      wireOutcome: 'pre_delivery_failure',
      discordErrorCode: code,
      ...(status !== undefined ? { httpStatus: status } : {}),
      errorName,
    };
  }

  if (code === RESTJSONErrorCodes.UnknownMessage) {
    return {
      reason: 'unknown_message',
      wireOutcome: 'pre_delivery_failure',
      discordErrorCode: code,
      ...(status !== undefined ? { httpStatus: status } : {}),
      errorName,
    };
  }

  if (status === 429 || errorName === 'RateLimitError' || code === 20016) {
    return {
      reason: 'rate_limited',
      wireOutcome: 'ambiguous_failure',
      ...(code !== undefined ? { discordErrorCode: code } : {}),
      ...(status !== undefined ? { httpStatus: status } : {}),
      errorName,
    };
  }

  return {
    reason: 'discord_api_error',
    wireOutcome: definitiveStatus ? 'pre_delivery_failure' : 'ambiguous_failure',
    ...(code !== undefined ? { discordErrorCode: code } : {}),
    ...(status !== undefined ? { httpStatus: status } : {}),
    errorName,
  };
}

function isConfirmedSentResponse(sent: unknown): { readonly confirmed: boolean; readonly id: string | null } {
  if (sent === undefined) {
    return { confirmed: true, id: null };
  }
  if (sent === null || typeof sent !== 'object') {
    return { confirmed: false, id: null };
  }
  const id = (sent as { id?: unknown }).id;
  if (typeof id === 'string' && id.trim().length > 0) {
    return { confirmed: true, id };
  }
  return { confirmed: false, id: null };
}

interface InternalValidatedDeliveryParams {
  readonly target: AutonomousChannelTarget;
  readonly decoration: MentionDecoration;
  readonly botUserId: string;
  readonly requestId: string;
  readonly eventId: string;
  readonly outcome: ConversationOutcome;
  readonly deps: DeliverMentionReplyDeps;
  readonly suppressInQuietMode: boolean;
  readonly logLabel: string;
  readonly extraPreSendCheck?: () => DeliveryFailureReason | null;
}

async function deliverValidatedChannelMessage(
  params: InternalValidatedDeliveryParams,
): Promise<AutonomousDeliveryResult> {
  const { target, decoration, botUserId, requestId, eventId, outcome, deps, suppressInQuietMode, logLabel } = params;

  if (!isDeliverableOutcome(outcome)) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'not_deliverable' };
  }

  if (outcome.coalesced) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'coalesced_duplicate' };
  }

  if (typeof outcome.response.text !== 'string' || outcome.response.text.trim().length === 0) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'empty_response' };
  }

  // Final defense-in-depth M4 output validation prior to Discord mention decoration.
  const validated = validateModelResponse(outcome.response.text, {
    ...(deps.ownerId ? { ownerId: deps.ownerId } : {}),
    ...(deps.forbiddenSecrets ? { forbiddenSecrets: deps.forbiddenSecrets } : {}),
  });
  if (!validated.ok) {
    deps.logger.warn(
      {
        event: 'discord.delivery.blocked',
        requestId,
        eventId,
        guildId: target.guildId,
        channelId: target.channelId,
        reason: 'validation_rejected',
        validationReason: validated.reason,
      },
      `blocked unvalidated ${logLabel} prior to Discord delivery`,
    );
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'validation_rejected' };
  }

  if (deps.shutdownSignal?.aborted) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'shutting_down' };
  }

  // Fencing: never deliver from a process that has lost the single-instance lock.
  if (deps.instanceLock && !deps.instanceLock.isOwnedCached) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'ownership_lost' };
  }

  if (deps.emergencyStop.syncExternalHalt() || deps.emergencyStop.isActive()) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'emergency_stop' };
  }

  if (!deps.channelAllowlist.isAllowed(target.guildId, target.channelId)) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'channel_not_allowlisted' };
  }

  const settings = deps.guildSettings.peek(target.guildId);
  if (!settings.observationEnabled) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'observation_disabled' };
  }

  if (suppressInQuietMode && settings.quietMode) {
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'quiet_mode' };
  }

  if (params.extraPreSendCheck) {
    const blockedReason = params.extraPreSendCheck();
    if (blockedReason) {
      return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: blockedReason };
    }
  }

  const channel = target.channel;
  if (
    !channel ||
    (typeof channel.isDMBased === 'function' && channel.isDMBased()) ||
    typeof channel.send !== 'function'
  ) {
    deps.logger.warn(
      {
        event: 'discord.delivery.failed',
        requestId,
        eventId,
        guildId: target.guildId,
        channelId: target.channelId,
        reason: 'destination_unavailable',
      },
      'Discord destination channel is unavailable for delivery',
    );
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'destination_unavailable' };
  }

  const guildCache = target.guild?.channels?.cache;
  if (
    channel.deleted === true ||
    (guildCache && typeof guildCache.size === 'number' && guildCache.size > 0 && !guildCache.has(target.channelId))
  ) {
    deps.logger.warn(
      {
        event: 'discord.delivery.failed',
        requestId,
        eventId,
        guildId: target.guildId,
        channelId: target.channelId,
        reason: 'unknown_channel',
      },
      'Discord channel no longer exists prior to delivery',
    );
    return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'unknown_channel' };
  }

  if (typeof channel.permissionsFor === 'function') {
    const me = target.guild?.members?.me ?? botUserId;
    const perms = channel.permissionsFor(me);
    if (
      perms &&
      typeof perms.has === 'function' &&
      (!perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages))
    ) {
      deps.logger.warn(
        {
          event: 'discord.delivery.failed',
          requestId,
          eventId,
          guildId: target.guildId,
          channelId: target.channelId,
          reason: 'missing_permissions',
        },
        `missing Discord ViewChannel or SendMessages permission for ${logLabel} delivery`,
      );
      return { delivered: false, wireOutcome: 'pre_delivery_failure', reason: 'missing_permissions' };
    }
  }

  const payload = decorateValidatedResponse(validated, decoration);

  try {
    const sent = await channel.send(payload);
    const confirmation = isConfirmedSentResponse(sent);
    if (!confirmation.confirmed) {
      deps.logger.warn(
        {
          event: 'discord.delivery.failed',
          requestId,
          eventId,
          guildId: target.guildId,
          channelId: target.channelId,
          reason: 'delivery_unconfirmed',
        },
        'Discord channel.send returned an unconfirmed response',
      );
      return { delivered: false, wireOutcome: 'ambiguous_failure', reason: 'delivery_unconfirmed' };
    }

    deps.logger.info(
      {
        event: 'discord.delivery.sent',
        requestId,
        eventId,
        guildId: target.guildId,
        channelId: target.channelId,
        responseSource: outcome.response.source,
      },
      `delivered validated Discord ${logLabel}`,
    );

    return {
      delivered: true,
      wireOutcome: 'delivered',
      sentMessageId: confirmation.id,
      validatedText: validated.text,
    };
  } catch (error) {
    const classified = classifyDiscordError(error);
    deps.logger.warn(
      {
        event: 'discord.delivery.failed',
        requestId,
        eventId,
        guildId: target.guildId,
        channelId: target.channelId,
        reason: classified.reason,
        ...(classified.discordErrorCode !== undefined ? { discordErrorCode: classified.discordErrorCode } : {}),
        ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
        errorName: classified.errorName,
      },
      `Discord ${logLabel} delivery failed`,
    );

    return {
      delivered: false,
      wireOutcome: classified.wireOutcome,
      reason: classified.reason,
      ...(classified.discordErrorCode !== undefined ? { discordErrorCode: classified.discordErrorCode } : {}),
      ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
      errorName: classified.errorName,
    };
  }
}

function toLegacyDeliveryResult(result: AutonomousDeliveryResult): DiscordDeliveryResult {
  if (result.delivered) {
    return {
      delivered: true,
      sentMessageId: result.sentMessageId,
      validatedText: result.validatedText,
    };
  }
  return {
    delivered: false,
    reason: result.reason,
    ...(result.discordErrorCode !== undefined ? { discordErrorCode: result.discordErrorCode } : {}),
    ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
    ...(result.errorName !== undefined ? { errorName: result.errorName } : {}),
  };
}

/**
 * Validates, decorates (via M4 `decorateValidatedResponse`), and delivers an M5 completed
 * outcome to Discord. Never sends empty, coalesced, halted, unallowlisted, or unvalidated
 * content, and never reports `delivered: true` unless Discord send settles successfully.
 */
export async function deliverMentionReply(
  params: DeliverMentionReplyParams,
): Promise<DiscordDeliveryResult> {
  const result = await deliverValidatedChannelMessage({
    target: {
      guildId: params.targetMessage.guildId,
      channelId: params.targetMessage.channelId,
      channel: params.targetMessage.channel as SendableChannelLike | null | undefined,
      guild: params.targetMessage.guild,
    },
    decoration: {
      mode: 'reply',
      messageId: params.targetMessage.id,
      pingRepliedUser: true,
    },
    botUserId: params.botUserId,
    requestId: params.requestId,
    eventId: params.eventId,
    outcome: params.outcome,
    deps: params.deps,
    suppressInQuietMode: false,
    logLabel: 'mention reply',
  });
  return toLegacyDeliveryResult(result);
}

/**
 * Validates, decorates (`{ mode: 'none' }` standalone channel formatting), and delivers an M7
 * autonomous response. Rechecks Quiet Mode, opt-out privacy, safety/channel cooldowns,
 * allowlist, Emergency Stop, and returns M1 rate-limiter wire outcomes (`delivered`,
 * `pre_delivery_failure`, or `ambiguous_failure`).
 */
export async function deliverAutonomousReply(
  params: DeliverAutonomousReplyParams,
): Promise<AutonomousDeliveryResult> {
  const { targetChannel, triggerUserId, deps } = params;
  const nowFn = deps.now ?? (() => Date.now());

  return deliverValidatedChannelMessage({
    target: targetChannel,
    decoration: { mode: 'none' },
    botUserId: params.botUserId,
    requestId: params.requestId,
    eventId: params.eventId,
    outcome: params.outcome,
    deps,
    suppressInQuietMode: true,
    logLabel: 'autonomous message',
    extraPreSendCheck: () => {
      const nowMs = Math.trunc(nowFn());
      if (deps.memberPrivacy.isOptedOut(targetChannel.guildId, triggerUserId)) {
        return 'caller_opted_out';
      }
      if (deps.cooldowns.isActive(targetChannel.guildId, 'safety_channel', targetChannel.channelId, nowMs)) {
        return 'safety_channel_active';
      }
      if (deps.cooldowns.isActive(targetChannel.guildId, 'auto_channel', targetChannel.channelId, nowMs)) {
        return 'auto_channel_active';
      }
      return null;
    },
  });
}
