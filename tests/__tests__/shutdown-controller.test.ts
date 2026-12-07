import { describe, expect, it } from 'vitest';
import { createShutdownController } from '../../src/services/shutdown-controller.js';
import type { ShutdownDeps } from '../../src/services/shutdown-controller.js';
import { createSilentLogger } from '../../src/utils/logger.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Harness {
  calls: string[];
  deps: ShutdownDeps;
}

function makeHarness(overrides: Partial<ShutdownDeps> = {}): Harness {
  const calls: string[] = [];
  const deps: ShutdownDeps = {
    logger: createSilentLogger(),
    clearTimers: () => calls.push('clearTimers'),
    disposeRuntime: () => calls.push('disposeRuntime'),
    stopControlServer: () => {
      calls.push('stopControlServer');
      return Promise.resolve();
    },
    destroyClient: () => {
      calls.push('destroyClient');
      return Promise.resolve();
    },
    closeDatabase: () => calls.push('closeDatabase'),
    ...overrides,
  };
  return { calls, deps };
}

describe('createShutdownController', () => {
  it('uncaughtException request triggers the full shutdown sequence', async () => {
    const { calls, deps } = makeHarness();
    const controller = createShutdownController(deps);
    controller.requestExit('uncaughtException', 1);
    await controller.settled;

    expect(calls).toContain('clearTimers');
    expect(calls).toContain('disposeRuntime'); // active generation aborted
    expect(calls).toContain('stopControlServer'); // control server cleanup attempted
    expect(calls).toContain('destroyClient'); // discord cleanup attempted
    expect(calls).toContain('closeDatabase'); // database cleanup completes
  });

  it('exits with a nonzero code for a fatal request', async () => {
    const { deps } = makeHarness();
    const exits: number[] = [];
    const controller = createShutdownController(deps, { exit: (code) => exits.push(code) });
    controller.requestExit('uncaughtException', 1);
    await controller.settled;

    expect(exits).toEqual([1]);
    expect(controller.exitCode).toBe(1);
  });

  it('repeated and concurrent requests share one completion and run cleanup once', async () => {
    const { calls, deps } = makeHarness();
    const exits: number[] = [];
    const controller = createShutdownController(deps, { exit: (code) => exits.push(code) });

    controller.requestExit('SIGINT', 0);
    controller.requestExit('SIGTERM', 0);
    controller.requestExit('uncaughtException', 1);
    await controller.settled;

    expect(calls.filter((c) => c === 'disposeRuntime')).toHaveLength(1);
    expect(calls.filter((c) => c === 'closeDatabase')).toHaveLength(1);
    expect(exits).toHaveLength(1);
    expect(controller.exitCode).toBe(1); // highest requested code wins
  });

  it('a second fatal event cannot exit before ongoing cleanup finishes', async () => {
    const gate = deferred();
    const { deps } = makeHarness({
      stopControlServer: () => gate.promise,
    });
    const exits: number[] = [];
    const controller = createShutdownController(deps, { exit: (code) => exits.push(code) });

    controller.requestExit('SIGINT', 0);
    // Second fatal arrives while stopControlServer is still pending.
    controller.requestExit('uncaughtException', 1);

    // Let microtasks run; exit must NOT have fired yet.
    await Promise.resolve();
    expect(exits).toHaveLength(0);
    expect(controller.hasSettled).toBe(false);

    gate.resolve();
    await controller.settled;
    expect(exits).toEqual([1]);
  });

  it('cleanup errors are recorded but do not block later cleanup steps', async () => {
    const { calls, deps } = makeHarness({
      clearTimers: () => {
        calls.push('clearTimers');
        throw new Error('timer boom');
      },
      stopControlServer: () => {
        calls.push('stopControlServer');
        return Promise.reject(new Error('control boom'));
      },
    });
    const exits: number[] = [];
    const controller = createShutdownController(deps, { exit: (code) => exits.push(code) });

    controller.requestExit('uncaughtException', 1);
    await controller.settled;

    // Later steps still ran despite earlier failures.
    expect(calls).toContain('disposeRuntime');
    expect(calls).toContain('destroyClient');
    expect(calls).toContain('closeDatabase');
    expect(exits).toEqual([1]);
    expect(controller.hasSettled).toBe(true);
  });

  it('preserves the correct shutdown sequence order', async () => {
    const { calls, deps } = makeHarness();
    const controller = createShutdownController(deps);
    controller.requestExit('SIGINT', 0);
    await controller.settled;

    expect(calls).toEqual([
      'clearTimers',
      'disposeRuntime',
      'stopControlServer',
      'destroyClient',
      'closeDatabase',
    ]);
  });
});