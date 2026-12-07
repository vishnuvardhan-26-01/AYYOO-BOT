import type {
  ConversationOutcomeKind,
  ConversationPriority,
  ConversationRequestType,
} from './types.js';

export const ACTIVE_LIFECYCLE_STATES = [
  'RECEIVED',
  'VALIDATING',
  'POLICY_CHECKING',
  'CONTEXT_READY',
  'GENERATING',
  'VALIDATING_RESPONSE',
] as const;
export type RequestActiveState = (typeof ACTIVE_LIFECYCLE_STATES)[number];

export const TERMINAL_LIFECYCLE_STATES = [
  'COMPLETED',
  'REJECTED',
  'SUPPRESSED',
  'CANCELLED',
  'STALE',
  'QUEUE_SATURATED',
  'OLLAMA_UNAVAILABLE',
  'VALIDATION_FAILED',
  'FAILED',
] as const;
export type RequestTerminalState = (typeof TERMINAL_LIFECYCLE_STATES)[number];

export type RequestLifecycleState = RequestActiveState | RequestTerminalState;

const TERMINAL_STATE_SET = new Set<string>(TERMINAL_LIFECYCLE_STATES);

const ALLOWED_ACTIVE_TRANSITIONS: Record<RequestActiveState, ReadonlySet<RequestActiveState>> = {
  RECEIVED: new Set(['VALIDATING']),
  VALIDATING: new Set(['POLICY_CHECKING', 'CONTEXT_READY']),
  POLICY_CHECKING: new Set(['CONTEXT_READY']),
  CONTEXT_READY: new Set(['GENERATING']),
  GENERATING: new Set(['VALIDATING_RESPONSE']),
  VALIDATING_RESPONSE: new Set(),
};

const STATES_ALLOWING_COMPLETED = new Set<RequestActiveState>([
  'CONTEXT_READY',
  'GENERATING',
  'VALIDATING_RESPONSE',
]);

const OUTCOME_TO_TERMINAL_STATE: Record<ConversationOutcomeKind, RequestTerminalState> = {
  completed: 'COMPLETED',
  rejected: 'REJECTED',
  suppressed: 'SUPPRESSED',
  cancelled: 'CANCELLED',
  stale: 'STALE',
  queue_saturated: 'QUEUE_SATURATED',
  ollama_unavailable: 'OLLAMA_UNAVAILABLE',
  validation_failed: 'VALIDATION_FAILED',
  failed: 'FAILED',
};

export interface LifecycleStateTransition {
  readonly state: RequestLifecycleState;
  readonly atMs: number;
  readonly reason?: string;
}

export interface LifecycleRecordSnapshot {
  readonly requestId: string;
  readonly eventId: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly requestType: ConversationRequestType;
  readonly priority: ConversationPriority;
  readonly state: RequestLifecycleState;
  readonly terminal: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
  readonly terminalReason: string | null;
  readonly history: readonly LifecycleStateTransition[];
}

export interface BeginRequestInput {
  readonly requestId: string;
  readonly eventId: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly requestType: ConversationRequestType;
  readonly priority: ConversationPriority;
  readonly nowMs?: number;
}

export type TransitionResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly previousState: RequestActiveState;
      readonly state: RequestLifecycleState;
    }
  | {
      readonly ok: false;
      readonly requestId: string;
      readonly reason: 'not_found' | 'already_terminal' | 'invalid_transition';
      readonly currentState?: RequestLifecycleState;
    };

export type CleanupCallback = () => void | Promise<void>;

export interface CleanupExecutionResult {
  readonly ran: boolean;
  readonly callbackCount: number;
  readonly errors: readonly unknown[];
}

interface InternalLifecycleRecord {
  readonly requestId: string;
  readonly eventId: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly requestType: ConversationRequestType;
  readonly priority: ConversationPriority;
  state: RequestLifecycleState;
  readonly createdAtMs: number;
  updatedAtMs: number;
  completedAtMs: number | null;
  terminalReason: string | null;
  readonly history: LifecycleStateTransition[];
  readonly cleanups: CleanupCallback[];
  cleanupPromise: Promise<CleanupExecutionResult> | null;
}

function assertNonEmptyId(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertTimestamp(ms: number, label: string): number {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`${label} must be a non-negative finite millisecond timestamp`);
  }
  return Math.trunc(ms);
}

export function isTerminalLifecycleState(state: string): state is RequestTerminalState {
  return TERMINAL_STATE_SET.has(state);
}

export function toLifecycleTerminalState(kind: ConversationOutcomeKind): RequestTerminalState {
  return OUTCOME_TO_TERMINAL_STATE[kind];
}

/**
 * Manages monotonic per-request lifecycle states and single-shot resource cleanup without
 * persisting raw message content or user text. Terminal states are strictly irreversible.
 */
export class RequestLifecycleManager {
  private readonly records = new Map<string, InternalLifecycleRecord>();
  private readonly now: () => number;

  public constructor(options: { readonly now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  public size(): number {
    return this.records.size;
  }

  public activeCount(): number {
    let active = 0;
    for (const record of this.records.values()) {
      if (!isTerminalLifecycleState(record.state)) {
        active += 1;
      }
    }
    return active;
  }

  public listActiveRequestIds(): readonly string[] {
    const ids: string[] = [];
    for (const record of this.records.values()) {
      if (!isTerminalLifecycleState(record.state)) {
        ids.push(record.requestId);
      }
    }
    return ids;
  }

  public begin(input: BeginRequestInput): LifecycleRecordSnapshot {
    const requestId = assertNonEmptyId(input.requestId, 'requestId');
    const eventId = assertNonEmptyId(input.eventId, 'eventId');
    const guildId = assertNonEmptyId(input.guildId, 'guildId');
    const channelId = assertNonEmptyId(input.channelId, 'channelId');
    const nowMs = assertTimestamp(input.nowMs ?? this.now(), 'nowMs');

    if (this.records.has(requestId)) {
      throw new RangeError(`Lifecycle record already exists for requestId ${requestId}`);
    }

    const record: InternalLifecycleRecord = {
      requestId,
      eventId,
      guildId,
      channelId,
      requestType: input.requestType,
      priority: input.priority,
      state: 'RECEIVED',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      completedAtMs: null,
      terminalReason: null,
      history: [{ state: 'RECEIVED', atMs: nowMs }],
      cleanups: [],
      cleanupPromise: null,
    };

    this.records.set(requestId, record);
    return this.toSnapshot(record);
  }

  public get(requestId: string): LifecycleRecordSnapshot | null {
    const record = this.records.get(requestId);
    return record ? this.toSnapshot(record) : null;
  }

  public transition(
    requestId: string,
    nextState: RequestActiveState,
    options: { readonly nowMs?: number; readonly reason?: string } = {},
  ): TransitionResult {
    const record = this.records.get(requestId);
    if (!record) {
      return { ok: false, requestId, reason: 'not_found' };
    }

    if (isTerminalLifecycleState(record.state)) {
      return { ok: false, requestId, reason: 'already_terminal', currentState: record.state };
    }

    const previousState = record.state;
    const allowedNext = ALLOWED_ACTIVE_TRANSITIONS[previousState];
    if (!allowedNext.has(nextState)) {
      return { ok: false, requestId, reason: 'invalid_transition', currentState: previousState };
    }

    const nowMs = assertTimestamp(options.nowMs ?? this.now(), 'nowMs');
    record.state = nextState;
    record.updatedAtMs = nowMs;
    record.history.push({
      state: nextState,
      atMs: nowMs,
      ...(options.reason ? { reason: options.reason } : {}),
    });

    return { ok: true, requestId, previousState, state: nextState };
  }

  public finish(
    requestId: string,
    terminalState: RequestTerminalState | ConversationOutcomeKind,
    options: { readonly nowMs?: number; readonly reason?: string } = {},
  ): TransitionResult {
    const record = this.records.get(requestId);
    if (!record) {
      return { ok: false, requestId, reason: 'not_found' };
    }

    if (isTerminalLifecycleState(record.state)) {
      return { ok: false, requestId, reason: 'already_terminal', currentState: record.state };
    }

    const resolvedTerminal: RequestTerminalState = isTerminalLifecycleState(terminalState)
      ? terminalState
      : toLifecycleTerminalState(terminalState);

    const previousState = record.state;
    if (resolvedTerminal === 'COMPLETED' && !STATES_ALLOWING_COMPLETED.has(previousState)) {
      return { ok: false, requestId, reason: 'invalid_transition', currentState: previousState };
    }

    const nowMs = assertTimestamp(options.nowMs ?? this.now(), 'nowMs');
    record.state = resolvedTerminal;
    record.updatedAtMs = nowMs;
    record.completedAtMs = nowMs;
    record.terminalReason = options.reason ?? null;
    record.history.push({
      state: resolvedTerminal,
      atMs: nowMs,
      ...(options.reason ? { reason: options.reason } : {}),
    });

    return { ok: true, requestId, previousState, state: resolvedTerminal };
  }

  /**
   * Registers a cleanup hook while the request is active and not yet released.
   * Terminal or already-released records reject late cleanup registration cleanly.
   */
  public registerCleanup(requestId: string, cleanup: CleanupCallback): boolean {
    const record = this.records.get(requestId);
    if (!record) return false;
    if (isTerminalLifecycleState(record.state) || record.cleanupPromise !== null) return false;
    record.cleanups.push(cleanup);
    return true;
  }

  /**
   * Executes registered cleanups at most once (latest registered first / LIFO), isolating errors so every
   * hook runs. If called prematurely while a request is still active, atomically finalizes it to
   * `FAILED` (`released_before_finish`) so retained or evicted records never remain active without cleanups.
   */
  public async release(
    requestId: string,
    options: { readonly retainRecord?: boolean; readonly nowMs?: number } = {},
  ): Promise<CleanupExecutionResult> {
    const record = this.records.get(requestId);
    if (!record) {
      return { ran: false, callbackCount: 0, errors: [] };
    }

    if (!isTerminalLifecycleState(record.state)) {
      const nowMs = assertTimestamp(options.nowMs ?? this.now(), 'nowMs');
      const reason = 'released_before_finish';
      record.state = 'FAILED';
      record.updatedAtMs = nowMs;
      record.completedAtMs = nowMs;
      record.terminalReason = reason;
      record.history.push({ state: 'FAILED', atMs: nowMs, reason });
    }

    if (record.cleanupPromise === null) {
      const callbacks = [...record.cleanups].reverse();
      record.cleanups.length = 0;

      record.cleanupPromise = (async (): Promise<CleanupExecutionResult> => {
        const errors: unknown[] = [];
        for (const fn of callbacks) {
          try {
            await fn();
          } catch (error) {
            errors.push(error);
          }
        }
        return {
          ran: true,
          callbackCount: callbacks.length,
          errors,
        };
      })();
    }

    const result = await record.cleanupPromise;
    if (!options.retainRecord) {
      this.records.delete(requestId);
    }
    return result;
  }

  public forget(requestId: string): boolean {
    const record = this.records.get(requestId);
    if (!record || !isTerminalLifecycleState(record.state)) {
      return false;
    }
    return this.records.delete(requestId);
  }

  private toSnapshot(record: InternalLifecycleRecord): LifecycleRecordSnapshot {
    return {
      requestId: record.requestId,
      eventId: record.eventId,
      guildId: record.guildId,
      channelId: record.channelId,
      requestType: record.requestType,
      priority: record.priority,
      state: record.state,
      terminal: isTerminalLifecycleState(record.state),
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs,
      completedAtMs: record.completedAtMs,
      terminalReason: record.terminalReason,
      history: [...record.history],
    };
  }
}
