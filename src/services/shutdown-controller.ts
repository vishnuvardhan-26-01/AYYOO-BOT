import type { Logger } from '../utils/logger.js';

export interface ShutdownDeps {
  readonly logger: Logger;
  /** Stop timers/intervals (external lock watch, heartbeats). */
  readonly clearTimers: () => void;
  /** Abort in-flight generation and dispose conversation/entertainment runtimes. */
  readonly disposeRuntime: () => void;
  readonly stopControlServer: () => Promise<void>;
  readonly destroyClient: () => Promise<void>;
  readonly closeDatabase: () => void;
}

export interface ShutdownControllerOptions {
  /** Invoked exactly once, after the shutdown sequence settles, with the final code. */
  readonly exit?: (code: number) => void;
}

export interface ShutdownController {
  /** Request shutdown. Repeated and concurrent calls share one run; code is the max seen. */
  readonly requestExit: (reason: string, code: number) => void;
  /** Resolves once the single shutdown sequence has settled. */
  readonly settled: Promise<void>;
  /** Highest exit code requested so far. */
  readonly exitCode: number;
  /** True once cleanup has fully settled. */
  readonly hasSettled: boolean;
}

/**
 * Idempotent shutdown coordinator.
 *
 * A single memoized promise runs the cleanup sequence exactly once. Every caller
 * (SIGINT, SIGTERM, uncaughtException, fatal gateway close) awaits the SAME promise, so a
 * second fatal signal can never bypass or truncate ongoing cleanup. Each cleanup step is
 * isolated in its own try/catch so one failure cannot prevent the remaining steps. The
 * process exit (nonzero for fatal callers) happens only after the sequence settles, and
 * uses the highest exit code requested.
 */
export function createShutdownController(
  deps: ShutdownDeps,
  options: ShutdownControllerOptions = {},
): ShutdownController {
  const exit = options.exit ?? (() => undefined);
  const flushLogger = (deps.logger as { flush?: () => void }).flush?.bind(deps.logger);

  let runPromise: Promise<void> | null = null;
  let exitCode = 0;
  let settled = false;
  let exitAttached = false;
  let firstReason = '';

  const run = (reason: string): Promise<void> => {
    if (runPromise) return runPromise;
    firstReason = reason;
    deps.logger.info({ reason }, 'shutting down');

    runPromise = (async () => {
      try {
        deps.clearTimers();
      } catch (error) {
        deps.logger.error({ err: error }, 'shutdown step failed: clearTimers');
      }

      try {
        deps.disposeRuntime();
      } catch (error) {
        deps.logger.error({ err: error }, 'shutdown step failed: disposeRuntime');
      }

      try {
        await deps.stopControlServer();
      } catch (error) {
        deps.logger.error({ err: error }, 'shutdown step failed: stopControlServer');
      }

      try {
        await deps.destroyClient();
      } catch (error) {
        deps.logger.error({ err: error }, 'shutdown step failed: destroyClient');
      }

      try {
        deps.closeDatabase();
      } catch (error) {
        deps.logger.error({ err: error }, 'shutdown step failed: closeDatabase');
      }

      deps.logger.info({ reason: firstReason }, 'shutdown complete');
      settled = true;
    })();

    return runPromise;
  };

  const requestExit = (reason: string, code: number): void => {
    exitCode = Math.max(exitCode, code);
    const pending = run(reason);
    // Exit exactly once, after the single shared sequence settles, using the highest code.
    if (!exitAttached) {
      exitAttached = true;
      void pending.then(() => {
        flushLogger?.();
        exit(exitCode);
      });
    }
  };

  return {
    requestExit,
    get settled(): Promise<void> {
      return runPromise ?? Promise.resolve();
    },
    get exitCode(): number {
      return exitCode;
    },
    get hasSettled(): boolean {
      return settled;
    },
  };
}