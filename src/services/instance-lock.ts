import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from 'node:fs';

/**
 * Minimal structural logger so this module has NO runtime imports. That keeps it
 * loadable by Node's native TypeScript type-stripping in child processes used by the
 * concurrency tests (parameter properties and enums are intentionally avoided here).
 */
export interface InstanceLockLogger {
  info?: (obj: Record<string, unknown>, msg?: string) => void;
  warn?: (obj: Record<string, unknown>, msg?: string) => void;
  error?: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface InstanceLockOptions {
  /** Absolute path of the lock file. */
  readonly lockPath: string;
  /** A lock whose heartbeat is older than this is considered stale (default 30s). */
  readonly staleMs?: number;
  /** How often the owner refreshes the lock mtime (default 5s). */
  readonly heartbeatMs?: number;
  readonly logger?: InstanceLockLogger;
}

interface LockRecord {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
}

const DEFAULT_STALE_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 5_000;
const MAX_ACQUIRE_ATTEMPTS = 6;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Cross-process exclusive ownership lock backed by an atomic O_EXCL file create.
 *
 * Ownership is granted by the operating system: `open(path, 'wx')` succeeds for exactly
 * one process even under simultaneous startup, so two instances can never both acquire it.
 * The lock is heartbeated (mtime refresh) so a crashed owner becomes stale after
 * `staleMs` even if its PID was reused by an unrelated process. Release verifies the
 * recorded pid+token match this owner before removing the file, so a process can never
 * delete another live owner's lock.
 */
export class InstanceLock {
  private readonly lockPath: string;
  private readonly staleMs: number;
  private readonly heartbeatMs: number;
  private readonly logger: InstanceLockLogger | undefined;
  private readonly token: string;
  private owned = false;
  private ownershipLost = false;
  private readonly lostListeners = new Set<() => void>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  public constructor(options: InstanceLockOptions) {
    this.lockPath = options.lockPath;
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.logger = options.logger;
    this.token = randomBytes(16).toString('hex');
  }

  public get isOwned(): boolean {
    return this.owned;
  }

  /**
   * Registers a callback invoked once when this instance detects it has lost ownership
   * (its lock was reclaimed by a replacement owner). Used to trigger fatal shutdown.
   */
  public onOwnershipLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => {
      this.lostListeners.delete(listener);
    };
  }

  /**
   * Cheap fencing check for work-admission / delivery boundaries. Reads only the cached
   * flag (no filesystem I/O), so it is safe on hot paths. The flag is kept fresh by the
   * heartbeat, which performs the authoritative pid+token verification against the file.
   */
  public get isOwnedCached(): boolean {
    return this.owned;
  }

  /**
   * Authoritative ownership verification against the actual lock file (pid+token). Called
   * by the heartbeat (bounded interval) and tests — NOT on per-message hot paths. On a
   * mismatch it records ownership loss and notifies listeners exactly once.
   */
  public checkOwnership(): boolean {
    if (!this.owned) return false;
    const current = this.readRecord();
    const stillOwner = Boolean(current && current.pid === process.pid && current.token === this.token);
    if (!stillOwner) {
      this.handleOwnershipLoss();
    }
    return stillOwner;
  }

  /** Acquires ownership atomically or throws. Safe to call once per instance. */
  public acquire(): void {
    if (this.owned) return;

    for (let attempt = 1; attempt <= MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      try {
        const fd = openSync(this.lockPath, 'wx');
        try {
          const record: LockRecord = {
            pid: process.pid,
            token: this.token,
            startedAt: new Date().toISOString(),
          };
          writeSync(fd, JSON.stringify(record));
        } finally {
          closeSync(fd);
        }
        this.owned = true;
        this.startHeartbeat();
        this.logger?.info?.({ lockPath: this.lockPath, pid: process.pid }, 'acquired single-instance lock');
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        // Lock file exists: decide whether it is a live owner or stale.
        const existing = this.readRecord();
        const alive = existing ? isProcessAlive(existing.pid) : false;
        const fresh = this.isFresh();
        const sameProcessOtherInstance = existing?.pid === process.pid && existing.token !== this.token;

        if (existing && (alive || sameProcessOtherInstance) && fresh && !sameProcessOtherInstance) {
          throw new Error(
            `another AYYOO BOT instance is already running (pid ${existing.pid}) using this data directory; refusing to start a second instance`,
          );
        }
        if (sameProcessOtherInstance && fresh) {
          throw new Error(
            'another AYYOO BOT instance is already running in this process; refusing to start a second instance',
          );
        }

        // Stale, dead, or corrupt lock: attempt to reclaim it, then retry.
        try {
          unlinkSync(this.lockPath);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code === 'ENOENT') {
            continue; // someone else reclaimed it; retry the exclusive create
          }
          throw new Error(
            `could not reclaim stale instance lock ${this.lockPath}: ${(unlinkError as Error).message}`,
          );
        }
      }
    }

    throw new Error(`could not acquire single-instance lock ${this.lockPath} after ${MAX_ACQUIRE_ATTEMPTS} attempts`);
  }

  /**
   * Releases ownership only if this instance still owns the lock (pid+token match).
   * A non-owner (or a reused lock now owned by another process) leaves the file intact.
   */
  public release(): void {
    if (!this.owned) return;
    this.owned = false;
    this.stopHeartbeat();

    const current = this.readRecord();
    if (current && current.pid === process.pid && current.token === this.token) {
      try {
        unlinkSync(this.lockPath);
        this.logger?.info?.({ lockPath: this.lockPath }, 'released single-instance lock');
      } catch (error) {
        this.logger?.warn?.({ err: error, lockPath: this.lockPath }, 'failed to release single-instance lock');
      }
      return;
    }

    this.logger?.warn?.(
      { lockPath: this.lockPath },
      'refusing to release single-instance lock: not the recorded owner',
    );
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (!this.owned) return;
      // Authoritative re-verification each beat: a suspended-then-resumed process whose
      // lock was reclaimed must detect the loss here, not keep assuming ownership.
      if (!this.checkOwnership()) {
        return;
      }
      try {
        const now = new Date();
        utimesSync(this.lockPath, now, now);
      } catch (error) {
        this.logger?.warn?.({ err: error, lockPath: this.lockPath }, 'failed to heartbeat instance lock');
      }
    }, this.heartbeatMs);
    this.heartbeat.unref();
  }

  private handleOwnershipLoss(): void {
    if (this.ownershipLost) return;
    this.ownershipLost = true;
    this.owned = false;
    this.stopHeartbeat();
    this.logger?.error?.(
      { lockPath: this.lockPath, pid: process.pid },
      'lost single-instance lock ownership (reclaimed by another process) — triggering fatal shutdown',
    );
    for (const listener of this.lostListeners) {
      try {
        listener();
      } catch (error) {
        this.logger?.error?.({ err: error }, 'ownership-loss listener failed');
      }
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private readRecord(): LockRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(this.lockPath, 'utf8')) as Partial<LockRecord>;
      if (typeof parsed.pid !== 'number' || typeof parsed.token !== 'string') return null;
      return {
        pid: parsed.pid,
        token: parsed.token,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      };
    } catch {
      return null;
    }
  }

  private isFresh(): boolean {
    try {
      const stats = statSync(this.lockPath);
      return Date.now() - stats.mtimeMs < this.staleMs;
    } catch {
      return false;
    }
  }
}