import { ChannelType, MessageReferenceType } from 'discord.js';
import type { Message, PartialMessage } from 'discord.js';
import { sanitizeBufferText } from '../conversation/channel-buffer.js';
import { CHANNEL_BUFFER_DEFAULTS } from '../conversation/types.js';
import type {
  IncomingGuildMessage,
  IncomingReferenceInput,
  IsolatedMentionInput,
  MessageUpdateInput,
} from '../conversation/types.js';
import type { IsolatedTurnInput, MentionConversationRequest } from '../orchestration/types.js';

export type DiscordMessageLike = Pick<
  Message,
  | 'id'
  | 'guildId'
  | 'channelId'
  | 'content'
  | 'createdTimestamp'
  | 'editedTimestamp'
  | 'system'
  | 'webhookId'
  | 'partial'
  | 'author'
  | 'member'
  | 'channel'
  | 'mentions'
  | 'reference'
  | 'messageSnapshots'
  | 'client'
> & {
  inGuild(): boolean;
};

export type IneligibleMessageReason =
  | 'not_in_guild'
  | 'partial_message'
  | 'malformed_message'
  | 'missing_bot_user'
  | 'self_message'
  | 'bot_author'
  | 'system_message'
  | 'webhook_message'
  | 'empty_content';

export type MessageNormalizationResult =
  | {
      readonly eligible: true;
      readonly incoming: IncomingGuildMessage;
      readonly authorDisplayName: string;
      readonly hasExplicitUserMention: boolean;
      readonly isSameChannelBotReply: boolean;
    }
  | {
      readonly eligible: false;
      readonly reason: IneligibleMessageReason;
    };

export interface NormalizeMessageOptions {
  readonly fallbackBotUserId?: string;
  readonly now?: () => number;
}

/**
 * Maps Discord.js numeric ChannelType values into M3's canonical channel type names.
 * Only GuildText, GuildVoice (text-in-voice), and GuildAnnouncement are eligible for M3.
 */
export function mapDiscordChannelType(channelType: ChannelType | number | string | undefined): string {
  if (typeof channelType === 'string') {
    return channelType;
  }

  switch (channelType) {
    case ChannelType.GuildText:
      return 'GuildText';
    case ChannelType.GuildVoice:
      return 'GuildVoice';
    case ChannelType.GuildAnnouncement:
      return 'GuildAnnouncement';
    default: {
      if (typeof channelType === 'number' && typeof ChannelType[channelType] === 'string') {
        return ChannelType[channelType];
      }
      return 'Unsupported';
    }
  }
}

export function resolveBotUserId(
  message: Pick<Message | PartialMessage, 'client'>,
  fallbackBotUserId?: string,
): string | null {
  const clientUserId = message.client?.user?.id;
  if (typeof clientUserId === 'string' && clientUserId.trim().length > 0) {
    return clientUserId;
  }
  if (typeof fallbackBotUserId === 'string' && fallbackBotUserId.trim().length > 0) {
    return fallbackBotUserId;
  }
  return null;
}

export function resolveAuthorDisplayName(
  member: { readonly displayName?: string | null } | null | undefined,
  author:
    | {
        readonly displayName?: string | null;
        readonly globalName?: string | null;
        readonly username?: string | null;
      }
    | null
    | undefined,
): string {
  const raw = member?.displayName ?? author?.displayName ?? author?.globalName ?? author?.username ?? 'member';
  return sanitizeBufferText(raw, CHANNEL_BUFFER_DEFAULTS.maxDisplayNameChars) || 'member';
}

function hasForwardedSnapshots(message: Pick<Message | PartialMessage, 'messageSnapshots' | 'reference'>): boolean {
  const snapshotSize = (message.messageSnapshots as { size?: number } | undefined)?.size ?? 0;
  if (snapshotSize > 0) {
    return true;
  }
  const refType = (message.reference as { type?: number } | null | undefined)?.type;
  return refType === MessageReferenceType.Forward;
}

function resolveSameChannelReference(
  message: Pick<
    Message,
    'guildId' | 'channelId' | 'reference' | 'channel' | 'mentions' | 'messageSnapshots'
  >,
): IncomingReferenceInput | null {
  if (hasForwardedSnapshots(message) || !message.reference?.messageId) {
    return null;
  }

  const refGuildId = message.reference.guildId ?? message.guildId;
  const refChannelId = message.reference.channelId ?? message.channelId;
  const refMessageId = message.reference.messageId;

  if (!message.guildId || !message.channelId || refGuildId !== message.guildId || refChannelId !== message.channelId) {
    return {
      guildId: refGuildId ?? null,
      channelId: refChannelId ?? null,
      messageId: refMessageId,
    };
  }

  const cachedRef = (
    message.channel as
      | { messages?: { cache?: { get?: (id: string) => Message | undefined } } }
      | undefined
  )?.messages?.cache?.get?.(refMessageId);

  const repliedUser = message.mentions?.repliedUser ?? cachedRef?.author ?? null;

  return {
    guildId: refGuildId,
    channelId: refChannelId,
    messageId: refMessageId,
    ...(repliedUser?.id ? { authorId: repliedUser.id } : {}),
    ...(cachedRef
      ? {
          authorDisplayName: resolveAuthorDisplayName(cachedRef.member, cachedRef.author),
          isBot: Boolean(cachedRef.author?.bot),
          content: typeof cachedRef.content === 'string' ? cachedRef.content : null,
        }
      : repliedUser
        ? {
            authorDisplayName: resolveAuthorDisplayName(null, repliedUser),
            isBot: Boolean(repliedUser.bot),
          }
        : {}),
  };
}

/**
 * Validates and normalizes an incoming Discord `MessageCreate` payload into M3's `IncomingGuildMessage`.
 * Never uses `mentions.has()` (which treats `@everyone` and role mentions as user mentions) and never
 * triggers false positives on plain text containing the bot's name.
 */
export function normalizeGuildMessageCreate(
  message: DiscordMessageLike | Message | PartialMessage | null | undefined,
  options: NormalizeMessageOptions = {},
): MessageNormalizationResult {
  if (!message) {
    return { eligible: false, reason: 'malformed_message' };
  }

  if (typeof message.inGuild !== 'function' || !message.inGuild()) {
    return { eligible: false, reason: 'not_in_guild' };
  }

  if (message.partial) {
    return { eligible: false, reason: 'partial_message' };
  }

  if (!message.guildId || !message.channelId || !message.id || !message.author?.id || !message.channel) {
    return { eligible: false, reason: 'malformed_message' };
  }

  const botUserId = resolveBotUserId(message, options.fallbackBotUserId);
  if (!botUserId) {
    return { eligible: false, reason: 'missing_bot_user' };
  }

  if (message.author.id === botUserId) {
    return { eligible: false, reason: 'self_message' };
  }

  if (message.author.bot) {
    return { eligible: false, reason: 'bot_author' };
  }

  if (message.system) {
    return { eligible: false, reason: 'system_message' };
  }

  if (message.webhookId) {
    return { eligible: false, reason: 'webhook_message' };
  }

  if (typeof message.content !== 'string' || message.content.trim().length === 0) {
    return { eligible: false, reason: 'empty_content' };
  }

  const nowFn = options.now ?? (() => Date.now());
  const createdAtMs =
    typeof message.createdTimestamp === 'number' &&
    Number.isFinite(message.createdTimestamp) &&
    message.createdTimestamp >= 0
      ? Math.trunc(message.createdTimestamp)
      : Math.trunc(nowFn());

  const forwarded = hasForwardedSnapshots(message);
  // Strict user-mention check via Discord `mentions.users` metadata only (excludes @everyone/@here/roles/text).
  const hasExplicitUserMention = Boolean(!forwarded && message.mentions?.users?.has(botUserId));
  const reference = resolveSameChannelReference(message as Message);
  const isSameChannelBotReply = Boolean(
    !forwarded &&
      reference &&
      reference.guildId === message.guildId &&
      reference.channelId === message.channelId &&
      reference.authorId === botUserId,
  );

  const authorDisplayName = resolveAuthorDisplayName(message.member, message.author);

  const incoming: IncomingGuildMessage = {
    guildId: message.guildId,
    channelId: message.channelId,
    channelType: mapDiscordChannelType(message.channel.type),
    messageId: message.id,
    authorId: message.author.id,
    authorDisplayName,
    isBot: Boolean(message.author.bot),
    isSystem: Boolean(message.system),
    isWebhook: Boolean(message.webhookId),
    content: message.content,
    createdAtMs,
    mentionsBotUser: hasExplicitUserMention,
    botUserId,
    hasMessageSnapshots: forwarded,
    ...(reference ? { reference } : {}),
  };

  return {
    eligible: true,
    incoming,
    authorDisplayName,
    hasExplicitUserMention,
    isSameChannelBotReply,
  };
}

/**
 * Normalizes `Events.MessageUpdate` payloads (including uncached/partial messages)
 * into M3's `MessageUpdateInput` contract so edits propagate and invalidate stale manifests.
 */
export function normalizeGuildMessageUpdate(
  newMessage: Message | PartialMessage | null | undefined,
  nowMs = Date.now(),
): MessageUpdateInput | null {
  if (!newMessage || !newMessage.guildId || !newMessage.channelId || !newMessage.id) {
    return null;
  }

  const isPartial = Boolean(newMessage.partial || typeof newMessage.content !== 'string');
  const editedAtMs =
    typeof newMessage.editedTimestamp === 'number' &&
    Number.isFinite(newMessage.editedTimestamp) &&
    newMessage.editedTimestamp >= 0
      ? Math.trunc(newMessage.editedTimestamp)
      : Math.trunc(nowMs);

  return {
    guildId: newMessage.guildId,
    channelId: newMessage.channelId,
    channelType: mapDiscordChannelType(newMessage.channel?.type),
    messageId: newMessage.id,
    authorId: newMessage.author?.id ?? null,
    ...(newMessage.author ? { authorDisplayName: resolveAuthorDisplayName(newMessage.member, newMessage.author) } : {}),
    ...(newMessage.author ? { isBot: Boolean(newMessage.author.bot) } : {}),
    ...(typeof newMessage.system === 'boolean' ? { isSystem: newMessage.system } : {}),
    isWebhook: Boolean(newMessage.webhookId),
    isPartial,
    ...(typeof newMessage.content === 'string' ? { content: newMessage.content } : {}),
    editedAtMs,
  };
}

export interface BuildMentionRequestParams {
  readonly requestId: string;
  readonly incoming: IncomingGuildMessage;
  readonly isolatedInput?: IsolatedMentionInput;
  readonly recentBotOutputs?: readonly string[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Normalizes an accepted direct-mention message into an M5 `MentionConversationRequest`.
 * Supplies `isolatedTurn` exclusively for opted-out direct mentions (`isolatedInput`).
 */
export function buildMentionConversationRequest(
  params: BuildMentionRequestParams,
): MentionConversationRequest {
  let isolatedTurn: IsolatedTurnInput | undefined;
  if (params.isolatedInput) {
    isolatedTurn = {
      displayName: params.isolatedInput.displayName,
      content: params.isolatedInput.content,
      safeNonOptedOutReply: params.isolatedInput.safeNonOptedOutReply,
    };
  }

  return {
    requestId: params.requestId,
    eventId: params.incoming.messageId,
    guildId: params.incoming.guildId,
    channelId: params.incoming.channelId,
    requestType: 'mention',
    priority: 'interactive',
    triggerUserId: params.incoming.authorId,
    triggerMessageId: params.incoming.messageId,
    createdAtMs: params.incoming.createdAtMs,
    ...(params.signal ? { signal: params.signal } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(isolatedTurn ? { isolatedTurn } : {}),
    ...(params.recentBotOutputs && params.recentBotOutputs.length > 0
      ? { recentBotOutputs: params.recentBotOutputs }
      : {}),
  };
}
