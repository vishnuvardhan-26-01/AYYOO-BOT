import { CHANNEL_BUFFER_DEFAULTS } from './types.js';
import type { BufferedMessage, InternalReplyRef } from './types.js';

export interface ChannelBufferOptions {
  readonly maxMessagesPerChannel?: number;
  readonly maxMessageAgeMs?: number;
  readonly maxCharsPerMessage?: number;
  readonly maxReplySnippetChars?: number;
  readonly maxTrackedChannels?: number;
  readonly maxDisplayNameChars?: number;
}

interface ChannelBucket {
  readonly guildId: string;
  readonly channelId: string;
  epoch: number;
  lastTouchedMs: number;
  entries: BufferedMessage[];
}

export function sanitizeBufferText(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, Math.max(0, maxChars));
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function buildChannelKey(guildId: string, channelId: string): string {
  if (!guildId || !channelId) {
    throw new RangeError('guildId and channelId must be non-empty strings');
  }
  return `${guildId}:${channelId}`;
}

/**
 * Volatile per-channel RAM ring buffer with TTL expiration, strict guild/channel isolation,
 * cross-pointer cleanup on deletes/opt-outs, and LRU eviction across tracked channels.
 * Never persists raw Discord messages or transcripts to disk.
 */
export class ChannelBufferStore {
  private readonly channels = new Map<string, ChannelBucket>();
  public readonly maxMessagesPerChannel: number;
  public readonly maxMessageAgeMs: number;
  public readonly maxCharsPerMessage: number;
  public readonly maxReplySnippetChars: number;
  public readonly maxTrackedChannels: number;
  public readonly maxDisplayNameChars: number;

  public constructor(options: ChannelBufferOptions = {}) {
    this.maxMessagesPerChannel = options.maxMessagesPerChannel ?? CHANNEL_BUFFER_DEFAULTS.maxMessagesPerChannel;
    this.maxMessageAgeMs = options.maxMessageAgeMs ?? CHANNEL_BUFFER_DEFAULTS.maxMessageAgeMs;
    this.maxCharsPerMessage = options.maxCharsPerMessage ?? CHANNEL_BUFFER_DEFAULTS.maxCharsPerMessage;
    this.maxReplySnippetChars = options.maxReplySnippetChars ?? CHANNEL_BUFFER_DEFAULTS.maxReplySnippetChars;
    this.maxTrackedChannels = options.maxTrackedChannels ?? CHANNEL_BUFFER_DEFAULTS.maxTrackedChannels;
    this.maxDisplayNameChars = options.maxDisplayNameChars ?? CHANNEL_BUFFER_DEFAULTS.maxDisplayNameChars;

    if (!Number.isInteger(this.maxMessagesPerChannel) || this.maxMessagesPerChannel <= 0) {
      throw new RangeError('maxMessagesPerChannel must be a positive integer');
    }
    if (!Number.isInteger(this.maxMessageAgeMs) || this.maxMessageAgeMs <= 0) {
      throw new RangeError('maxMessageAgeMs must be a positive integer');
    }
    if (!Number.isInteger(this.maxTrackedChannels) || this.maxTrackedChannels <= 0) {
      throw new RangeError('maxTrackedChannels must be a positive integer');
    }
  }

  public trackedChannelCount(): number {
    return this.channels.size;
  }

  public getEpoch(guildId: string, channelId: string): number {
    return this.channels.get(buildChannelKey(guildId, channelId))?.epoch ?? 0;
  }

  public push(message: BufferedMessage, nowMs = Date.now()): number {
    const key = buildChannelKey(message.guildId, message.channelId);
    const bucket = this.ensureBucket(key, message.guildId, message.channelId, nowMs);

    this.pruneBucket(bucket, nowMs);

    const clippedReply: InternalReplyRef | null = message.replyTo
      ? {
          messageId: message.replyTo.messageId,
          authorId: message.replyTo.authorId,
          authorLabel: sanitizeBufferText(message.replyTo.authorLabel, this.maxDisplayNameChars),
          snippet: sanitizeBufferText(message.replyTo.snippet, this.maxReplySnippetChars),
        }
      : null;

    const normalized: BufferedMessage = {
      ...message,
      displayName: sanitizeBufferText(message.displayName, this.maxDisplayNameChars) || 'member',
      content: sanitizeBufferText(message.content, this.maxCharsPerMessage),
      replyTo: clippedReply,
    };

    const existingIdx = bucket.entries.findIndex((entry) => entry.messageId === normalized.messageId);
    if (existingIdx >= 0) {
      bucket.entries.splice(existingIdx, 1);
    }

    bucket.entries.push(normalized);
    while (bucket.entries.length > this.maxMessagesPerChannel) {
      bucket.entries.shift();
    }

    bucket.lastTouchedMs = nowMs;
    bucket.epoch += 1;
    return bucket.epoch;
  }

  public getMessages(
    guildId: string,
    channelId: string,
    options: { readonly nowMs?: number; readonly maxAgeMs?: number; readonly limit?: number } = {},
  ): readonly BufferedMessage[] {
    const key = buildChannelKey(guildId, channelId);
    const bucket = this.channels.get(key);
    if (!bucket) return [];

    const nowMs = options.nowMs ?? Date.now();
    this.pruneBucket(bucket, nowMs);

    if (bucket.entries.length === 0) {
      this.channels.delete(key);
      return [];
    }

    const cutoffMs = options.maxAgeMs !== undefined ? nowMs - Math.min(options.maxAgeMs, this.maxMessageAgeMs) : 0;
    const filtered =
      options.maxAgeMs !== undefined
        ? bucket.entries.filter((entry) => entry.createdAtMs > cutoffMs)
        : bucket.entries.slice();

    const limited =
      options.limit !== undefined && options.limit >= 0
        ? filtered.slice(Math.max(0, filtered.length - options.limit))
        : filtered;

    bucket.lastTouchedMs = nowMs;
    return limited;
  }

  public getMessage(
    guildId: string,
    channelId: string,
    messageId: string,
    nowMs = Date.now(),
  ): BufferedMessage | null {
    const key = buildChannelKey(guildId, channelId);
    const bucket = this.channels.get(key);
    if (!bucket) return null;

    this.pruneBucket(bucket, nowMs);
    if (bucket.entries.length === 0) {
      this.channels.delete(key);
      return null;
    }

    return bucket.entries.find((entry) => entry.messageId === messageId) ?? null;
  }

  public hasMessage(
    guildId: string,
    channelId: string,
    messageId: string,
    nowMs = Date.now(),
  ): boolean {
    return this.getMessage(guildId, channelId, messageId, nowMs) !== null;
  }

  public updateMessage(
    guildId: string,
    channelId: string,
    messageId: string,
    patch: {
      readonly content?: string;
      readonly safetyStatus?: 'safe' | 'unsafe';
      readonly editedAtMs?: number;
      readonly displayName?: string;
    },
    nowMs = Date.now(),
  ): { readonly updated: boolean; readonly channelEpoch: number } {
    const key = buildChannelKey(guildId, channelId);
    const bucket = this.channels.get(key);
    if (!bucket) return { updated: false, channelEpoch: 0 };

    this.pruneBucket(bucket, nowMs);
    const idx = bucket.entries.findIndex((entry) => entry.messageId === messageId);
    if (idx < 0) {
      if (bucket.entries.length === 0) this.channels.delete(key);
      return { updated: false, channelEpoch: bucket.epoch };
    }

    const current = bucket.entries[idx];
    if (!current) return { updated: false, channelEpoch: bucket.epoch };

    const nextContent =
      patch.content !== undefined ? sanitizeBufferText(patch.content, this.maxCharsPerMessage) : current.content;
    const nextDisplayName =
      patch.displayName !== undefined
        ? sanitizeBufferText(patch.displayName, this.maxDisplayNameChars) || current.displayName
        : current.displayName;

    const updatedEntry: BufferedMessage = {
      ...current,
      content: nextContent,
      displayName: nextDisplayName,
      safetyStatus: patch.safetyStatus ?? current.safetyStatus,
      editedAtMs: patch.editedAtMs ?? nowMs,
    };

    bucket.entries[idx] = updatedEntry;

    // Update any in-buffer replyTo snippet pointing to this edited message so stale pre-edit text disappears.
    for (let i = 0; i < bucket.entries.length; i += 1) {
      const other = bucket.entries[i];
      if (!other || other.replyTo?.messageId !== messageId) continue;
      bucket.entries[i] = {
        ...other,
        replyTo:
          patch.safetyStatus === 'unsafe'
            ? null
            : {
                ...other.replyTo,
                authorLabel: nextDisplayName,
                snippet: sanitizeBufferText(nextContent, this.maxReplySnippetChars),
              },
      };
    }

    bucket.lastTouchedMs = nowMs;
    bucket.epoch += 1;
    return { updated: true, channelEpoch: bucket.epoch };
  }

  public removeMessage(
    guildId: string,
    channelId: string,
    messageId: string,
  ): { readonly removed: boolean; readonly clearedReplyRefs: number; readonly channelEpoch: number } {
    const res = this.removeMessages(guildId, channelId, [messageId]);
    return {
      removed: res.removedCount > 0,
      clearedReplyRefs: res.clearedReplyRefs,
      channelEpoch: res.channelEpoch,
    };
  }

  public removeMessages(
    guildId: string,
    channelId: string,
    messageIds: readonly string[],
  ): { readonly removedCount: number; readonly clearedReplyRefs: number; readonly channelEpoch: number } {
    if (messageIds.length === 0) {
      return { removedCount: 0, clearedReplyRefs: 0, channelEpoch: this.getEpoch(guildId, channelId) };
    }

    const key = buildChannelKey(guildId, channelId);
    const bucket = this.channels.get(key);
    if (!bucket) return { removedCount: 0, clearedReplyRefs: 0, channelEpoch: 0 };

    const targetSet = new Set(messageIds);
    const before = bucket.entries.length;
    bucket.entries = bucket.entries.filter((entry) => !targetSet.has(entry.messageId));
    const removedCount = before - bucket.entries.length;

    let clearedReplyRefs = 0;
    for (let i = 0; i < bucket.entries.length; i += 1) {
      const entry = bucket.entries[i];
      if (entry?.replyTo && targetSet.has(entry.replyTo.messageId)) {
        bucket.entries[i] = { ...entry, replyTo: null };
        clearedReplyRefs += 1;
      }
    }

    if (removedCount > 0 || clearedReplyRefs > 0) {
      bucket.epoch += 1;
    }
    const epoch = bucket.epoch;
    if (bucket.entries.length === 0) {
      this.channels.delete(key);
    }

    return { removedCount, clearedReplyRefs, channelEpoch: epoch };
  }

  /**
   * Immediately purges every buffered message AND any replyTo reference authored by `userId`
   * across every channel belonging to `guildId`.
   */
  public scrubAuthorInGuild(
    guildId: string,
    userId: string,
  ): {
    readonly removedMessages: number;
    readonly clearedReplyRefs: number;
    readonly affectedChannelIds: readonly string[];
  } {
    if (!guildId || !userId) {
      return { removedMessages: 0, clearedReplyRefs: 0, affectedChannelIds: [] };
    }

    const prefix = `${guildId}:`;
    let removedMessages = 0;
    let clearedReplyRefs = 0;
    const affectedChannelIds: string[] = [];

    for (const [key, bucket] of this.channels.entries()) {
      if (!key.startsWith(prefix)) continue;

      const removedIds = new Set<string>();
      const nextEntries: BufferedMessage[] = [];

      for (const entry of bucket.entries) {
        if (entry.authorId === userId) {
          removedIds.add(entry.messageId);
          removedMessages += 1;
        } else {
          nextEntries.push(entry);
        }
      }

      let channelRefsCleared = 0;
      for (let i = 0; i < nextEntries.length; i += 1) {
        const entry = nextEntries[i];
        if (!entry?.replyTo) continue;
        if (entry.replyTo.authorId === userId || removedIds.has(entry.replyTo.messageId)) {
          nextEntries[i] = { ...entry, replyTo: null };
          channelRefsCleared += 1;
          clearedReplyRefs += 1;
        }
      }

      if (removedIds.size > 0 || channelRefsCleared > 0) {
        bucket.entries = nextEntries;
        bucket.epoch += 1;
        affectedChannelIds.push(bucket.channelId);
        if (bucket.entries.length === 0) {
          this.channels.delete(key);
        }
      }
    }

    return { removedMessages, clearedReplyRefs, affectedChannelIds };
  }

  public clearChannel(guildId: string, channelId: string): boolean {
    return this.channels.delete(buildChannelKey(guildId, channelId));
  }

  public clearGuild(guildId: string): number {
    if (!guildId) return 0;
    const prefix = `${guildId}:`;
    let cleared = 0;
    for (const key of this.channels.keys()) {
      if (key.startsWith(prefix)) {
        this.channels.delete(key);
        cleared += 1;
      }
    }
    return cleared;
  }

  public purgeExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.channels.entries()) {
      removed += this.pruneBucket(bucket, nowMs);
      if (bucket.entries.length === 0) {
        this.channels.delete(key);
      }
    }
    return removed;
  }

  public clearAll(): void {
    this.channels.clear();
  }

  private ensureBucket(key: string, guildId: string, channelId: string, nowMs: number): ChannelBucket {
    const existing = this.channels.get(key);
    if (existing) return existing;

    if (this.channels.size >= this.maxTrackedChannels) {
      this.purgeExpired(nowMs);
      while (this.channels.size >= this.maxTrackedChannels) {
        this.evictLeastRecentlyUsedChannel();
      }
    }

    const created: ChannelBucket = {
      guildId,
      channelId,
      epoch: 0,
      lastTouchedMs: nowMs,
      entries: [],
    };
    this.channels.set(key, created);
    return created;
  }

  private pruneBucket(bucket: ChannelBucket, nowMs: number): number {
    const cutoff = nowMs - this.maxMessageAgeMs;
    const before = bucket.entries.length;
    if (before === 0) return 0;

    const expiredIds = new Set<string>();
    const kept: BufferedMessage[] = [];
    for (const entry of bucket.entries) {
      if (entry.createdAtMs <= cutoff) {
        expiredIds.add(entry.messageId);
      } else {
        kept.push(entry);
      }
    }

    if (expiredIds.size === 0) return 0;

    for (let i = 0; i < kept.length; i += 1) {
      const entry = kept[i];
      if (entry?.replyTo && expiredIds.has(entry.replyTo.messageId)) {
        kept[i] = { ...entry, replyTo: null };
      }
    }

    bucket.entries = kept;
    bucket.epoch += 1;
    return expiredIds.size;
  }

  private evictLeastRecentlyUsedChannel(): void {
    let oldestKey: string | null = null;
    let oldestTouch = Infinity;
    for (const [key, bucket] of this.channels.entries()) {
      if (bucket.lastTouchedMs < oldestTouch) {
        oldestTouch = bucket.lastTouchedMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      this.channels.delete(oldestKey);
    }
  }
}
