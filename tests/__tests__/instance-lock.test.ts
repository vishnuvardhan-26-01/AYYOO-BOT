import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InstanceLock } from '../../src/services/instance-lock.js';

const MODULE_URL = new URL('../../src/services/instance-lock.ts', import.meta.url).href;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-lock-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLock(path: string, pid: number, token: string, mtime: Date): void {
  writeFileSync(path, JSON.stringify({ pid, token, startedAt: new Date().toISOString() }));
  utimesSync(path, mtime, mtime);
}

function spawnChild(lockPath: string, holdMs: number): { done: Promise<{ code: number; out: string }>; getOut: () => string } {
  const childSource = `(async () => {
    const { InstanceLock } = await import(${JSON.stringify(MODULE_URL)});
    const lock = new InstanceLock({ lockPath: ${JSON.stringify(lockPath)}, staleMs: 30000, heartbeatMs: 1000 });
    try {
      lock.acquire();
      console.log('ACQUIRED');
      await new Promise((r) => setTimeout(r, ${holdMs}));
      lock.release();
      console.log('RELEASED');
    } catch (e) {
      console.log('REFUSED:' + (e && e.message ? e.message : String(e)));
    }
  })().catch((e) => { console.error('ERR:' + (e && e.stack ? e.stack : e)); process.exit(3); });`;

  // Node < 23.6 requires the type-stripping flag to import a .ts module; Node >= 23.6
  // strips types by default. Keeps the multi-process test working on Node 22.12 and 24.
  const major = Number(process.versions.node.split('.')[0]);
  const stripArgs = major < 23 ? ['--experimental-strip-types'] : [];

  let out = '';
  const done = new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn(process.execPath, [...stripArgs, '--input-type=module', '-e', childSource], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
  return { done, getOut: () => out };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('condition not met before timeout');
}

describe('InstanceLock atomic ownership', () => {
  it('only one of two concurrent processes acquires ownership; the other is refused', async () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');

    // Start the first child and wait until it actually holds the lock, then start the
    // second while the first is still inside its hold window. This guarantees overlap
    // regardless of process-spawn latency (no timing flake under parallel test load).
    const first = spawnChild(lockPath, 4_000);
    await waitFor(() => first.getOut().includes('ACQUIRED'), 8_000);

    const second = await spawnChild(lockPath, 100).done;
    const firstResult = await first.done;

    const results = [firstResult, second];
    const acquired = results.filter((r) => r.out.includes('ACQUIRED'));
    const refused = results.filter((r) => r.out.includes('REFUSED:'));

    expect(acquired).toHaveLength(1);
    expect(refused).toHaveLength(1);
    // The owner released on exit, so the lock file is gone (no live descriptor overwritten).
    expect(existsSync(lockPath)).toBe(false);
  }, 30_000);

  it('a second in-process instance is refused and cannot overwrite the first', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');

    const first = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    first.acquire();
    const firstToken = JSON.parse(readFileSync(lockPath, 'utf8')).token as string;

    const second = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    expect(() => second.acquire()).toThrow(/already running/i);

    // Descriptor/lock content is untouched by the refused second instance.
    const afterToken = JSON.parse(readFileSync(lockPath, 'utf8')).token as string;
    expect(afterToken).toBe(firstToken);

    first.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('reclaims a stale lock left by a dead pid', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    writeLock(lockPath, 2_147_483_646, 'dead-token', new Date(0));

    const lock = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    expect(() => lock.acquire()).not.toThrow();
    expect(lock.isOwned).toBe(true);
    lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('PID reuse: an alive pid with a stale heartbeat is reclaimed', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    // Current (alive) pid but a different token and an old mtime => stale, safe to reclaim.
    writeLock(lockPath, process.pid, 'other-token', new Date(0));

    const lock = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    expect(() => lock.acquire()).not.toThrow();
    expect(lock.isOwned).toBe(true);
    lock.release();
  });

  it('does not reclaim a fresh lock held by another live pid', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
    cleanups.push(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    });

    // Fresh mtime (now) + alive child pid + foreign token => must be respected.
    writeLock(lockPath, child.pid ?? 2_147_483_646, 'live-token', new Date());

    const lock = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    expect(() => lock.acquire()).toThrow(/already running/i);
    // The live owner's lock is preserved.
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('live-token');
  });

  it('owner release removes the lock (failed-startup cleanup)', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    const lock = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    lock.acquire();
    expect(existsSync(lockPath)).toBe(true);
    lock.release();
    expect(existsSync(lockPath)).toBe(false);
    expect(lock.isOwned).toBe(false);
  });

  it('a non-owner release never deletes another process\'s lock', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    writeLock(lockPath, process.pid, 'owner-token', new Date());

    const notOwner = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    notOwner.release(); // never acquired => owned=false => no-op
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('owner-token');
  });

  it('release verifies ownership and refuses to delete a taken-over lock', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    const owner = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    owner.acquire();

    // Simulate the lock being taken over by another owner (token changed underneath us).
    writeLock(lockPath, process.pid, 'intruder-token', new Date());

    owner.release(); // token mismatch => must NOT unlink
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('intruder-token');
  });

  it('detects ownership loss to a replacement owner and triggers the fatal listener once', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    const owner = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    owner.acquire();

    let lostCount = 0;
    owner.onOwnershipLost(() => {
      lostCount += 1;
    });

    // A replacement process takes the lock (new token, same live pid for determinism).
    writeLock(lockPath, process.pid, 'replacement-token', new Date());

    expect(owner.checkOwnership()).toBe(false); // authoritative check detects loss
    expect(owner.isOwned).toBe(false); // cached fencing flag flips (no fs on hot path)
    expect(owner.isOwnedCached).toBe(false);
    expect(lostCount).toBe(1);

    // Idempotent: a second check does not re-notify.
    expect(owner.checkOwnership()).toBe(false);
    expect(lostCount).toBe(1);

    // The old process must NOT delete the replacement owner's lock.
    owner.release();
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('replacement-token');
  });

  it('cached fencing flag stays true while ownership is intact (no per-call fs)', () => {
    const dir = tempDir();
    const lockPath = join(dir, 'instance.lock');
    const owner = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
    owner.acquire();
    expect(owner.isOwnedCached).toBe(true);
    // No replacement: cached flag remains true without touching the filesystem.
    expect(owner.isOwnedCached).toBe(true);
    owner.release();
  });
});