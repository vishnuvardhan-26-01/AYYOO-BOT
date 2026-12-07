import type { SafetyAssessment } from '../safety/topic-filter.js';

export const CHANNEL_BUFFER_DEFAULTS = {
  maxMessagesPerChannel: 25,
  maxMessageAgeMs: 30 * 60 * 1000,
  maxSelectionAgeMs: 10 * 60 * 1000,
  maxCharsPerMessage: 500,
  maxReplySnippetChars: 140,
  maxTrackedChannels: 100,
  maxDisplayNameChars: 48,
  maxUserCooldownEntries: 10_000,
  maxActiveManifests: 256,
} as const;

export const USER_COOLDOWN_DEFAULTS = {
  mentionUserMs: 3_000,
  cmdUserMs: 20_000,
} as const;

export const SUPPORTED_CONVERSATION_CHANNEL_TYPES = [
  'GuildText',
  'GuildVoice',
  'GuildAnnouncement',
] as const;

export type SupportedChannelType = (typeof SUPPORTED_CONVERSATION_CHANNEL_TYPES)[number];

export type UserCooldownKind = 'mention_user' | 'cmd_user';

export interface BufferedReplyRef {
  readonly messageId: string;
  readonly authorAlias: string;
  readonly snippet: string;
}

export interface InternalReplyRef {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorLabel: string;
  readonly snippet: string;
}

export interface BufferedMessage {
  readonly messageId: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly displayName: string;
  readonly isBot: boolean;
  readonly isCreator: boolean;
  readonly content: string;
  readonly createdAtMs: number;
  readonly editedAtMs: number | null;
  readonly replyTo: InternalReplyRef | null;
  readonly mentionsBot: boolean;
  readonly safetyStatus: 'safe' | 'unsafe';
}

/** Untrusted context passed downstream to M4 prompt construction (never contains raw numeric author IDs). */
export interface UntrustedContextMessage {
  readonly messageId: string;
  readonly authorAlias: string;
  readonly speakerRole: 'creator' | 'member' | 'bot';
  readonly displayName: string;
  readonly content: string;
  readonly ageMs: number;
  readonly replyTo: BufferedReplyRef | null;
  readonly mentionsBot: boolean;
  readonly tainted: true;
}

/** Phase 3 persistent-memory boundary placeholder; M3/Phase 2B never stores or reads durable personal memories. */
export interface UntrustedMemorySnippet {
  readonly text: string;
  readonly source: 'semantic_memory';
  readonly tainted: true;
}

export type ManifestMode =
  | 'shared_autonomous'
  | 'shared_mention'
  | 'isolated_opt_out'
  | 'shared_command'
  | 'isolated_command';

export type ManifestInvalidationReason =
  | 'emergency_stop'
  | 'channel_removed'
  | 'observation_disabled'
  | 'quiet_enabled'
  | 'message_edited'
  | 'message_edited_unsafe'
  | 'message_edited_partial'
  | 'member_opted_out'
  | 'source_expired'
  | 'superseded';

export interface ContextManifest {
  readonly id: string;
  readonly mode: ManifestMode;
  readonly guildId: string;
  readonly channelId: string;
  readonly triggerMessageId?: string;
  readonly sourceMessageIds: ReadonlySet<string>;
  readonly sourceAuthorIds: ReadonlySet<string>;
  readonly isolatedOptOutCallerId?: string;
  readonly createdAtMs: number;
  readonly channelEpoch: number;
  readonly allowAutonomous: boolean;
}

export interface IncomingReferenceInput {
  readonly guildId?: string | null;
  readonly channelId?: string | null;
  readonly messageId: string;
  readonly authorId?: string | null;
  readonly authorDisplayName?: string;
  readonly isBot?: boolean;
  readonly content?: string | null;
}

export interface IncomingGuildMessage {
  readonly guildId: string;
  readonly channelId: string;
  readonly channelType: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly authorDisplayName: string;
  readonly isBot: boolean;
  readonly isSystem: boolean;
  readonly isWebhook: boolean;
  readonly content: string;
  readonly createdAtMs: number;
  readonly mentionsBotUser: boolean;
  readonly botUserId: string;
  readonly hasMessageSnapshots?: boolean;
  readonly reference?: IncomingReferenceInput | null;
}

export interface MessageUpdateInput {
  readonly guildId: string;
  readonly channelId: string;
  readonly channelType: string;
  readonly messageId: string;
  readonly authorId?: string | null;
  readonly authorDisplayName?: string;
  readonly isBot?: boolean;
  readonly isSystem?: boolean;
  readonly isWebhook?: boolean;
  readonly isPartial: boolean;
  readonly content?: string;
  readonly editedAtMs?: number;
}

export type IngestRejectReason =
  | 'emergency_stop'
  | 'malformed_input'
  | 'ignored_actor'
  | 'unsupported_channel_type'
  | 'channel_not_allowlisted'
  | 'observation_disabled'
  | 'author_opted_out_ignored';

export type IngestResult =
  | {
      readonly accepted: false;
      readonly reason: IngestRejectReason;
      readonly buffered: false;
    }
  | {
      readonly accepted: true;
      readonly mode: 'shared';
      readonly buffered: true;
      readonly channelEpoch: number;
      readonly directMention: boolean;
      readonly safetyAssessment: SafetyAssessment;
    }
  | {
      readonly accepted: true;
      readonly mode: 'isolated';
      readonly buffered: false;
      readonly directMention: true;
      readonly isolatedInput: IsolatedMentionInput;
    };

export interface IsolatedMentionInput {
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly displayName: string;
  readonly isCreator: boolean;
  readonly content: string;
  readonly createdAtMs: number;
  readonly safeNonOptedOutReply: InternalReplyRef | null;
}

export type ContextRetrievalFailureReason =
  | 'emergency_stop'
  | 'malformed_input'
  | 'channel_not_allowlisted'
  | 'observation_disabled'
  | 'quiet_mode'
  | 'caller_opted_out'
  | 'safety_blocked'
  | 'no_eligible_context';

export interface RetrievedConversationContext {
  readonly mode: 'shared' | 'isolated';
  readonly guildId: string;
  readonly channelId: string;
  readonly messages: readonly UntrustedContextMessage[];
  readonly memorySnippets: readonly UntrustedMemorySnippet[];
  readonly manifest: ContextManifest;
  readonly release: () => void;
}

export type ContextRetrievalResult =
  | { readonly ok: true; readonly value: RetrievedConversationContext }
  | {
      readonly ok: false;
      readonly reason: ContextRetrievalFailureReason;
      readonly assessment?: SafetyAssessment;
    };

export interface ConversationLifecycleHooks {
  onMemberOptOut(guildId: string, userId: string): void;
  onChannelRemoved(guildId: string, channelId: string): void;
  onChannelsCleared(guildId: string): void;
  onObservationDisabled(guildId: string): void;
  onQuietModeEnabled(guildId: string): void;
}
