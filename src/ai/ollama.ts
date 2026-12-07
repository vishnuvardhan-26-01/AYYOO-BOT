import type { Logger } from '../utils/logger.js';

export interface OllamaSettings {
  readonly url: string;
  readonly model: string;
  readonly timeoutMs: number;
}

export type OllamaPriority = 'interactive' | 'autonomous' | 'health';

export interface OllamaQueueLimits {
  readonly maxConcurrency?: number;
  readonly maxInteractiveQueued?: number;
  readonly maxAutonomousQueued?: number;
  readonly maxTotalQueued?: number;
  readonly interactiveWaitDeadlineMs?: number;
  readonly autonomousWaitDeadlineMs?: number;
  readonly healthWaitDeadlineMs?: number;
}

export const OLLAMA_CHAT_DEFAULTS = {
  /** Keep think disabled so non-thinking Gemma models accept requests cleanly without HTTP 400. */
  think: false,
  keepAlive: '30m',
  numCtx: 2048,
} as const;

export const OLLAMA_QUEUE_DEFAULTS = {
  maxConcurrency: 1,
  maxInteractiveQueued: 4,
  maxAutonomousQueued: 2,
  maxTotalQueued: 6,
  interactiveWaitDeadlineMs: 25_000,
  autonomousWaitDeadlineMs: 12_000,
  healthWaitDeadlineMs: 25_000,
} as const;

const PRIORITY_RANK: Record<OllamaPriority, number> = {
  interactive: 1,
  autonomous: 2,
  health: 3,
};

export type OllamaHealth =
  | { readonly available: true; readonly version: string; readonly model: string; readonly modelPresent: boolean }
  | { readonly available: false; readonly model: string; readonly error: string; readonly busy?: boolean };

export interface OllamaHealthReport {
  readonly health: OllamaHealth;
  /** Never runs concurrent generations: every task executes through a single active slot. */
  readonly peakConcurrency: number;
}

export interface OllamaChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface OllamaChatOptions {
  readonly temperature?: number;
  readonly numPredict?: number;
  readonly numCtx?: number;
  readonly topP?: number;
  readonly repeatPenalty?: number;
}

export interface OllamaChatRequest {
  readonly messages: readonly OllamaChatMessage[];
  readonly format?: Readonly<Record<string, unknown>>;
  readonly options?: OllamaChatOptions;
}

export interface EnqueueOptions {
  readonly priority?: OllamaPriority;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly waitDeadlineMs?: number;
}

export interface OllamaChatTaskOptions {
  readonly priority?: Exclude<OllamaPriority, 'health'>;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly waitDeadlineMs?: number;
}

export type QueueSaturatedReason =
  | 'autonomous_shed_for_interactive'
  | 'autonomous_queue_full'
  | 'interactive_queue_full'
  | 'queue_full'
  | 'displaced_by_interactive'
  | 'queue_wait_timeout';

export type OllamaUnavailableReason =
  | 'connection_error'
  | 'model_missing'
  | 'http_error'
  | 'execution_timeout'
  | 'invalid_response';

export type OllamaChatResult =
  | {
      readonly ok: true;
      readonly outcome: 'ok';
      readonly content: string;
      readonly model: string;
      readonly latencyMs: number;
      readonly queueWaitMs: number;
      readonly evalCount?: number;
      readonly promptEvalCount?: number;
      readonly doneReason?: string;
    }
  | {
      readonly ok: false;
      readonly outcome: 'queue_saturated';
      readonly reason: QueueSaturatedReason;
      readonly error: string;
      readonly queueWaitMs: number;
    }
  | {
      readonly ok: false;
      readonly outcome: 'ollama_unavailable';
      readonly reason: OllamaUnavailableReason;
      readonly error: string;
      readonly queueWaitMs: number;
    }
  | {
      readonly ok: false;
      readonly outcome: 'aborted';
      readonly reason: 'emergency_stop' | 'caller_aborted';
      readonly error: string;
      readonly queueWaitMs: number;
    }
  | {
      readonly ok: false;
      readonly outcome: 'stale';
      readonly reason: 'stale_before_fetch';
      readonly error: string;
      readonly queueWaitMs: number;
    };

export interface OllamaQueueStats {
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly pendingCount: number;
  readonly waitingByPriority: Readonly<Record<OllamaPriority, number>>;
}

export class OllamaAbortedError extends Error {
  public readonly reason: 'emergency_stop' | 'caller_aborted';

  public constructor(
    message = 'Ollama request cancelled by emergency stop',
    reason: 'emergency_stop' | 'caller_aborted' = 'emergency_stop',
  ) {
    super(message);
    this.name = 'OllamaAbortedError';
    this.reason = reason;
  }
}

export class OllamaQueueSaturatedError extends Error {
  public readonly reason: QueueSaturatedReason;

  public constructor(reason: QueueSaturatedReason, message: string) {
    super(message);
    this.name = 'OllamaQueueSaturatedError';
    this.reason = reason;
  }
}

export class OllamaStaleTaskError extends Error {
  public constructor(message = 'Queued Ollama task became stale before execution') {
    super(message);
    this.name = 'OllamaStaleTaskError';
  }
}

interface HealthCacheEntry {
  readonly health: OllamaHealth;
  readonly checkedAt: number;
}

interface QueuedEntry {
  readonly seq: number;
  readonly priority: OllamaPriority;
  readonly rank: number;
  readonly ticketEpoch: number;
  readonly enqueuedAtMs: number;
  readonly deadlineAtMs: number;
  readonly callerSignal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly task: (signal: AbortSignal, queueWaitMs: number) => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  promise?: Promise<unknown>;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onCallerAbort?: () => void;
}

const DEFAULT_HEALTH_CACHE_TTL_MS = 30_000;

/**
 * The only place that talks to Ollama.
 *
 * Isolation & scheduling rules:
 *  - maxConcurrency = 1 so CPU inference never runs two generations concurrently
 *  - bounded priority queue: interactive (max 4) > autonomous (max 2) > health, global waiting cap 6
 *  - autonomous admission is shed when interactive work is waiting; interactive can displace oldest queued autonomous
 *  - queue-wait deadlines (25s interactive, 12s autonomous) separate from per-call execution timeoutMs
 *  - active generation is never preempted by new arrivals (only emergency stop, timeout, or caller abort)
 *  - stale-task validation runs immediately before dequeuing into HTTP fetch
 */
export class OllamaClient {
  private abortEpoch = 0;
  private nextSeq = 0;
  private activeCount = 0;
  private activeController: AbortController | null = null;
  private readonly activeControllers = new Set<AbortController>();
  private readonly waiting: QueuedEntry[] = [];
  private healthCache: HealthCacheEntry | null = null;
  private inflightCachedHealth: Promise<OllamaHealth> | null = null;

  private readonly maxConcurrency: number;
  private readonly maxInteractiveQueued: number;
  private readonly maxAutonomousQueued: number;
  private readonly maxTotalQueued: number;
  private readonly interactiveWaitDeadlineMs: number;
  private readonly autonomousWaitDeadlineMs: number;
  private readonly healthWaitDeadlineMs: number;

  public constructor(
    private readonly settings: OllamaSettings,
    private readonly logger?: Logger,
    queueLimits: OllamaQueueLimits = {},
  ) {
    this.maxConcurrency = queueLimits.maxConcurrency ?? OLLAMA_QUEUE_DEFAULTS.maxConcurrency;
    if (this.maxConcurrency !== 1) {
      throw new RangeError('OllamaClient enforces maxConcurrency = 1 for single-resident model isolation');
    }
    this.maxInteractiveQueued = queueLimits.maxInteractiveQueued ?? OLLAMA_QUEUE_DEFAULTS.maxInteractiveQueued;
    this.maxAutonomousQueued = queueLimits.maxAutonomousQueued ?? OLLAMA_QUEUE_DEFAULTS.maxAutonomousQueued;
    this.maxTotalQueued = queueLimits.maxTotalQueued ?? OLLAMA_QUEUE_DEFAULTS.maxTotalQueued;
    this.interactiveWaitDeadlineMs =
      queueLimits.interactiveWaitDeadlineMs ?? OLLAMA_QUEUE_DEFAULTS.interactiveWaitDeadlineMs;
    this.autonomousWaitDeadlineMs =
      queueLimits.autonomousWaitDeadlineMs ?? OLLAMA_QUEUE_DEFAULTS.autonomousWaitDeadlineMs;
    this.healthWaitDeadlineMs = queueLimits.healthWaitDeadlineMs ?? OLLAMA_QUEUE_DEFAULTS.healthWaitDeadlineMs;
  }

  public get model(): string {
    return this.settings.model;
  }

  public get pendingCount(): number {
    return this.activeCount + this.waiting.length;
  }

  public queueStats(): OllamaQueueStats {
    const waitingByPriority: Record<OllamaPriority, number> = {
      interactive: 0,
      autonomous: 0,
      health: 0,
    };
    for (const entry of this.waiting) {
      waitingByPriority[entry.priority] += 1;
    }
    return {
      activeCount: this.activeCount,
      waitingCount: this.waiting.length,
      pendingCount: this.pendingCount,
      waitingByPriority,
    };
  }

  /**
   * Immediately aborts any in-flight HTTP request and drains all pending queued tasks
   * so nothing queued executes after an emergency stop.
   */
  public abortAll(reason = 'emergency stop active'): number {
    this.abortEpoch += 1;
    this.healthCache = null;
    this.inflightCachedHealth = null;
    const abortedActive = this.activeControllers.size;
    const queuedAtAbort = this.waiting.length;

    const drained = this.waiting.splice(0, this.waiting.length);
    for (const entry of drained) {
      this.cleanupWaitingHooks(entry);
    }

    for (const controller of this.activeControllers) {
      controller.abort(new OllamaAbortedError(reason, 'emergency_stop'));
    }
    this.activeControllers.clear();
    this.activeController = null;

    for (const entry of drained) {
      if (!entry.settled) {
        // Callers commonly await active tasks or IPC calls before awaiting queued promises.
        entry.promise?.catch(() => undefined);
        entry.settled = true;
        entry.reject(new OllamaAbortedError(reason, 'emergency_stop'));
      }
    }

    if (abortedActive > 0 || queuedAtAbort > 0) {
      this.logger?.warn({ abortedActive, queued: queuedAtAbort, reason }, 'aborted Ollama queue and active requests');
    }

    return abortedActive;
  }

  /** Clears any cached health snapshot so the next check probes Ollama freshly (e.g., on emergency resume). */
  public clearHealthCache(): void {
    this.healthCache = null;
    this.inflightCachedHealth = null;
  }

  /** Cheap reachability + model-presence check. Safe to call at any time. */
  public async health(): Promise<OllamaHealth> {
    const startEpoch = this.abortEpoch;
    let result: OllamaHealth;
    try {
      const version = await this.enqueue((signal) => this.getJson('/api/version', signal), { priority: 'health' });
      if (!version.ok) {
        result = { available: false, model: this.settings.model, error: version.error };
      } else {
        const tags = await this.enqueue((signal) => this.getJson('/api/tags', signal), { priority: 'health' });
        if (!tags.ok) {
          result = { available: false, model: this.settings.model, error: tags.error };
        } else {
          const models = extractModelNames(tags.value);
          result = {
            available: true,
            version: extractVersion(version.value),
            model: this.settings.model,
            modelPresent: models.includes(this.settings.model),
          };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result =
        error instanceof OllamaQueueSaturatedError
          ? { available: false, model: this.settings.model, busy: true, error: message }
          : { available: false, model: this.settings.model, error: message };
    }

    // Do not cache failures caused by an emergency-stop abort so post-resume checks stay fresh.
    if (startEpoch === this.abortEpoch) {
      this.healthCache = { health: result, checkedAt: Date.now() };
    }
    return result;
  }

  /**
   * Non-crowding health lookup for public `/status`:
   *  - returns cached result only while within `ttlMs`
   *  - if the single-flight queue is currently busy and cache is cold or expired,
   *    returns `busy: true` without piling onto the inference queue
   *  - coalesces concurrent cache-miss refreshes into a single health() call
   */
  public async cachedHealth(ttlMs = DEFAULT_HEALTH_CACHE_TTL_MS): Promise<OllamaHealth> {
    const now = Date.now();
    if (this.healthCache && now - this.healthCache.checkedAt < ttlMs) {
      return this.healthCache.health;
    }

    if (this.inflightCachedHealth) {
      return this.inflightCachedHealth;
    }

    if (this.pendingCount > 0) {
      return {
        available: false,
        model: this.settings.model,
        busy: true,
        error: 'Ollama queue is busy; try again shortly',
      };
    }

    const probe = this.health().finally(() => {
      if (this.inflightCachedHealth === probe) {
        this.inflightCachedHealth = null;
      }
    });
    this.inflightCachedHealth = probe;

    return probe;
  }

  /**
   * Queues a task onto the bounded priority scheduler (`maxConcurrency = 1`).
   * Preserves Phase 2A callers passing no options (defaults to interactive FIFO) and throws
   * OllamaAbortedError / OllamaQueueSaturatedError / OllamaStaleTaskError on cancellation.
   */
  public enqueue<T>(
    task: (signal: AbortSignal) => Promise<T>,
    options: EnqueueOptions = {},
  ): Promise<T> {
    return this.enqueueInternal((signal) => task(signal), options);
  }

  /**
   * Executes a `POST /api/chat` generation with `think: false`, `keep_alive: "30m"`,
   * bounded priority queueing, pre-fetch stale validation, and structured error/saturation separation.
   */
  public async chat(request: OllamaChatRequest, options: OllamaChatTaskOptions = {}): Promise<OllamaChatResult> {
    const enqueueStartMs = Date.now();
    let capturedQueueWaitMs = 0;

    try {
      const result = await this.enqueueInternal<OllamaChatResult>(
        async (signal, queueWaitMs) => {
          capturedQueueWaitMs = queueWaitMs;
          return this.executeChatHttp(request, signal, options.signal, queueWaitMs);
        },
        options,
      );
      return result;
    } catch (error) {
      const waitMs = capturedQueueWaitMs > 0 ? capturedQueueWaitMs : Math.max(0, Date.now() - enqueueStartMs);

      if (error instanceof OllamaQueueSaturatedError) {
        return {
          ok: false,
          outcome: 'queue_saturated',
          reason: error.reason,
          error: error.message,
          queueWaitMs: waitMs,
        };
      }

      if (error instanceof OllamaStaleTaskError) {
        return {
          ok: false,
          outcome: 'stale',
          reason: 'stale_before_fetch',
          error: error.message,
          queueWaitMs: waitMs,
        };
      }

      if (error instanceof OllamaAbortedError) {
        return {
          ok: false,
          outcome: 'aborted',
          reason: error.reason,
          error: error.message,
          queueWaitMs: waitMs,
        };
      }

      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        outcome: 'ollama_unavailable',
        reason: 'connection_error',
        error: message,
        queueWaitMs: waitMs,
      };
    }
  }

  private enqueueInternal<T>(
    task: (signal: AbortSignal, queueWaitMs: number) => Promise<T>,
    options: EnqueueOptions = {},
  ): Promise<T> {
    const priority: OllamaPriority = options.priority ?? 'interactive';

    if (options.signal?.aborted) {
      return Promise.reject(new OllamaAbortedError('Ollama request aborted by caller signal', 'caller_aborted'));
    }

    if (options.isStale?.()) {
      return Promise.reject(new OllamaStaleTaskError());
    }

    // Idle fast-path: run immediately on the sole active execution slot without touching wait queues.
    if (this.activeCount < this.maxConcurrency && this.waiting.length === 0) {
      const startEpoch = this.abortEpoch;
      return this.runActiveTask(startEpoch, 0, options.signal, task);
    }

    const admissionError = this.admitIntoWaitQueue(priority);
    if (admissionError) {
      return Promise.reject(admissionError);
    }

    const nowMs = Date.now();
    const waitDeadlineMs = options.waitDeadlineMs ?? this.defaultWaitDeadline(priority);
    const deadlineAtMs = nowMs + Math.max(1, waitDeadlineMs);
    const seq = this.nextSeq;
    this.nextSeq += 1;

    let entryRef!: QueuedEntry;
    const queuedPromise = new Promise<T>((resolve, reject) => {
      const entry: QueuedEntry = {
        seq,
        priority,
        rank: PRIORITY_RANK[priority],
        ticketEpoch: this.abortEpoch,
        enqueuedAtMs: nowMs,
        deadlineAtMs,
        ...(options.signal ? { callerSignal: options.signal } : {}),
        ...(options.isStale ? { isStale: options.isStale } : {}),
        task: task as (signal: AbortSignal, queueWaitMs: number) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        settled: false,
      };
      entryRef = entry;

      const timeoutMs = Math.max(1, deadlineAtMs - nowMs);
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        this.removeWaitingEntry(entry);
        entry.promise?.catch(() => undefined);
        entry.settled = true;
        entry.reject(
          new OllamaQueueSaturatedError(
            'queue_wait_timeout',
            `Queued ${priority} task exceeded ${waitDeadlineMs}ms wait deadline`,
          ),
        );
      }, timeoutMs);
      entry.timer.unref?.();

      if (options.signal) {
        const onAbort = () => {
          if (entry.settled) return;
          this.removeWaitingEntry(entry);
          entry.promise?.catch(() => undefined);
          entry.settled = true;
          entry.reject(new OllamaAbortedError('Ollama request aborted while queued', 'caller_aborted'));
        };
        entry.onCallerAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.insertByPriorityFifo(entry);
    });
    entryRef.promise = queuedPromise;
    return queuedPromise;
  }

  private admitIntoWaitQueue(priority: OllamaPriority): OllamaQueueSaturatedError | null {
    const counts = this.countWaitingByPriority();

    if (priority === 'autonomous') {
      if (counts.interactive > 0) {
        return new OllamaQueueSaturatedError(
          'autonomous_shed_for_interactive',
          'Autonomous Ollama task rejected because interactive work is waiting',
        );
      }
      if (counts.autonomous >= this.maxAutonomousQueued) {
        return new OllamaQueueSaturatedError(
          'autonomous_queue_full',
          `Autonomous queue full (${this.maxAutonomousQueued} waiting)`,
        );
      }
      if (this.waiting.length >= this.maxTotalQueued) {
        return new OllamaQueueSaturatedError(
          'queue_full',
          `Global Ollama queue full (${this.maxTotalQueued} waiting)`,
        );
      }
      return null;
    }

    if (priority === 'interactive') {
      if (counts.interactive >= this.maxInteractiveQueued) {
        return new OllamaQueueSaturatedError(
          'interactive_queue_full',
          `Interactive queue full (${this.maxInteractiveQueued} waiting)`,
        );
      }
      if (this.waiting.length >= this.maxTotalQueued) {
        const displaced = this.displaceOldestAutonomous();
        if (!displaced) {
          return new OllamaQueueSaturatedError(
            'queue_full',
            `Global Ollama queue full (${this.maxTotalQueued} waiting)`,
          );
        }
      }
      return null;
    }

    // Health probes do not displace user/autonomous work and bow to global queue saturation.
    if (this.waiting.length >= this.maxTotalQueued) {
      return new OllamaQueueSaturatedError(
        'queue_full',
        `Global Ollama queue full (${this.maxTotalQueued} waiting)`,
      );
    }
    return null;
  }

  private displaceOldestAutonomous(): boolean {
    let oldestIdx = -1;
    for (let i = 0; i < this.waiting.length; i += 1) {
      const candidate = this.waiting[i];
      if (!candidate || candidate.priority !== 'autonomous') continue;
      const existing = oldestIdx >= 0 ? this.waiting[oldestIdx] : undefined;
      if (!existing || candidate.seq < existing.seq) {
        oldestIdx = i;
      }
    }

    if (oldestIdx < 0) return false;

    const [removed] = this.waiting.splice(oldestIdx, 1);
    if (!removed) return false;

    this.cleanupWaitingHooks(removed);
    if (!removed.settled) {
      removed.promise?.catch(() => undefined);
      removed.settled = true;
      removed.reject(
        new OllamaQueueSaturatedError(
          'displaced_by_interactive',
          'Queued autonomous task displaced by higher-priority interactive request',
        ),
      );
    }
    return true;
  }

  private insertByPriorityFifo(entry: QueuedEntry): void {
    let insertAt = this.waiting.length;
    for (let i = 0; i < this.waiting.length; i += 1) {
      const current = this.waiting[i];
      if (!current) continue;
      if (entry.rank < current.rank || (entry.rank === current.rank && entry.seq < current.seq)) {
        insertAt = i;
        break;
      }
    }
    this.waiting.splice(insertAt, 0, entry);
  }

  private countWaitingByPriority(): Record<OllamaPriority, number> {
    const counts: Record<OllamaPriority, number> = {
      interactive: 0,
      autonomous: 0,
      health: 0,
    };
    for (const entry of this.waiting) {
      counts[entry.priority] += 1;
    }
    return counts;
  }

  private defaultWaitDeadline(priority: OllamaPriority): number {
    switch (priority) {
      case 'interactive':
        return this.interactiveWaitDeadlineMs;
      case 'autonomous':
        return this.autonomousWaitDeadlineMs;
      case 'health':
        return this.healthWaitDeadlineMs;
    }
  }

  private removeWaitingEntry(entry: QueuedEntry): void {
    const index = this.waiting.indexOf(entry);
    if (index >= 0) {
      this.waiting.splice(index, 1);
    }
    this.cleanupWaitingHooks(entry);
  }

  private cleanupWaitingHooks(entry: QueuedEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.callerSignal && entry.onCallerAbort) {
      entry.callerSignal.removeEventListener('abort', entry.onCallerAbort);
      entry.onCallerAbort = undefined;
    }
  }

  private async runActiveTask<T>(
    ticketEpoch: number,
    queueWaitMs: number,
    callerSignal: AbortSignal | undefined,
    task: (signal: AbortSignal, queueWaitMs: number) => Promise<T>,
  ): Promise<T> {
    if (ticketEpoch !== this.abortEpoch) {
      throw new OllamaAbortedError();
    }

    this.activeCount += 1;
    const controller = new AbortController();
    this.activeController = controller;
    this.activeControllers.add(controller);

    const onCallerAbort = () => {
      controller.abort(new OllamaAbortedError('Ollama request aborted by caller signal', 'caller_aborted'));
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        onCallerAbort();
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    try {
      return await task(controller.signal, queueWaitMs);
    } finally {
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
      this.activeControllers.delete(controller);
      if (this.activeController === controller) {
        this.activeController = null;
      }
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.drainNext();
    }
  }

  private drainNext(): void {
    while (this.activeCount < this.maxConcurrency && this.waiting.length > 0) {
      const next = this.waiting.shift();
      if (!next) continue;

      this.cleanupWaitingHooks(next);
      if (next.settled) continue;

      const nowMs = Date.now();
      const queueWaitMs = Math.max(0, nowMs - next.enqueuedAtMs);

      if (next.ticketEpoch !== this.abortEpoch) {
        next.settled = true;
        next.reject(new OllamaAbortedError());
        continue;
      }

      if (nowMs > next.deadlineAtMs) {
        next.settled = true;
        next.reject(
          new OllamaQueueSaturatedError('queue_wait_timeout', `Queued ${next.priority} task expired in wait queue`),
        );
        continue;
      }

      if (next.callerSignal?.aborted) {
        next.settled = true;
        next.reject(new OllamaAbortedError('Ollama request aborted by caller signal', 'caller_aborted'));
        continue;
      }

      // Mandatory stale-task validation right before firing HTTP fetch.
      if (next.isStale?.()) {
        next.settled = true;
        next.reject(new OllamaStaleTaskError());
        continue;
      }

      next.settled = true;
      void this.runActiveTask(next.ticketEpoch, queueWaitMs, next.callerSignal, next.task).then(
        next.resolve,
        next.reject,
      );
      return;
    }
  }

  private async executeChatHttp(
    request: OllamaChatRequest,
    queueSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
    queueWaitMs: number,
  ): Promise<OllamaChatResult> {
    const startEpoch = this.abortEpoch;
    const execStartMs = Date.now();
    const timeoutSignal = AbortSignal.timeout(this.settings.timeoutMs);
    const combinedSignal = AbortSignal.any([timeoutSignal, queueSignal]);

    const bodyPayload: Record<string, unknown> = {
      model: this.settings.model,
      messages: request.messages,
      stream: false,
      think: OLLAMA_CHAT_DEFAULTS.think,
      keep_alive: OLLAMA_CHAT_DEFAULTS.keepAlive,
      options: {
        num_ctx: request.options?.numCtx ?? OLLAMA_CHAT_DEFAULTS.numCtx,
        ...(request.options?.temperature !== undefined ? { temperature: request.options.temperature } : {}),
        ...(request.options?.numPredict !== undefined ? { num_predict: request.options.numPredict } : {}),
        ...(request.options?.topP !== undefined ? { top_p: request.options.topP } : {}),
        ...(request.options?.repeatPenalty !== undefined ? { repeat_penalty: request.options.repeatPenalty } : {}),
      },
    };
    if (request.format !== undefined) {
      bodyPayload.format = request.format;
    }

    try {
      const response = await fetch(`${this.settings.url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
        signal: combinedSignal,
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        const lowerBody = errBody.toLowerCase();
        const isMissingModel = response.status === 404 || (lowerBody.includes('model') && lowerBody.includes('not found'));
        return {
          ok: false,
          outcome: 'ollama_unavailable',
          reason: isMissingModel ? 'model_missing' : 'http_error',
          error: `Ollama /api/chat responded ${response.status} ${response.statusText}`.trim(),
          queueWaitMs,
        };
      }

      const payload = (await response.json()) as unknown;
      const parsed = extractChatResponse(payload);
      if (parsed === null) {
        return {
          ok: false,
          outcome: 'ollama_unavailable',
          reason: 'invalid_response',
          error: 'Ollama /api/chat returned malformed JSON or missing message.content',
          queueWaitMs,
        };
      }

      return {
        ok: true,
        outcome: 'ok',
        content: parsed.content,
        model: this.settings.model,
        latencyMs: Math.max(0, Date.now() - execStartMs),
        queueWaitMs,
        ...(parsed.evalCount !== undefined ? { evalCount: parsed.evalCount } : {}),
        ...(parsed.promptEvalCount !== undefined ? { promptEvalCount: parsed.promptEvalCount } : {}),
        ...(parsed.doneReason !== undefined ? { doneReason: parsed.doneReason } : {}),
      };
    } catch (error) {
      if (startEpoch !== this.abortEpoch) {
        return {
          ok: false,
          outcome: 'aborted',
          reason: 'emergency_stop',
          error: 'Ollama generation cancelled by emergency stop',
          queueWaitMs,
        };
      }

      if (callerSignal?.aborted || (queueSignal.aborted && queueSignal.reason instanceof OllamaAbortedError)) {
        const abortReason =
          queueSignal.reason instanceof OllamaAbortedError ? queueSignal.reason.reason : 'caller_aborted';
        return {
          ok: false,
          outcome: 'aborted',
          reason: abortReason,
          error: error instanceof Error ? error.message : 'Ollama generation aborted',
          queueWaitMs,
        };
      }

      if (timeoutSignal.aborted) {
        return {
          ok: false,
          outcome: 'ollama_unavailable',
          reason: 'execution_timeout',
          error: `Ollama /api/chat timed out after ${this.settings.timeoutMs}ms`,
          queueWaitMs,
        };
      }

      const message = error instanceof Error ? error.message : String(error);
      this.logger?.debug({ url: this.settings.url, err: error }, 'Ollama /api/chat request failed');
      return {
        ok: false,
        outcome: 'ollama_unavailable',
        reason: 'connection_error',
        error: `Ollama unreachable at ${this.settings.url}: ${message}`,
        queueWaitMs,
      };
    }
  }

  private async getJson(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
    const url = `${this.settings.url}${path}`;
    const timeoutSignal = AbortSignal.timeout(this.settings.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

    try {
      const response = await fetch(url, { signal: combinedSignal });

      if (!response.ok) {
        return { ok: false, error: `Ollama responded ${response.status} ${response.statusText} for ${path}` };
      }

      return { ok: true, value: (await response.json()) as unknown };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.debug({ url, err: error }, 'Ollama request failed');
      if (error instanceof OllamaAbortedError || combinedSignal.aborted) {
        return { ok: false, error: `Ollama unreachable or aborted at ${this.settings.url}: ${message}` };
      }
      return { ok: false, error: `Ollama unreachable at ${this.settings.url}: ${message}` };
    }
  }
}

function extractChatResponse(
  payload: unknown,
): {
  readonly content: string;
  readonly evalCount?: number;
  readonly promptEvalCount?: number;
  readonly doneReason?: string;
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const message = obj.message;
  if (!message || typeof message !== 'object') return null;
  const content = (message as Record<string, unknown>).content;
  if (typeof content !== 'string') return null;

  const evalCount = typeof obj.eval_count === 'number' ? obj.eval_count : undefined;
  const promptEvalCount = typeof obj.prompt_eval_count === 'number' ? obj.prompt_eval_count : undefined;
  const doneReason = typeof obj.done_reason === 'string' ? obj.done_reason : undefined;

  return {
    content,
    ...(evalCount !== undefined ? { evalCount } : {}),
    ...(promptEvalCount !== undefined ? { promptEvalCount } : {}),
    ...(doneReason !== undefined ? { doneReason } : {}),
  };
}

function extractVersion(payload: unknown): string {
  if (payload && typeof payload === 'object' && 'version' in payload) {
    const version = (payload as { version?: unknown }).version;
    if (typeof version === 'string') return version;
  }
  return 'unknown';
}

function extractModelNames(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || !('models' in payload)) return [];
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];

  return models.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const name = (entry as { name?: unknown; model?: unknown }).name ?? (entry as { model?: unknown }).model;
    return typeof name === 'string' ? [name] : [];
  });
}
