import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DATABASE_ARTIFACT_NAMES,
  DEFAULT_DATABASE_PATH,
  resolveDatabasePaths,
} from '../../src/config/environment.js';

const originalCwd = process.cwd();
const cleanups: Array<() => void> = [];

afterEach(() => {
  process.chdir(originalCwd);
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-dbpath-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('resolveDatabasePaths consistency', () => {
  it('resolves an absolute path identically from different working directories', () => {
    const absolute = DEFAULT_DATABASE_PATH;
    const before = resolveDatabasePaths(absolute);

    const a = tempDir();
    const b = tempDir();
    process.chdir(a);
    const fromA = resolveDatabasePaths(absolute);
    process.chdir(b);
    const fromB = resolveDatabasePaths(absolute);

    expect(fromA).toEqual(before);
    expect(fromB).toEqual(before);
    expect(isAbsolute(fromA.dbPath)).toBe(true);
    expect(fromA.dataDir).toBe(before.dataDir);
    expect(fromA.sentinelPath).toBe(join(before.dataDir as string, DATABASE_ARTIFACT_NAMES.sentinel));
    expect(fromA.runtimeFilePath).toBe(join(before.dataDir as string, DATABASE_ARTIFACT_NAMES.runtime));
    expect(fromA.challengeFilePath).toBe(join(before.dataDir as string, DATABASE_ARTIFACT_NAMES.challenge));
    expect(fromA.instanceLockPath).toBe(join(before.dataDir as string, DATABASE_ARTIFACT_NAMES.instanceLock));
  });

  it('resolves a relative path against the current working directory (defensive fallback)', () => {
    const a = tempDir();
    const b = tempDir();

    process.chdir(a);
    const fromA = resolveDatabasePaths('data/ayyoo.db');
    process.chdir(b);
    const fromB = resolveDatabasePaths('data/ayyoo.db');

    expect(isAbsolute(fromA.dbPath)).toBe(true);
    expect(isAbsolute(fromB.dbPath)).toBe(true);
    expect(fromA.dbPath).not.toBe(fromB.dbPath);
    expect(fromA.dataDir).toBe(join(a, 'data'));
    expect(fromB.dataDir).toBe(join(b, 'data'));
  });

  it('yields no sibling artifacts for an in-memory database', () => {
    const mem = resolveDatabasePaths(':memory:');
    expect(mem.dbPath).toBe(':memory:');
    expect(mem.dataDir).toBeUndefined();
    expect(mem.sentinelPath).toBeUndefined();
    expect(mem.challengeFilePath).toBeUndefined();
    expect(mem.runtimeFilePath).toBeUndefined();
    expect(mem.instanceLockPath).toBeUndefined();
  });

  it('bot and emergency CLI share the same resolver output for the default path', () => {
    const resolved = resolveDatabasePaths(DEFAULT_DATABASE_PATH);
    expect(resolved.dbPath).toBe(DEFAULT_DATABASE_PATH);
    expect(resolved.sentinelPath).toBe(join(resolved.dataDir as string, 'EMERGENCY_STOP.lock'));
    expect(resolved.runtimeFilePath).toBe(join(resolved.dataDir as string, 'control-runtime.json'));
  });
});