import type {
  ConversationDeduplicationConfig,
  ConversationOutcome,
  ConversationOutcomeKind,
  ConversationRequestType,
} from './types.js';

export const ORCHESTRATION_DEDUP_DEFAULTS = {
  maxCompletedEntries: 2_048,
  completedTtlMs: 5 * 60 * 1_000,
} as const;

/** Terminal outcome kinds retained in the replay-protection TTL cache (Decision 10). */
export const CACHEABLE_TERMINAL_OUTCOMES: ReadonlySet<ConversationOutcomeKind> = new Set([
  'completed',
  'rejected',
  'suppressed',
]);

export interface DeduplicationTarget {
  readonly requestId: string;
  readonly guildId: string;
  readonly requestType: ConversationRequestType;
  readonly eventId: string;
  readonly signal?: AbortSignal;
}

interface WaiterEntry {
  readonly requestId: string;
  readonly resolve: (outcome: ConversationOutcome) => void;
  settled: boolean;
  onAbort?: () => void;
  readonly signal?: AbortSignal;
}

interface InFlightEntry {
  readonly key: string;
  readonly primaryRequestId: string;
  readonly waiters: WaiterEntry[];
}

interface TerminalCacheEntry {
  readonly expiresAtMs: number;
}

function buildDedupKey(guildId: string, requestType: ConversationRequestType, eventId: string): string {
  if (!guildId || !requestType || !eventId) {
    throw new RangeError('guildId, requestType, and eventId must be non-empty for request deduplication');
  }
  return JSON.stringify([guildId, requestType, eventId]);
}

function assertPositiveInteger(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer; received ${String(value)}`);
  }
  return value;
}

function assertClockTimestamp(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`Invalid clock timestamp for RequestDeduplicator: ${String(ms)}`);
  }
  return Math.trunc(ms);
}

export function isCacheableTerminalOutcome(kind: ConversationOutcomeKind): boolean {
  return CACHEABLE_TERMINAL_OUTCOMES.has(kind);
}

/**
 * Concurrency-safe request deduplicator implementing Option A coalescing:
 *  - Keyed by `(guildId, requestType, eventId)` without storing raw chat text
 *  - Synchronous primary lock prevents duplicate concurrent executions
 *  - Concurrent duplicates subscribe as isolated waiters (waiter abort never aborts primary)
 *  - Bounded TTL terminal cache stores `completed`, `rejected`, and `suppressed` outcomes only
 *  - Cache write and in-flight removal execute atomically in the same synchronous turn
 */
export class RequestDeduplicator {
  public readonly maxCompletedEntries: number;
  public readonly completedTtlMs: number;

  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly terminalCache = new Map<string, TerminalCacheEntry>();
  private readonly now: () => number;

  public constructor(
    options: ConversationDeduplicationConfig & { readonly now?: () => number } = {},
  ) {
    this.maxCompletedEntries = assertPositiveInteger(
      options.maxCompletedEntries,
      ORCHESTRATION_DEDUP_DEFAULTS.maxCompletedEntries,
      'maxCompletedEntries',
    );
    this.completedTtlMs = assertPositiveInteger(
      options.completedTtlMs,
      ORCHESTRATION_DEDUP_DEFAULTS.completedTtlMs,
      'completedTtlMs',
    );
    this.now = options.now ?? (() => Date.now());
  }

  public inFlightCount(): number {
    return this.inFlight.size;
  }

  public cachedCount(nowMs = this.now()): number {
    this.purgeExpired(nowMs);
    return this.terminalCache.size;
  }

  public hasInFlight(guildId: string, requestType: ConversationRequestType, eventId: string): boolean {
    return this.inFlight.has(buildDedupKey(guildId, requestType, eventId));
  }

  public hasCompleted(
    guildId: string,
    requestType: ConversationRequestType,
    eventId: string,
    nowMs = this.now(),
  ): boolean {
    const key = buildDedupKey(guildId, requestType, eventId);
    const now = assertClockTimestamp(nowMs);
    const cached = this.terminalCache.get(key);
    if (!cached) return false;
    if (cached.expiresAtMs <= now) {
      this.terminalCache.delete(key);
      return false;
    }
    return true;
  }

  public purgeExpired(nowMs = this.now()): number {
    const now = assertClockTimestamp(nowMs);
    let purged = 0;
    for (const [key, entry] of this.terminalCache.entries()) {
      if (entry.expiresAtMs <= now) {
        this.terminalCache.delete(key);
        purged += 1;
      }
    }
    return purged;
  }

  public clearAll(): void {
    this.terminalCache.clear();
  }

  /**
   * Executes `primaryRunner` at most once for an active `(guildId, requestType, eventId)` tuple.
   * Subsequent concurrent submissions coalesce onto the primary Promise; completed/rejected/suppressed
   * outcomes move synchronously into the bounded TTL replay cache before releasing the in-flight lock.
   */
  public async execute(
    target: DeduplicationTarget,
    primaryRunner: () => Promise<ConversationOutcome>,
  ): Promise<ConversationOutcome> {
    const key = buildDedupKey(target.guildId, target.requestType, target.eventId);
    const entryNow = assertClockTimestamp(this.now());

    // 1. Check bounded terminal TTL cache first (exact replay protection).
    const existingCached = this.terminalCache.get(key);
    if (existingCached) {
      if (existingCached.expiresAtMs > entryNow) {
        // Refresh recency for bounded LRU behavior without extending TTL.
        this.terminalCache.delete(key);
        this.terminalCache.set(key, existingCached);
        return {
          outcome: 'rejected',
          response: null,
          requestId: target.requestId,
          coalesced: false,
          reason: 'duplicate_event',
        };
      }
      this.terminalCache.delete(key);
    }

    // 2. If already in flight synchronously, attach as an isolated waiter.
    const existingFlight = this.inFlight.get(key);
    if (existingFlight) {
      return this.subscribeWaiter(existingFlight, target.requestId, target.signal);
    }

    // 3. Respect pre-aborted primary signal cleanly before acquiring in-flight lock or running work.
    if (target.signal?.aborted) {
      return {
        outcome: 'cancelled',
        response: null,
        requestId: target.requestId,
        coalesced: false,
        reason: 'caller_cancelled',
      };
    }

    // 4. Synchronously acquire in-flight lock BEFORE any `await` or async invocation.
    const flightEntry: InFlightEntry = {
      key,
      primaryRequestId: target.requestId,
      waiters: [],
    };
    this.inFlight.set(key, flightEntry);

    let primaryOutcome: ConversationOutcome;
    try {
      primaryOutcome = await primaryRunner();
    } catch {
      primaryOutcome = {
        outcome: 'failed',
        response: null,
        requestId: target.requestId,
        coalesced: false,
        reason: 'internal_error',
      };
    }

    // 5. Atomically write bounded cache BEFORE deleting in-flight entry (zero await gap).
    if (isCacheableTerminalOutcome(primaryOutcome.outcome)) {
      const settleMs = assertClockTimestamp(this.now());
      this.recordTerminalCache(key, settleMs);
    }
    this.inFlight.delete(key);

    // 6. Resolve subscribed waiters safely (without triggering double stat accounting or errors).
    const pendingWaiters = [...flightEntry.waiters];
    flightEntry.waiters.length = 0;
    for (const waiter of pendingWaiters) {
      if (waiter.settled) continue;
      waiter.settled = true;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
        waiter.onAbort = undefined;
      }
      waiter.resolve(this.toCoalescedOutcome(primaryOutcome, waiter.requestId));
    }

    return {
      ...primaryOutcome,
      requestId: target.requestId,
      coalesced: false,
    };
  }

  private subscribeWaiter(
    flight: InFlightEntry,
    waiterRequestId: string,
    waiterSignal?: AbortSignal,
  ): Promise<ConversationOutcome> {
    if (waiterSignal?.aborted) {
      return Promise.resolve({
        outcome: 'cancelled',
        response: null,
        requestId: waiterRequestId,
        coalesced: true,
        reason: 'caller_cancelled',
      });
    }

    return new Promise<ConversationOutcome>((resolve) => {
      const waiter: WaiterEntry = {
        requestId: waiterRequestId,
        resolve,
        settled: false,
        ...(waiterSignal ? { signal: waiterSignal } : {}),
      };

      if (waiterSignal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = flight.waiters.indexOf(waiter);
          if (idx >= 0) {
            flight.waiters.splice(idx, 1);
          }
          waiter.onAbort = undefined;
          // Waiter-only cancellation: never aborts primary or other waiters.
          waiter.resolve({
            outcome: 'cancelled',
            response: null,
            requestId: waiterRequestId,
            coalesced: true,
            reason: 'caller_cancelled',
          });
        };
        waiter.onAbort = onAbort;
        waiterSignal.addEventListener('abort', onAbort, { once: true });
      }

      flight.waiters.push(waiter);
    });
  }

  private toCoalescedOutcome(primary: ConversationOutcome, waiterRequestId: string): ConversationOutcome {
    if (primary.outcome === 'completed') {
      return {
        ...primary,
        requestId: waiterRequestId,
        coalesced: true,
      };
    }

    return {
      ...primary,
      requestId: waiterRequestId,
      coalesced: true,
    };
  }

  private recordTerminalCache(key: string, nowMs: number): void {
    this.purgeExpired(nowMs);
    if (this.terminalCache.has(key)) {
      this.terminalCache.delete(key);
    }
    while (this.terminalCache.size >= this.maxCompletedEntries) {
      const oldestKey = this.terminalCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.terminalCache.delete(oldestKey);
    }
    this.terminalCache.set(key, {
      expiresAtMs: nowMs + this.completedTtlMs,
    });
  }
}
