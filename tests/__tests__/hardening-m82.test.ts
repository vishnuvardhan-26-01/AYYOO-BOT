import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Events } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { attachShardLifecycleListeners } from '../../src/bot/gateway-message-handler.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createSilentLogger } from '../../src/utils/logger.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-harden-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Area F: emergency-stop hot path uses the volatile mirror', () => {
  it('does not observe external DB activation until syncExternalHalt runs', () => {
    const dir = tempDir();
    const db = openDatabase({ path: join(dir, 'ayyoo.db') });
    cleanups.push(() => closeDatabase(db));
    const logger = createSilentLogger();
    const audit = new AuditLog(db);
    const botState = new BotStateStore(db);

    const observer = new EmergencyStopService(botState, audit, { db, logger });
    const writer = new EmergencyStopService(botState, audit, { db, logger });

    expect(observer.isActive()).toBe(false);

    // A separate process/instance activates via the database only.
    writer.activate('900000000000000001', 'external', null, 'cli', 'owner');

    // Fast path stays false (no per-call fs/SQLite read)...
    expect(observer.isActive()).toBe(false);
    // ...while the authoritative full read already sees it.
    expect(observer.status().active).toBe(true);

    // After an explicit sync the volatile mirror flips and isActive() is true.
    expect(observer.syncExternalHalt()).toBe(true);
    expect(observer.isActive()).toBe(true);
  });
});

describe('Area C: terminal gateway close codes force shutdown', () => {
  function fakeClient(): {
    client: { on: (event: string, handler: (...args: unknown[]) => void) => any };
    handlers: Record<string, (...args: unknown[]) => void>;
  } {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const client = {
      on(event: string, handler: (...args: unknown[]) => void): any {
        handlers[event] = handler;
        return client;
      },
    };
    return { client, handlers };
  }

  it('invokes onFatalShutdown for non-recoverable close codes', () => {
    const { client, handlers } = fakeClient();
    const calls: string[] = [];
    attachShardLifecycleListeners(client, {
      logger: createSilentLogger(),
      emergencyStop: {} as EmergencyStopService,
      onFatalShutdown: (reason) => calls.push(reason),
    });

    const onDisconnect = handlers[Events.ShardDisconnect];
    expect(onDisconnect).toBeTypeOf('function');
    onDisconnect?.({ code: 4014, wasClean: false }, 0);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('4014');
  });

  it('does not shut down for recoverable or clean disconnects', () => {
    const { client, handlers } = fakeClient();
    const calls: string[] = [];
    attachShardLifecycleListeners(client, {
      logger: createSilentLogger(),
      emergencyStop: {} as EmergencyStopService,
      onFatalShutdown: (reason) => calls.push(reason),
    });

    const onDisconnect = handlers[Events.ShardDisconnect];
    onDisconnect?.({ code: 4000, wasClean: false }, 0); // unknown/recoverable
    onDisconnect?.({ code: 4014, wasClean: true }, 0); // fatal code but clean

    expect(calls).toHaveLength(0);
  });
});