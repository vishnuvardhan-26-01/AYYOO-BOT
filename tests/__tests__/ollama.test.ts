import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OLLAMA_CHAT_DEFAULTS,
  OLLAMA_QUEUE_DEFAULTS,
  OllamaClient,
  OllamaQueueSaturatedError,
  OllamaStaleTaskError,
} from '../../src/ai/ollama.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';

interface FakeResponse {
  ok: boolean;
  status?: number;
  statusText?: string;
  body?: unknown;
  error?: string;
}

type FakeStep = FakeResponse | (() => Promise<FakeResponse>);

function makeFetch(sequence: FakeStep[]): typeof globalThis.fetch {
  let index = 0;

  const handler = async (): Promise<Response> => {
    const step = sequence[index % sequence.length];
    index += 1;

    if (!step) {
      return new Response('no fake response configured', { status: 500 });
    }

    const fake = typeof step === 'function' ? await step() : step;

    if (!fake.ok) {
      if (fake.error === 'abort') {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }

      return new Response(fake.error ?? 'error', {
        status: fake.status ?? 500,
        statusText: fake.statusText ?? 'Internal Server Error',
      });
    }

    return new Response(JSON.stringify(fake.body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  return (() => handler()) as unknown as typeof globalThis.fetch;
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createClient(fetchOverride: typeof globalThis.fetch): OllamaClient {
  globalThis.fetch = fetchOverride;
  return new OllamaClient(
    { url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 10 },
    undefined,
  );
}

describe('OllamaClient.health', () => {
  it('reports reachable with the model present when both endpoints respond', async () => {
    const client = createClient(
      makeFetch([
        { ok: true, body: { version: '0.40.13' } },
        { ok: true, body: { models: [{ name: 'qwen3:4b' }, { name: 'gemma3:4b' }] } },
      ]),
    );

    expect(await client.health()).toEqual({
      available: true,
      version: '0.40.13',
      model: 'qwen3:4b',
      modelPresent: true,
    });
  });

  it('reports the configured model missing when it is not pulled', async () => {
    const client = createClient(
      makeFetch([
        { ok: true, body: { version: '0.40.13' } },
        { ok: true, body: { models: [{ name: 'gemma3:4b' }] } },
      ]),
    );

    const health = await client.health();

    expect(health.available).toBe(true);
    expect(health.available && health.modelPresent).toBe(false);
  });

  it('reports unavailable when /api/version answers non-200', async () => {
    const client = createClient(
      makeFetch([
        { ok: false, error: 'Nope', status: 500, statusText: 'Internal Server Error' },
        { ok: true, body: { version: '0.40.13' } },
      ]),
    );

    const health = await client.health();

    expect(health.available).toBe(false);
    expect(health.available === false && health.error).toContain('500');
  });

  it('reports unavailable when /api/tags answers non-200', async () => {
    const client = createClient(
      makeFetch([
        { ok: true, body: { version: '0.40.13' } },
        { ok: false, error: 'Internal Server Error', status: 500 },
      ]),
    );

    expect((await client.health()).available).toBe(false);
  });

  it('reports unavailable on a network error and never throws', async () => {
    const client = createClient(
      makeFetch([
        () => Promise.reject(new Error('connect ECONNREFUSED')),
        { ok: true, body: { version: '0.40.13' } },
      ]),
    );

    const health = await client.health();

    expect(health.available).toBe(false);
    expect(health.available === false && health.error).toContain('unreachable');
  });

  it('reports unavailable on an abort/timeout', async () => {
    const client = createClient(
      makeFetch([
        { ok: false, error: 'abort' },
        { ok: false, error: 'abort' },
      ]),
    );

    const health = await client.health();

    expect(health.available).toBe(false);
    expect(health.available === false && health.error).toContain('unreachable');
  });

  it('stays non-throwing when both endpoints are down', async () => {
    const client = createClient(
      makeFetch([
        { ok: false, error: 'Nope' },
        { ok: false, error: 'Nope' },
      ]),
    );

    await expect(client.health()).resolves.toMatchObject({ available: false });
  });

  it('serializes requests so two health checks never run concurrently', async () => {
    let current = 0;
    let peak = 0;

    const track = async (body: unknown): Promise<FakeResponse> => {
      current += 1;
      peak = Math.max(peak, current);
      await new Promise((resolve) => setTimeout(resolve, 10));
      current -= 1;
      return { ok: true, body };
    };

    const client = createClient(
      makeFetch([
        () => track({ version: '0.40.13' }),
        () => track({ models: [{ name: 'qwen3:4b' }] }),
      ]),
    );

    const [first, second] = await Promise.allSettled([client.health(), client.health()]);

    expect(peak).toBe(1);
    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('fulfilled');
  });

  it('abortAll() aborts active requests and cancels pending queued work', async () => {
    let secondStarted = false;

    globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }) as unknown as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });
    const first = client.health();
    const second = client.enqueue(async () => {
      secondStarted = true;
      return 'should-not-run';
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    const t0 = Date.now();
    client.abortAll('emergency stop test');

    const firstResult = await first;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(firstResult.available).toBe(false);
    await expect(second).rejects.toThrow(/emergency stop/i);
    expect(secondStarted).toBe(false);
  });

  it('cachedHealth() returns cached status, coalesces refreshes, and avoids queueing behind busy inference', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchCalls % 2 === 1) {
        return new Response(JSON.stringify({ version: '0.40.13' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 1_000 });

    const [a, b, c] = await Promise.all([client.cachedHealth(10_000), client.cachedHealth(10_000), client.cachedHealth(10_000)]);
    expect(a.available).toBe(true);
    expect(b.available).toBe(true);
    expect(c.available).toBe(true);
    expect(fetchCalls).toBe(2);

    // Subsequent call within TTL uses cache with 0 additional fetches.
    await client.cachedHealth(10_000);
    expect(fetchCalls).toBe(2);

    // While queue is busy with a slow task: valid TTL still uses cache, whereas expired TTL returns busy without returning stale cache or queueing.
    let releaseSlow!: () => void;
    const slowTask = client.enqueue(
      () =>
        new Promise<void>((resolve) => {
          releaseSlow = resolve;
        }),
    );

    const withinTtlBusy = await client.cachedHealth(10_000);
    expect(withinTtlBusy.available).toBe(true);
    expect(fetchCalls).toBe(2);

    const t0 = Date.now();
    const expiredWhileBusy = await client.cachedHealth(0);
    expect(Date.now() - t0).toBeLessThan(100);
    expect(expiredWhileBusy).toEqual({
      available: false,
      model: 'qwen3:4b',
      busy: true,
      error: 'Ollama queue is busy; try again shortly',
    });
    expect(fetchCalls).toBe(2);

    releaseSlow();
    await slowTask;
  });

  it('cachedHealth() returns busy fallback immediately on a cold cache when queue is occupied', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ version: '0.40.13' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 1_000 });

    let releaseBusy!: () => void;
    const busyTask = client.enqueue(
      () =>
        new Promise<void>((resolve) => {
          releaseBusy = resolve;
        }),
    );

    const t0 = Date.now();
    const coldBusy = await client.cachedHealth();
    expect(Date.now() - t0).toBeLessThan(100);
    expect(fetchCalls).toBe(0);
    expect(coldBusy).toEqual({
      available: false,
      model: 'qwen3:4b',
      busy: true,
      error: 'Ollama queue is busy; try again shortly',
    });

    releaseBusy();
    await busyTask;
  });

  it('does not cache emergency-stop aborts as Offline and runs a fresh probe immediately after resume', async () => {
    const db = openDatabase({ path: ':memory:' });
    const emergencyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), { db });
    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });

    emergencyStop.onHalt(() => {
      client.abortAll('emergency stop active');
    });
    emergencyStop.onResume(() => {
      client.clearHealthCache();
    });

    let allowSuccess = false;
    let fetchCalls = 0;
    globalThis.fetch = ((url: Parameters<typeof globalThis.fetch>[0], init?: { signal?: AbortSignal }) => {
      fetchCalls += 1;
      if (!allowSuccess) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      if (String(url).endsWith('/api/version')) {
        return Promise.resolve(
          new Response(JSON.stringify({ version: '0.40.13' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as typeof globalThis.fetch;

    try {
      const inflight = client.cachedHealth(30_000);
      await new Promise((resolve) => setTimeout(resolve, 10));

      emergencyStop.activate('owner1', 'abort test', null, 'dm', 'owner');
      const abortedResult = await inflight;
      expect(abortedResult.available).toBe(false);

      allowSuccess = true;
      const req = emergencyStop.requestResume('owner1', 'dm');
      expect(req.ok).toBe(true);
      if (!req.ok) return;
      const res = emergencyStop.confirmResume('owner1', req.challenge.code, 'dm', null, 'owner');
      expect(res.ok).toBe(true);

      const postResume = await client.cachedHealth(30_000);
      expect(postResume).toEqual({
        available: true,
        version: '0.40.13',
        model: 'qwen3:4b',
        modelPresent: true,
      });
      expect(fetchCalls).toBe(3); // 1 aborted /api/version + fresh /api/version + /api/tags
    } finally {
      closeDatabase(db);
    }
  });
});

describe('Phase 2B M2 — Priority Queue & /api/chat', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends POST /api/chat with think:false, keep_alive:"30m", num_ctx:2048 and parses token telemetry', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    globalThis.fetch = (async (url: Parameters<typeof globalThis.fetch>[0], init?: { body?: unknown }) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          message: { role: 'assistant', content: 'Ayyoo, entha cope ra idhi?' },
          done_reason: 'stop',
          eval_count: 14,
          prompt_eval_count: 82,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });
    const result = await client.chat({
      messages: [
        { role: 'system', content: 'You are AYYOO.' },
        { role: 'user', content: 'bro I almost won' },
      ],
      format: { type: 'object', properties: { speak: { type: 'boolean' } }, required: ['speak'] },
      options: { temperature: 0.85, numPredict: 90 },
    });

    expect(capturedUrl).toBe('http://localhost:11434/api/chat');
    expect(capturedBody).toMatchObject({
      model: 'qwen3:4b',
      stream: false,
      think: OLLAMA_CHAT_DEFAULTS.think,
      keep_alive: OLLAMA_CHAT_DEFAULTS.keepAlive,
      options: {
        num_ctx: OLLAMA_CHAT_DEFAULTS.numCtx,
        temperature: 0.85,
        num_predict: 90,
      },
      format: { type: 'object', properties: { speak: { type: 'boolean' } }, required: ['speak'] },
    });
    expect(capturedBody.think).toBe(false);
    expect(capturedBody.keep_alive).toBe('30m');

    expect(result).toMatchObject({
      ok: true,
      outcome: 'ok',
      content: 'Ayyoo, entha cope ra idhi?',
      model: 'qwen3:4b',
      evalCount: 14,
      promptEvalCount: 82,
      doneReason: 'stop',
    });
  });

  it('orders queued tasks by priority (interactive > autonomous > health) and FIFO within each tier with maxConcurrency = 1', async () => {
    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });

    let releaseBlocker!: () => void;
    let activeNow = 0;
    let peak = 0;
    const executionOrder: string[] = [];

    const blocker = client.enqueue(
      () =>
        new Promise<string>((resolve) => {
          activeNow += 1;
          peak = Math.max(peak, activeNow);
          releaseBlocker = () => {
            executionOrder.push('blocker');
            activeNow -= 1;
            resolve('blocker');
          };
        }),
      { priority: 'health' },
    );

    const runRecorded = (label: string) => async () => {
      activeNow += 1;
      peak = Math.max(peak, activeNow);
      executionOrder.push(label);
      activeNow -= 1;
      return label;
    };

    // Enqueue health and autonomous first (while 0 interactive waiting), then interactive arrives behind them.
    const h1 = client.enqueue(runRecorded('health-1'), { priority: 'health' });
    const a1 = client.enqueue(runRecorded('auto-1'), { priority: 'autonomous' });
    const a2 = client.enqueue(runRecorded('auto-2'), { priority: 'autonomous' });
    const i1 = client.enqueue(runRecorded('interactive-1'), { priority: 'interactive' });
    const i2 = client.enqueue(runRecorded('interactive-2'), { priority: 'interactive' });
    const h2 = client.enqueue(runRecorded('health-2'), { priority: 'health' });

    expect(client.queueStats()).toEqual({
      activeCount: 1,
      waitingCount: 6,
      pendingCount: 7,
      waitingByPriority: { interactive: 2, autonomous: 2, health: 2 },
    });

    releaseBlocker();
    await Promise.all([blocker, h1, a1, a2, i1, i2, h2]);

    expect(peak).toBe(1);
    expect(executionOrder).toEqual([
      'blocker',
      'interactive-1',
      'interactive-2',
      'auto-1',
      'auto-2',
      'health-1',
      'health-2',
    ]);
  });

  it('does not preempt an active autonomous generation when an interactive task arrives', async () => {
    const events: string[] = [];
    let finishAutonomous!: () => void;

    globalThis.fetch = ((_url: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
      const tag = body.messages?.[0]?.content ?? 'unknown';

      if (tag === 'active-auto') {
        events.push('start:active-auto');
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            events.push('abort:active-auto');
            reject(new DOMException('aborted', 'AbortError'));
          });
          finishAutonomous = () => {
            events.push('complete:active-auto');
            resolve(
              new Response(JSON.stringify({ message: { content: 'auto-reply' } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          };
        });
      }

      events.push(`start-and-finish:${tag}`);
      return Promise.resolve(
        new Response(JSON.stringify({ message: { content: 'interactive-reply' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });
    const autoPromise = client.chat({ messages: [{ role: 'user', content: 'active-auto' }] }, { priority: 'autonomous' });
    await Promise.resolve();

    const interactivePromise = client.chat(
      { messages: [{ role: 'user', content: 'urgent-mention' }] },
      { priority: 'interactive' },
    );

    // Wait multiple microtasks to ensure active task stays running without preemption.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(events).toEqual(['start:active-auto']);

    finishAutonomous();
    const [autoRes, interRes] = await Promise.all([autoPromise, interactivePromise]);

    expect(autoRes).toMatchObject({ ok: true, outcome: 'ok', content: 'auto-reply' });
    expect(interRes).toMatchObject({ ok: true, outcome: 'ok', content: 'interactive-reply' });
    expect(events).toEqual(['start:active-auto', 'complete:active-auto', 'start-and-finish:urgent-mention']);
  });

  it('enforces per-lane caps (4 interactive, 2 autonomous), global cap (6), shedding, and interactive displacement', async () => {
    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });

    let releaseActive!: () => void;
    const active = client.enqueue(
      () =>
        new Promise<string>((resolve) => {
          releaseActive = () => resolve('active-done');
        }),
    );

    // Case A: 2 autonomous allowed; 3rd autonomous rejected by per-lane cap (2).
    const a1 = client.chat({ messages: [{ role: 'user', content: 'a1' }] }, { priority: 'autonomous' });
    const a2 = client.chat({ messages: [{ role: 'user', content: 'a2' }] }, { priority: 'autonomous' });
    const a3Shed = await client.chat({ messages: [{ role: 'user', content: 'a3' }] }, { priority: 'autonomous' });
    expect(a3Shed).toMatchObject({ ok: false, outcome: 'queue_saturated', reason: 'autonomous_queue_full' });

    // Fill global queue to 6 with health + 3 interactive: {h1, a1, a2, i1, i2, i3} -> 6 waiting.
    // Wait: first test autonomous shedding whenever interactive work is waiting.
    const h1 = client.enqueue(async () => 'h1', { priority: 'health' });
    const i1 = client.enqueue(async () => 'i1', { priority: 'interactive' });
    const a4ShedInteractive = await client.chat(
      { messages: [{ role: 'user', content: 'a4' }] },
      { priority: 'autonomous' },
    );
    expect(a4ShedInteractive).toMatchObject({
      ok: false,
      outcome: 'queue_saturated',
      reason: 'autonomous_shed_for_interactive',
    });

    const i2 = client.enqueue(async () => 'i2', { priority: 'interactive' });
    const i3 = client.enqueue(async () => 'i3', { priority: 'interactive' });
    expect(client.queueStats()).toEqual({
      activeCount: 1,
      waitingCount: 6,
      pendingCount: 7,
      waitingByPriority: { interactive: 3, autonomous: 2, health: 1 },
    });

    // Global cap is 6, interactive is 3 (<4): 4th interactive displaces oldest autonomous (a1)!
    const i4 = client.enqueue(async () => 'i4', { priority: 'interactive' });
    const a1Result = await a1;
    expect(a1Result).toMatchObject({
      ok: false,
      outcome: 'queue_saturated',
      reason: 'displaced_by_interactive',
    });
    expect(client.queueStats()).toEqual({
      activeCount: 1,
      waitingCount: 6,
      pendingCount: 7,
      waitingByPriority: { interactive: 4, autonomous: 1, health: 1 },
    });

    // 5th interactive hits interactive per-lane cap (4).
    const i5Rejected = await client.chat(
      { messages: [{ role: 'user', content: 'i5' }] },
      { priority: 'interactive' },
    );
    expect(i5Rejected).toMatchObject({
      ok: false,
      outcome: 'queue_saturated',
      reason: 'interactive_queue_full',
    });

    // Also make enqueue() throw typed OllamaQueueSaturatedError directly.
    await expect(client.enqueue(async () => 'i6', { priority: 'interactive' })).rejects.toBeInstanceOf(
      OllamaQueueSaturatedError,
    );

    // Drain cleanly.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: { content: 'ok' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof globalThis.fetch;

    releaseActive();
    await Promise.all([active, a2, h1, i1, i2, i3, i4]);
  });

  it('expires queued tasks at exact default deadlines (12s autonomous, 25s interactive) as queue_saturated', async () => {
    vi.useFakeTimers();
    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 60_000 });

    let releaseActive!: () => void;
    const active = client.enqueue(
      () =>
        new Promise<string>((resolve) => {
          releaseActive = () => resolve('released');
        }),
    );

    const autoQueued = client.chat({ messages: [{ role: 'user', content: 'auto' }] }, { priority: 'autonomous' });
    const interQueued = client.chat({ messages: [{ role: 'user', content: 'inter' }] }, { priority: 'interactive' });

    // Just before autonomous 12s deadline: still queued.
    await vi.advanceTimersByTimeAsync(OLLAMA_QUEUE_DEFAULTS.autonomousWaitDeadlineMs - 1);
    expect(client.queueStats().waitingCount).toBe(2);

    // Cross autonomous 12s deadline -> expires immediately as queue_saturated; interactive remains waiting.
    await vi.advanceTimersByTimeAsync(2);
    const autoRes = await autoQueued;
    expect(autoRes).toMatchObject({
      ok: false,
      outcome: 'queue_saturated',
      reason: 'queue_wait_timeout',
    });
    expect(client.queueStats().waitingByPriority.interactive).toBe(1);

    // Advance past interactive 25s deadline -> expires cleanly too.
    await vi.advanceTimersByTimeAsync(
      OLLAMA_QUEUE_DEFAULTS.interactiveWaitDeadlineMs - OLLAMA_QUEUE_DEFAULTS.autonomousWaitDeadlineMs + 1,
    );
    const interRes = await interQueued;
    expect(interRes).toMatchObject({
      ok: false,
      outcome: 'queue_saturated',
      reason: 'queue_wait_timeout',
    });
    expect(client.queueStats().waitingCount).toBe(0);

    releaseActive();
    await active;
  });

  it('skips HTTP fetch when queued task becomes stale before dequeuing', async () => {
    let fetchCalls = 0;
    let releaseFirst!: () => void;

    globalThis.fetch = ((_url: unknown, init?: { body?: unknown }) => {
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
      const tag = body.messages?.[0]?.content;
      if (tag === 'first') {
        return new Promise<Response>((resolve) => {
          releaseFirst = () =>
            resolve(
              new Response(JSON.stringify({ message: { content: 'first-ok' } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ message: { content: 'fresh-ok' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 });
    const first = client.chat({ messages: [{ role: 'user', content: 'first' }] });
    await Promise.resolve();

    let becameStale = false;
    const staleChat = client.chat(
      { messages: [{ role: 'user', content: 'stale-item' }] },
      { priority: 'interactive', isStale: () => becameStale },
    );
    const staleEnqueue = client.enqueue(async () => 'should-never-run', { isStale: () => true });
    await expect(staleEnqueue).rejects.toBeInstanceOf(OllamaStaleTaskError);

    const freshChat = client.chat({ messages: [{ role: 'user', content: 'fresh-item' }] });

    // Flip staleness while sitting behind active generation.
    becameStale = true;
    releaseFirst();

    const [firstRes, staleRes, freshRes] = await Promise.all([first, staleChat, freshChat]);
    expect(firstRes).toMatchObject({ ok: true, content: 'first-ok' });
    expect(staleRes).toMatchObject({ ok: false, outcome: 'stale', reason: 'stale_before_fetch' });
    expect(freshRes).toMatchObject({ ok: true, content: 'fresh-ok' });
    // Only 2 HTTP calls total ('first' and 'fresh-item'); stale item never called fetch().
    expect(fetchCalls).toBe(2);
  });

  it('abortAll() cancels active chat generation and clears waiting queue immediately without offline misclassification', async () => {
    globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }) as typeof globalThis.fetch;

    const client = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 10_000 });
    const activeChat = client.chat({ messages: [{ role: 'user', content: 'active' }] });
    await Promise.resolve();

    const queuedChat = client.chat({ messages: [{ role: 'user', content: 'queued' }] });
    const queuedRaw = client.enqueue(async () => 'never');

    expect(client.queueStats()).toEqual({
      activeCount: 1,
      waitingCount: 2,
      pendingCount: 3,
      waitingByPriority: { interactive: 2, autonomous: 0, health: 0 },
    });

    const abortedCount = client.abortAll('emergency halt during chat');
    expect(abortedCount).toBe(1);
    expect(client.queueStats().waitingCount).toBe(0);

    const [activeRes, queuedRes] = await Promise.all([activeChat, queuedChat]);
    await expect(queuedRaw).rejects.toThrow(/emergency halt/i);

    expect(activeRes).toMatchObject({ ok: false, outcome: 'aborted', reason: 'emergency_stop' });
    expect(queuedRes).toMatchObject({ ok: false, outcome: 'aborted', reason: 'emergency_stop' });
    expect(client.pendingCount).toBe(0);
  });

  it('distinguishes ollama_unavailable sub-reasons (connection_error, model_missing, http_error, execution_timeout, invalid_response) from queue_saturated', async () => {
    // 1) connection_error
    globalThis.fetch = (() => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:11434'))) as typeof globalThis.fetch;
    const c1 = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 2_000 });
    expect(await c1.chat({ messages: [{ role: 'user', content: 'hi' }] })).toMatchObject({
      ok: false,
      outcome: 'ollama_unavailable',
      reason: 'connection_error',
    });

    // 2) model_missing (404)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "model 'qwen3:4b' not found" }), { status: 404 })) as typeof globalThis.fetch;
    expect(await c1.chat({ messages: [{ role: 'user', content: 'hi' }] })).toMatchObject({
      ok: false,
      outcome: 'ollama_unavailable',
      reason: 'model_missing',
    });

    // 3) http_error (500)
    globalThis.fetch = (async () => new Response('server overloaded', { status: 500 })) as typeof globalThis.fetch;
    expect(await c1.chat({ messages: [{ role: 'user', content: 'hi' }] })).toMatchObject({
      ok: false,
      outcome: 'ollama_unavailable',
      reason: 'http_error',
    });

    // 4) invalid_response (200 missing message.content)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ done: true }), { status: 200 })) as typeof globalThis.fetch;
    expect(await c1.chat({ messages: [{ role: 'user', content: 'hi' }] })).toMatchObject({
      ok: false,
      outcome: 'ollama_unavailable',
      reason: 'invalid_response',
    });

    // 5) execution_timeout (AbortSignal.timeout without abortAll)
    globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
        });
      });
    }) as typeof globalThis.fetch;
    const cTimeout = new OllamaClient({ url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 25 });
    expect(await cTimeout.chat({ messages: [{ role: 'user', content: 'slow' }] })).toMatchObject({
      ok: false,
      outcome: 'ollama_unavailable',
      reason: 'execution_timeout',
    });
  });
});
