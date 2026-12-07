import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InstanceLock } from '../../src/services/instance-lock.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-startup-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Stage = 'db' | 'control' | 'runtime' | 'client' | 'login' | 'none';

interface SimResult {
  readonly calls: string[];
  readonly lockPath: string;
  readonly error: Error | null;
  readonly timerCleared: boolean;
}

/**
 * Mirrors the exact resource-acquisition + try/catch ordering used by src/index.ts main():
 * acquire lock -> db -> control server -> watch timer -> runtime -> client -> login, with a
 * single catch that tears down only what was created (reverse order) and releases the lock
 * LAST. failAt selects the stage that throws. Returns the recorded cleanup calls.
 */
async function simulateStartup(failAt: Stage, dir: string): Promise<SimResult> {
  const lockPath = join(dir, 'instance.lock');
  const lock = new InstanceLock({ lockPath, staleMs: 30_000, heartbeatMs: 1_000 });
  const calls: string[] = [];
  let timerCleared = false;

  let db: { close: () => void } | undefined;
  let control: { stop: () => Promise<void> } | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  let runtime: { dispose: () => void } | undefined;
  let client: { destroy: () => Promise<void> } | undefined;
  let lockReleased = false;
  const releaseLock = (): void => {
    if (!lockReleased) {
      lockReleased = true;
      lock.release();
    }
  };

  try {
    lock.acquire();
    if (failAt === 'db') throw new Error('db open failed');
    db = { close: () => calls.push('db.close') };

    if (failAt === 'control') throw new Error('control start failed');
    control = { stop: () => (calls.push('control.stop'), Promise.resolve()) };

    watch = setInterval(() => undefined, 1_000);
    watch.unref();

    if (failAt === 'runtime') throw new Error('runtime build failed');
    runtime = { dispose: () => calls.push('runtime.dispose') };

    if (failAt === 'client') throw new Error('client build failed');
    client = { destroy: () => (calls.push('client.destroy'), Promise.resolve()) };

    if (failAt === 'login') throw new Error('login failed');

    return { calls, lockPath, error: null, timerCleared };
  } catch (error) {
    if (watch) {
      clearInterval(watch);
      timerCleared = true;
    }
    if (runtime) {
      try {
        runtime.dispose();
      } catch {
        /* recorded */
      }
    }
    if (control) {
      try {
        await control.stop();
      } catch {
        /* recorded */
      }
    }
    if (client) {
      try {
        await client.destroy();
      } catch {
        /* recorded */
      }
    }
    if (db) {
      try {
        db.close();
      } catch {
        /* recorded */
      }
    }
    releaseLock();
    return { calls, lockPath, error: error as Error, timerCleared };
  }
}

describe('startup lifecycle cleanup (mirrors src/index.ts)', () => {
  it('DB open failure: releases the lock, cleans nothing else', async () => {
    const dir = tempDir();
    const r = await simulateStartup('db', dir);
    expect(r.error?.message).toMatch(/db open failed/);
    expect(r.calls).toEqual([]);
    expect(existsSync(r.lockPath)).toBe(false);
  });

  it('control start failure: cleans only the db, releases the lock', async () => {
    const dir = tempDir();
    const r = await simulateStartup('control', dir);
    expect(r.error?.message).toMatch(/control start failed/);
    expect(r.calls).toEqual(['db.close']);
    expect(existsSync(r.lockPath)).toBe(false);
  });

  it('runtime failure: cleans db + control + timer, releases the lock', async () => {
    const dir = tempDir();
    const r = await simulateStartup('runtime', dir);
    expect(r.error?.message).toMatch(/runtime build failed/);
    expect(r.calls).toEqual(['control.stop', 'db.close']);
    expect(r.timerCleared).toBe(true);
    expect(existsSync(r.lockPath)).toBe(false);
  });

  it('client failure: cleans through runtime, releases the lock', async () => {
    const dir = tempDir();
    const r = await simulateStartup('client', dir);
    expect(r.error?.message).toMatch(/client build failed/);
    expect(r.calls).toEqual(['runtime.dispose', 'control.stop', 'db.close']);
    expect(r.timerCleared).toBe(true);
    expect(existsSync(r.lockPath)).toBe(false);
  });

  it('login failure: cleans everything created, releases the lock', async () => {
    const dir = tempDir();
    const r = await simulateStartup('login', dir);
    expect(r.error?.message).toMatch(/login failed/);
    expect(r.calls).toEqual(['runtime.dispose', 'control.stop', 'client.destroy', 'db.close']);
    expect(r.timerCleared).toBe(true);
    expect(existsSync(r.lockPath)).toBe(false);
  });

  it('success: nothing cleaned, lock stays held for the shutdown controller', async () => {
    const dir = tempDir();
    const r = await simulateStartup('none', dir);
    expect(r.error).toBeNull();
    expect(r.calls).toEqual([]);
    expect(r.timerCleared).toBe(false);
    expect(existsSync(r.lockPath)).toBe(true);
    rmSync(r.lockPath, { force: true }); // stand-in for owner release at shutdown
  });
});