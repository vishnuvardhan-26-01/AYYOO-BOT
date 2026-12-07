import { randomUUID } from 'node:crypto';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import { assessMessages } from '../safety/topic-filter.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import { ChannelBufferStore, sanitizeBufferText } from './channel-buffer.js';
import {
  CHANNEL_BUFFER_DEFAULTS,
  SUPPORTED_CONVERSATION_CHANNEL_TYPES,
} from './types.js';
import type {
  BufferedMessage,
  BufferedReplyRef,
  ContextManifest,
  ContextRetrievalResult,
  ConversationLifecycleHooks,
  IncomingGuildMessage,
  IngestResult,
  InternalReplyRef,
  IsolatedMentionInput,
  ManifestInvalidationReason,
  ManifestMode,
  MessageUpdateInput,
  UntrustedContextMessage,
} from './types.js';
import { InMemoryUserCooldowns } from './user-cooldowns.js';

const SUPPORTED_TYPES = new Set<string>(SUPPORTED_CONVERSATION_CHANNEL_TYPES);

export interface ContextManagerDeps {
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly memberPrivacy: MemberPrivacyStore;
  readonly emergencyStop: EmergencyStopService;
  readonly buffer?: ChannelBufferStore;
  readonly userCooldowns?: InMemoryUserCooldowns;
  readonly ownerId?: string;
  readonly now?: () => number;
}

export interface SharedContextRequest {
  readonly guildId: string;
  readonly channelId: string;
  readonly mode: Extract<ManifestMode, 'shared_autonomous' | 'shared_mention' | 'shared_command'>;
  readonly callerId?: string;
  readonly triggerMessageId?: string;
  readonly maxMessages?: number;
  readonly maxAgeMs?: number;
  readonly extraSafetyTexts?: readonly string[];
}

export interface TrackedManifestRecord {
  readonly manifest: ContextManifest;
  invalidatedReason: ManifestInvalidationReason | null;
}

export type ManifestValidationResult =
  | { readonly valid: true; readonly manifest: ContextManifest }
  | { readonly valid: false; readonly reason: ManifestInvalidationReason };

/**
 * Coordinates volatile conversation buffering, strict opted-out isolation, RAM user cooldowns,
 * message edit/delete/bulk-delete propagation, and ContextManifest validity checks.
 */
export class ContextManager {
  public readonly buffer: ChannelBufferStore;
  public readonly userCooldowns: InMemoryUserCooldowns;
  public readonly lifecycleHooks: ConversationLifecycleHooks;

  private readonly manifests = new Map<string, TrackedManifestRecord>();
  private readonly now: () => number;

  public constructor(private readonly deps: ContextManagerDeps) {
    this.buffer = deps.buffer ?? new ChannelBufferStore();
    this.userCooldowns = deps.userCooldowns ?? new InMemoryUserCooldowns();
    this.now = deps.now ?? (() => Date.now());

    this.lifecycleHooks = {
      onMemberOptOut: (guildId, userId) => this.handleMemberOptOut(guildId, userId),
      onChannelRemoved: (guildId, channelId) => this.handleChannelRemoved(guildId, channelId),
      onChannelsCleared: (guildId) => this.handleChannelsCleared(guildId),
      onObservationDisabled: (guildId) => this.handleObservationDisabled(guildId),
      onQuietModeEnabled: (guildId) => this.handleQuietModeEnabled(guildId),
    };
  }

  public activeManifestCount(): number {
    return this.manifests.size;
  }

  /**
   * Ingests a guild message strictly according to allowlist, observation state, Emergency Stop,
   * reference origin boundaries, and member privacy opt-out isolation.
   */
  public ingestMessage(input: IncomingGuildMessage): IngestResult {
    if (this.deps.emergencyStop.isActive()) {
      return { accepted: false, reason: 'emergency_stop', buffered: false };
    }

    if (!input.guildId || !input.channelId || !input.messageId || !input.authorId) {
      return { accepted: false, reason: 'malformed_input', buffered: false };
    }

    if (input.isBot || input.isSystem || input.isWebhook) {
      return { accepted: false, reason: 'ignored_actor', buffered: false };
    }

    if (!SUPPORTED_TYPES.has(input.channelType)) {
      return { accepted: false, reason: 'unsupported_channel_type', buffered: false };
    }

    if (!this.deps.channelAllowlist.isAllowed(input.guildId, input.channelId)) {
      return { accepted: false, reason: 'channel_not_allowlisted', buffered: false };
    }

    const settings = this.deps.guildSettings.peek(input.guildId);
    if (!settings.observationEnabled) {
      return { accepted: false, reason: 'observation_disabled', buffered: false };
    }

    const directMention =
      input.mentionsBotUser ||
      (this.isSameChannelRef(input) && input.reference?.authorId === input.botUserId);

    const resolvedReply = this.resolveSafeSameChannelReply(input);
    const isCreator = Boolean(this.deps.ownerId && input.authorId === this.deps.ownerId);

    // Decision #5 & Privacy boundary: opted-out users NEVER enter shared channel buffers.
    if (this.deps.memberPrivacy.isOptedOut(input.guildId, input.authorId)) {
      if (!directMention) {
        return { accepted: false, reason: 'author_opted_out_ignored', buffered: false };
      }

      const isolatedInput: IsolatedMentionInput = {
        guildId: input.guildId,
        channelId: input.channelId,
        messageId: input.messageId,
        authorId: input.authorId,
        displayName:
          sanitizeBufferText(input.authorDisplayName, this.buffer.maxDisplayNameChars) || 'member',
        isCreator,
        content: sanitizeBufferText(input.content, this.buffer.maxCharsPerMessage),
        createdAtMs: input.createdAtMs,
        safeNonOptedOutReply: resolvedReply,
      };

      return {
        accepted: true,
        mode: 'isolated',
        buffered: false,
        directMention: true,
        isolatedInput,
      };
    }

    const safetyTexts = [input.content, ...(resolvedReply ? [resolvedReply.snippet] : [])];
    const safetyAssessment = assessMessages(safetyTexts);

    const bufferedEntry: BufferedMessage = {
      messageId: input.messageId,
      guildId: input.guildId,
      channelId: input.channelId,
      authorId: input.authorId,
      displayName: input.authorDisplayName,
      isBot: false,
      isCreator,
      content: input.content,
      createdAtMs: input.createdAtMs,
      editedAtMs: null,
      replyTo: resolvedReply,
      mentionsBot: directMention,
      safetyStatus: safetyAssessment.allowed ? 'safe' : 'unsafe',
    };

    const channelEpoch = this.buffer.push(bufferedEntry, this.now());

    return {
      accepted: true,
      mode: 'shared',
      buffered: true,
      channelEpoch,
      directMention,
      safetyAssessment,
    };
  }

  /** Records an outbound bot reply in the volatile shared buffer ONLY for non-isolated shared contexts. */
  public recordBotSharedMessage(message: {
    readonly guildId: string;
    readonly channelId: string;
    readonly messageId: string;
    readonly botUserId: string;
    readonly displayName: string;
    readonly content: string;
    readonly createdAtMs?: number;
    readonly replyTo?: InternalReplyRef | null;
  }): number | null {
    if (!this.deps.channelAllowlist.isAllowed(message.guildId, message.channelId)) {
      return null;
    }
    if (!this.deps.guildSettings.peek(message.guildId).observationEnabled) {
      return null;
    }
    const safety = assessMessages([message.content]);
    if (!safety.allowed) {
      return null;
    }

    const entry: BufferedMessage = {
      messageId: message.messageId,
      guildId: message.guildId,
      channelId: message.channelId,
      authorId: message.botUserId,
      displayName: message.displayName,
      isBot: true,
      isCreator: false,
      content: message.content,
      createdAtMs: message.createdAtMs ?? this.now(),
      editedAtMs: null,
      replyTo: message.replyTo ?? null,
      mentionsBot: false,
      safetyStatus: 'safe',
    };

    return this.buffer.push(entry, this.now());
  }

  /**
   * Re-checks channel eligibility, observation status, partial state, author opt-out,
   * and safety on every edit event; updates or removes from RAM and invalidates dependent manifests.
   */
  public handleMessageUpdate(update: MessageUpdateInput): {
    readonly action: 'updated' | 'removed' | 'channel_purged' | 'ignored';
    readonly invalidatedManifests: number;
  } {
    if (!update.guildId || !update.channelId || !update.messageId) {
      return { action: 'ignored', invalidatedManifests: 0 };
    }

    if (!this.deps.channelAllowlist.isAllowed(update.guildId, update.channelId)) {
      const existed = this.buffer.clearChannel(update.guildId, update.channelId);
      const inv = this.invalidateChannelManifests(update.guildId, update.channelId, 'channel_removed');
      return { action: existed || inv > 0 ? 'channel_purged' : 'ignored', invalidatedManifests: inv };
    }

    if (!this.deps.guildSettings.peek(update.guildId).observationEnabled) {
      const cleared = this.buffer.clearGuild(update.guildId);
      const inv = this.invalidateGuildManifests(update.guildId, 'observation_disabled');
      return { action: cleared > 0 || inv > 0 ? 'channel_purged' : 'ignored', invalidatedManifests: inv };
    }

    const existing = this.buffer.getMessage(update.guildId, update.channelId, update.messageId, this.now());
    const resolvedAuthorId = update.authorId ?? existing?.authorId ?? null;

    if (
      !SUPPORTED_TYPES.has(update.channelType) ||
      update.isBot ||
      update.isSystem ||
      update.isWebhook ||
      !resolvedAuthorId
    ) {
      const rem = this.buffer.removeMessage(update.guildId, update.channelId, update.messageId);
      const inv = this.invalidateManifestsForMessages(
        update.guildId,
        update.channelId,
        [update.messageId],
        'message_edited',
      );
      return { action: rem.removed || inv > 0 ? 'removed' : 'ignored', invalidatedManifests: inv };
    }

    if (this.deps.memberPrivacy.isOptedOut(update.guildId, resolvedAuthorId)) {
      const scrub = this.buffer.scrubAuthorInGuild(update.guildId, resolvedAuthorId);
      const invByAuthor = this.invalidateManifestsForAuthor(
        update.guildId,
        resolvedAuthorId,
        'member_opted_out',
      );
      const invByMsg = this.invalidateManifestsForMessages(
        update.guildId,
        update.channelId,
        [update.messageId],
        'member_opted_out',
      );
      const totalInv = invByAuthor + invByMsg;
      return {
        action: scrub.removedMessages > 0 || totalInv > 0 ? 'removed' : 'ignored',
        invalidatedManifests: totalInv,
      };
    }

    if (update.isPartial || update.content === undefined) {
      const rem = this.buffer.removeMessage(update.guildId, update.channelId, update.messageId);
      const inv = this.invalidateManifestsForMessages(
        update.guildId,
        update.channelId,
        [update.messageId],
        'message_edited_partial',
      );
      return { action: rem.removed || inv > 0 ? 'removed' : 'ignored', invalidatedManifests: inv };
    }

    if (!existing) {
      return { action: 'ignored', invalidatedManifests: 0 };
    }

    const safety = assessMessages([update.content]);
    const res = this.buffer.updateMessage(
      update.guildId,
      update.channelId,
      update.messageId,
      {
        content: update.content,
        safetyStatus: safety.allowed ? 'safe' : 'unsafe',
        ...(update.editedAtMs !== undefined ? { editedAtMs: update.editedAtMs } : {}),
        ...(update.authorDisplayName !== undefined ? { displayName: update.authorDisplayName } : {}),
      },
      this.now(),
    );

    const invReason: ManifestInvalidationReason = safety.allowed ? 'message_edited' : 'message_edited_unsafe';
    const inv = this.invalidateManifestsForMessages(
      update.guildId,
      update.channelId,
      [update.messageId],
      invReason,
    );

    return { action: res.updated ? 'updated' : 'ignored', invalidatedManifests: inv };
  }

  /**
   * Approved M3 retention policy: once a message is legitimately ingested into an allowlisted
   * volatile channel buffer for an opted-in member, subsequent Discord message deletion does NOT
   * remove it from RAM, erase existing reply snippets, or invalidate active context manifests.
   * Normal TTL, buffer capacity limits, edits, channel removal, observation off, and member opt-out continue to apply.
   */
  public handleMessageDelete(
    guildId: string,
    channelId: string,
    messageId: string,
  ): { readonly removed: false; readonly invalidatedManifests: 0; readonly retained: boolean } {
    if (!guildId || !channelId || !messageId) {
      return { removed: false, invalidatedManifests: 0, retained: false };
    }
    const retained = this.buffer.hasMessage(guildId, channelId, messageId, this.now());
    return { removed: false, invalidatedManifests: 0, retained };
  }

  /**
   * Retains previously ingested eligible messages, reply snippets, and active context manifests
   * across Discord bulk-delete events; normal TTL, capacity limits, and privacy opt-out continue to apply.
   */
  public handleMessageBulkDelete(
    guildId: string,
    channelId: string,
    messageIds: readonly string[],
  ): { readonly removedCount: 0; readonly invalidatedManifests: 0; readonly retainedCount: number } {
    if (!guildId || !channelId || messageIds.length === 0) {
      return { removedCount: 0, invalidatedManifests: 0, retainedCount: 0 };
    }
    const nowMs = this.now();
    const seen = new Set<string>();
    let retainedCount = 0;
    for (const id of messageIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (this.buffer.hasMessage(guildId, channelId, id, nowMs)) {
        retainedCount += 1;
      }
    }
    return { removedCount: 0, invalidatedManifests: 0, retainedCount };
  }

  public handleMemberOptOut(guildId: string, userId: string): {
    readonly scrubbedMessages: number;
    readonly clearedCooldowns: number;
    readonly invalidatedManifests: number;
  } {
    const scrub = this.buffer.scrubAuthorInGuild(guildId, userId);
    const clearedCooldowns = this.userCooldowns.clearUser(guildId, userId);
    const invalidatedManifests = this.invalidateManifestsForAuthor(guildId, userId, 'member_opted_out');
    return {
      scrubbedMessages: scrub.removedMessages + scrub.clearedReplyRefs,
      clearedCooldowns,
      invalidatedManifests,
    };
  }

  public handleChannelRemoved(guildId: string, channelId: string): number {
    this.buffer.clearChannel(guildId, channelId);
    return this.invalidateChannelManifests(guildId, channelId, 'channel_removed');
  }

  public handleChannelsCleared(guildId: string): number {
    this.buffer.clearGuild(guildId);
    return this.invalidateGuildManifests(guildId, 'channel_removed');
  }

  public handleObservationDisabled(guildId: string): number {
    this.buffer.clearGuild(guildId);
    return this.invalidateGuildManifests(guildId, 'observation_disabled');
  }

  public handleQuietModeEnabled(guildId: string): number {
    let invalidated = 0;
    for (const record of this.manifests.values()) {
      if (
        record.manifest.guildId === guildId &&
        record.manifest.allowAutonomous &&
        record.invalidatedReason === null
      ) {
        record.invalidatedReason = 'quiet_enabled';
        invalidated += 1;
      }
    }
    return invalidated;
  }

  /**
   * Builds a shared conversation snapshot strictly for opted-in callers in allowlisted channels.
   * Opted-out callers are ALWAYS rejected before touching the channel buffer.
   */
  public retrieveSharedContext(request: SharedContextRequest): ContextRetrievalResult {
    if (!request.guildId || !request.channelId) {
      return { ok: false, reason: 'malformed_input' };
    }

    if (this.deps.emergencyStop.isActive()) {
      return { ok: false, reason: 'emergency_stop' };
    }

    // Correction #2: An opted-out caller must never access the shared channel buffer.
    if (request.callerId && this.deps.memberPrivacy.isOptedOut(request.guildId, request.callerId)) {
      return { ok: false, reason: 'caller_opted_out' };
    }

    if (!this.deps.channelAllowlist.isAllowed(request.guildId, request.channelId)) {
      return { ok: false, reason: 'channel_not_allowlisted' };
    }

    const settings = this.deps.guildSettings.peek(request.guildId);
    if (!settings.observationEnabled) {
      return { ok: false, reason: 'observation_disabled' };
    }

    const allowAutonomous = request.mode === 'shared_autonomous';
    if (allowAutonomous && settings.quietMode) {
      return { ok: false, reason: 'quiet_mode' };
    }

    const nowMs = this.now();
    const maxAgeMs = request.maxAgeMs ?? CHANNEL_BUFFER_DEFAULTS.maxSelectionAgeMs;
    const rawEntries = this.buffer.getMessages(request.guildId, request.channelId, {
      nowMs,
      maxAgeMs,
      ...(request.maxMessages !== undefined ? { limit: request.maxMessages } : {}),
    });

    // Defense-in-depth: strip/scrub any author whose privacy row flipped since ingestion.
    const optedOutSeen = new Set<string>();
    const eligibleEntries: BufferedMessage[] = [];
    for (const entry of rawEntries) {
      if (!entry.isBot && this.deps.memberPrivacy.isOptedOut(request.guildId, entry.authorId)) {
        optedOutSeen.add(entry.authorId);
        continue;
      }
      eligibleEntries.push(entry);
    }
    for (const userId of optedOutSeen) {
      this.buffer.scrubAuthorInGuild(request.guildId, userId);
    }

    if (eligibleEntries.length === 0) {
      return { ok: false, reason: 'no_eligible_context' };
    }

    if (request.triggerMessageId) {
      const triggerExists = eligibleEntries.some((entry) => entry.messageId === request.triggerMessageId);
      if (!triggerExists) {
        return { ok: false, reason: 'no_eligible_context' };
      }
    }

    // Evaluate deterministic safety across the entire selected active window (including unsafe-marked lines).
    const textsToCheck: string[] = [];
    for (const entry of eligibleEntries) {
      if (entry.safetyStatus === 'unsafe') {
        textsToCheck.push(entry.content);
      } else {
        textsToCheck.push(entry.content);
      }
      if (entry.replyTo) {
        textsToCheck.push(entry.replyTo.snippet);
      }
    }
    if (request.extraSafetyTexts) {
      for (const t of request.extraSafetyTexts) {
        textsToCheck.push(t);
      }
    }

    const safety = assessMessages(textsToCheck);
    if (!safety.allowed || eligibleEntries.some((entry) => entry.safetyStatus === 'unsafe')) {
      return { ok: false, reason: 'safety_blocked', assessment: safety };
    }

    const aliases = new Map<string, string>();
    let memberSeq = 1;
    const getAlias = (entry: { authorId: string; isBot: boolean }): string => {
      if (entry.isBot) return 'ayyoo';
      const existing = aliases.get(entry.authorId);
      if (existing) return existing;
      const created = `u${memberSeq}`;
      memberSeq += 1;
      aliases.set(entry.authorId, created);
      return created;
    };

    const messages: UntrustedContextMessage[] = [];
    const sourceMessageIds = new Set<string>();
    const sourceAuthorIds = new Set<string>();

    for (const entry of eligibleEntries) {
      sourceMessageIds.add(entry.messageId);
      if (!entry.isBot) {
        sourceAuthorIds.add(entry.authorId);
      }

      let safeReply: BufferedReplyRef | null = null;
      if (entry.replyTo) {
        if (this.deps.memberPrivacy.isOptedOut(request.guildId, entry.replyTo.authorId)) {
          safeReply = null;
        } else {
          const replyAlias =
            aliases.get(entry.replyTo.authorId) ??
            getAlias({ authorId: entry.replyTo.authorId, isBot: false });
          safeReply = {
            messageId: entry.replyTo.messageId,
            authorAlias: replyAlias,
            snippet: entry.replyTo.snippet,
          };
        }
      }

      messages.push({
        messageId: entry.messageId,
        authorAlias: getAlias(entry),
        speakerRole: entry.isBot ? 'bot' : entry.isCreator ? 'creator' : 'member',
        displayName: entry.displayName,
        content: entry.content,
        ageMs: Math.max(0, nowMs - entry.createdAtMs),
        replyTo: safeReply,
        mentionsBot: entry.mentionsBot,
        tainted: true,
      });
    }

    const manifest: ContextManifest = {
      id: randomUUID(),
      mode: request.mode,
      guildId: request.guildId,
      channelId: request.channelId,
      ...(request.triggerMessageId ? { triggerMessageId: request.triggerMessageId } : {}),
      sourceMessageIds,
      sourceAuthorIds,
      createdAtMs: nowMs,
      channelEpoch: this.buffer.getEpoch(request.guildId, request.channelId),
      allowAutonomous,
    };

    this.registerManifest(manifest);

    return {
      ok: true,
      value: {
        mode: 'shared',
        guildId: request.guildId,
        channelId: request.channelId,
        messages,
        memorySnippets: [],
        manifest,
        release: () => this.releaseManifest(manifest.id),
      },
    };
  }

  /**
   * Builds an isolated, short-lived request context exclusively from one caller invocation
   * (used for opted-out members' direct mentions and standalone non-buffer M8 commands).
   * Never reads shared ChannelBufferStore history.
   */
  public createIsolatedRequestContext(input: {
    readonly guildId: string;
    readonly channelId: string;
    readonly mode: Extract<ManifestMode, 'isolated_opt_out' | 'isolated_command'>;
    readonly callerId: string;
    readonly displayName: string;
    readonly content: string;
    readonly messageId?: string;
    readonly createdAtMs?: number;
    readonly safeNonOptedOutReply?: InternalReplyRef | null;
    readonly extraSafetyTexts?: readonly string[];
    readonly skipObservationCheck?: boolean;
  }): ContextRetrievalResult {
    if (!input.guildId || !input.channelId || !input.callerId) {
      return { ok: false, reason: 'malformed_input' };
    }

    if (this.deps.emergencyStop.isActive()) {
      return { ok: false, reason: 'emergency_stop' };
    }

    if (!this.deps.channelAllowlist.isAllowed(input.guildId, input.channelId)) {
      return { ok: false, reason: 'channel_not_allowlisted' };
    }

    if (!input.skipObservationCheck && !this.deps.guildSettings.peek(input.guildId).observationEnabled) {
      return { ok: false, reason: 'observation_disabled' };
    }

    const nowMs = this.now();
    const createdAtMs = input.createdAtMs ?? nowMs;
    const clippedContent = sanitizeBufferText(input.content, this.buffer.maxCharsPerMessage);

    // Guarantee reply snippet never exposes an opted-out user even in isolated single-request mode.
    let isolatedReply: BufferedReplyRef | null = null;
    if (
      input.safeNonOptedOutReply &&
      !this.deps.memberPrivacy.isOptedOut(input.guildId, input.safeNonOptedOutReply.authorId)
    ) {
      isolatedReply = {
        messageId: input.safeNonOptedOutReply.messageId,
        authorAlias: 'u_ref',
        snippet: sanitizeBufferText(input.safeNonOptedOutReply.snippet, this.buffer.maxReplySnippetChars),
      };
    }

    const safetyTexts = [
      clippedContent,
      ...(isolatedReply ? [isolatedReply.snippet] : []),
      ...(input.extraSafetyTexts ?? []),
    ];
    const safety = assessMessages(safetyTexts);
    if (!safety.allowed) {
      return { ok: false, reason: 'safety_blocked', assessment: safety };
    }

    const isCreator = Boolean(this.deps.ownerId && input.callerId === this.deps.ownerId);
    const turn: UntrustedContextMessage = {
      messageId: input.messageId ?? 'isolated-command',
      authorAlias: 'u1',
      speakerRole: isCreator ? 'creator' : 'member',
      displayName: sanitizeBufferText(input.displayName, this.buffer.maxDisplayNameChars) || 'member',
      content: clippedContent,
      ageMs: Math.max(0, nowMs - createdAtMs),
      replyTo: isolatedReply,
      mentionsBot: input.mode === 'isolated_opt_out',
      tainted: true,
    };

    const manifest: ContextManifest = {
      id: randomUUID(),
      mode: input.mode,
      guildId: input.guildId,
      channelId: input.channelId,
      ...(input.messageId ? { triggerMessageId: input.messageId } : {}),
      sourceMessageIds: new Set<string>(),
      sourceAuthorIds: new Set<string>(),
      ...(input.mode === 'isolated_opt_out' ? { isolatedOptOutCallerId: input.callerId } : {}),
      createdAtMs: nowMs,
      channelEpoch: this.buffer.getEpoch(input.guildId, input.channelId),
      allowAutonomous: false,
    };

    this.registerManifest(manifest);

    return {
      ok: true,
      value: {
        mode: 'isolated',
        guildId: input.guildId,
        channelId: input.channelId,
        messages: [turn],
        memorySnippets: [],
        manifest,
        release: () => this.releaseManifest(manifest.id),
      },
    };
  }

  /**
   * Synchronous Checkpoint A / Checkpoint B check for M2 pre-fetch `isStale()` and pre-send validation.
   * Ensures deleted, edited, expired, opted-out, non-allowlisted, or Emergency-Stop-halted context
   * can NEVER reach Ollama HTTP fetch or Discord delivery.
   */
  public validateManifest(manifestId: string, nowMs = this.now()): ManifestValidationResult {
    const record = this.manifests.get(manifestId);
    if (!record) {
      return { valid: false, reason: 'source_expired' };
    }

    if (record.invalidatedReason !== null) {
      return { valid: false, reason: record.invalidatedReason };
    }

    if (this.deps.emergencyStop.isActive()) {
      return { valid: false, reason: 'emergency_stop' };
    }

    const { manifest } = record;
    if (!this.deps.channelAllowlist.isAllowed(manifest.guildId, manifest.channelId)) {
      return { valid: false, reason: 'channel_removed' };
    }

    const settings = this.deps.guildSettings.peek(manifest.guildId);
    if (manifest.mode !== 'isolated_command' && !settings.observationEnabled) {
      return { valid: false, reason: 'observation_disabled' };
    }

    if (manifest.allowAutonomous && settings.quietMode) {
      return { valid: false, reason: 'quiet_enabled' };
    }

    for (const msgId of manifest.sourceMessageIds) {
      const current = this.buffer.getMessage(manifest.guildId, manifest.channelId, msgId, nowMs);
      if (!current) {
        return { valid: false, reason: 'source_expired' };
      }
      if (current.safetyStatus === 'unsafe') {
        return { valid: false, reason: 'message_edited_unsafe' };
      }
    }

    for (const authorId of manifest.sourceAuthorIds) {
      if (this.deps.memberPrivacy.isOptedOut(manifest.guildId, authorId)) {
        return { valid: false, reason: 'member_opted_out' };
      }
    }

    return { valid: true, manifest };
  }

  public isManifestValid(manifestId: string, nowMs = this.now()): boolean {
    return this.validateManifest(manifestId, nowMs).valid;
  }

  public releaseManifest(manifestId: string): boolean {
    return this.manifests.delete(manifestId);
  }

  private isSameChannelRef(input: IncomingGuildMessage): boolean {
    if (input.hasMessageSnapshots || !input.reference) return false;
    if (input.reference.guildId && input.reference.guildId !== input.guildId) return false;
    if (input.reference.channelId && input.reference.channelId !== input.channelId) return false;
    return true;
  }

  private resolveSafeSameChannelReply(input: IncomingGuildMessage): InternalReplyRef | null {
    if (!this.isSameChannelRef(input) || !input.reference) return null;
    const ref = input.reference;

    // Look up in local buffer first; fall back to explicit reference metadata if same-channel fetched.
    const fromBuffer = this.buffer.getMessage(input.guildId, input.channelId, ref.messageId, this.now());
    if (fromBuffer) {
      if (this.deps.memberPrivacy.isOptedOut(input.guildId, fromBuffer.authorId)) {
        return null;
      }
      if (fromBuffer.safetyStatus === 'unsafe') {
        return {
          messageId: fromBuffer.messageId,
          authorId: fromBuffer.authorId,
          authorLabel: fromBuffer.displayName,
          snippet: fromBuffer.content,
        };
      }
      return {
        messageId: fromBuffer.messageId,
        authorId: fromBuffer.authorId,
        authorLabel: fromBuffer.displayName,
        snippet: sanitizeBufferText(fromBuffer.content, this.buffer.maxReplySnippetChars),
      };
    }

    if (!ref.authorId || !ref.content) return null;
    if (this.deps.memberPrivacy.isOptedOut(input.guildId, ref.authorId)) {
      return null;
    }

    return {
      messageId: ref.messageId,
      authorId: ref.authorId,
      authorLabel: sanitizeBufferText(ref.authorDisplayName ?? 'member', this.buffer.maxDisplayNameChars),
      snippet: sanitizeBufferText(ref.content, this.buffer.maxReplySnippetChars),
    };
  }

  private registerManifest(manifest: ContextManifest): void {
    if (this.manifests.size >= CHANNEL_BUFFER_DEFAULTS.maxActiveManifests) {
      const oldestKey = this.manifests.keys().next().value;
      if (oldestKey !== undefined) {
        this.manifests.delete(oldestKey);
      }
    }
    this.manifests.set(manifest.id, { manifest, invalidatedReason: null });
  }

  private invalidateManifestsForMessages(
    guildId: string,
    channelId: string,
    messageIds: readonly string[],
    reason: ManifestInvalidationReason,
  ): number {
    const idSet = new Set(messageIds);
    let invalidated = 0;

    for (const record of this.manifests.values()) {
      const m = record.manifest;
      if (m.guildId !== guildId || m.channelId !== channelId || record.invalidatedReason !== null) {
        continue;
      }
      const touchesTrigger = m.triggerMessageId !== undefined && idSet.has(m.triggerMessageId);
      let touchesSource = false;
      for (const srcId of m.sourceMessageIds) {
        if (idSet.has(srcId)) {
          touchesSource = true;
          break;
        }
      }
      if (touchesTrigger || touchesSource) {
        record.invalidatedReason = reason;
        invalidated += 1;
      }
    }

    return invalidated;
  }

  private invalidateManifestsForAuthor(
    guildId: string,
    userId: string,
    reason: ManifestInvalidationReason,
  ): number {
    let invalidated = 0;
    for (const record of this.manifests.values()) {
      const m = record.manifest;
      if (m.guildId !== guildId || record.invalidatedReason !== null) continue;
      // M8 isolated_command uses zero shared buffers, memory, or durable transcripts and permits opted-out callers.
      if (m.mode === 'isolated_command') continue;
      if (m.sourceAuthorIds.has(userId) || m.isolatedOptOutCallerId === userId) {
        record.invalidatedReason = reason;
        invalidated += 1;
      }
    }
    return invalidated;
  }

  private invalidateChannelManifests(
    guildId: string,
    channelId: string,
    reason: ManifestInvalidationReason,
  ): number {
    let invalidated = 0;
    for (const record of this.manifests.values()) {
      const m = record.manifest;
      if (m.guildId === guildId && m.channelId === channelId && record.invalidatedReason === null) {
        record.invalidatedReason = reason;
        invalidated += 1;
      }
    }
    return invalidated;
  }

  private invalidateGuildManifests(guildId: string, reason: ManifestInvalidationReason): number {
    let invalidated = 0;
    for (const record of this.manifests.values()) {
      const m = record.manifest;
      if (m.guildId !== guildId || record.invalidatedReason !== null) {
        continue;
      }
      if (reason === 'observation_disabled' && m.mode === 'isolated_command') {
        continue;
      }
      record.invalidatedReason = reason;
      invalidated += 1;
    }
    return invalidated;
  }
}
