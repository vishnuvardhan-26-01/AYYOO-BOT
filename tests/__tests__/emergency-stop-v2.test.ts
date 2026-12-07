import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ButtonInteraction, Interaction, Message } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { OllamaClient } from '../../src/ai/ollama.js';
import {
  DM_EMERGENCY_CANCEL_PREFIX,
  DM_EMERGENCY_CONFIRM_PREFIX,
  handleDmMessage,
} from '../../src/bot/dm-emergency-handler.js';
import { handleInteraction } from '../../src/bot/interaction-router.js';
import type { BotDependencies } from '../../src/bot/types.js';
import type { AppConfig } from '../../src/config/environment.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { LocalControlServer } from '../../src/services/local-control-server.js';
import { createLogger, createSilentLogger } from '../../src/utils/logger.js';
import { restrictWindowsAcl, writePrivateFileAtomic } from '../../src/utils/secure-file.js';
import { runEmergencyCli } from '../../scripts/emergency-cli.js';

const OWNER_ID = '900000000000000001';
const STRANGER_ID = '111111111111111111';
const GUILD_ID = '12345678901234567890';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function setupTempDeps(overrides: { ownerId?: string; challengeTtlMs?: number } = {}): {
  deps: BotDependencies;
  dir: string;
  dbPath: string;
  sentinelPath: string;
  challengeFilePath: string;
  runtimeFilePath: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'ayyoo-emerg-'));
  const dbPath = join(dir, 'ayyoo.db');
  const sentinelPath = join(dir, 'EMERGENCY_STOP.lock');
  const challengeFilePath = join(dir, 'emergency-resume-challenge.json');
  const runtimeFilePath = join(dir, 'control-runtime.json');

  const db = openDatabase({ path: dbPath });
  const guildSettings = new GuildSettingsStore(db);
  const channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
  const memberPrivacy = new MemberPrivacyStore(db, guildSettings);
  const botState = new BotStateStore(db);
  const audit = new AuditLog(db);
  const logger = createSilentLogger();
  const emergencyStop = new EmergencyStopService(botState, audit, {
    sentinelPath,
    challengeFilePath,
    db,
    logger,
    ...(overrides.challengeTtlMs !== undefined ? { challengeTtlMs: overrides.challengeTtlMs } : {}),
  });

  const config: AppConfig = {
    nodeEnv: 'test',
    discord: {
      token: 'test-token-placeholder',
      clientId: '12345678901234567890',
      ...(overrides.ownerId !== undefined ? { ownerId: overrides.ownerId } : { ownerId: OWNER_ID }),
    },
    ollama: { url: 'http://localhost:11434', model: 'qwen3:4b', timeoutMs: 5_000 },
    database: { path: dbPath },
    logLevel: 'info',
  };

  const ollama = new OllamaClient(config.ollama, logger);
  emergencyStop.onHalt(() => {
    ollama.abortAll('emergency stop test');
  });
  emergencyStop.onResume(() => {
    ollama.clearHealthCache();
  });

  const deps: BotDependencies = {
    config,
    logger,
    db,
    guildSettings,
    channelAllowlist,
    memberPrivacy,
    botState,
    audit,
    emergencyStop,
    ollama,
    startedAt: Date.now(),
  };

  cleanups.push(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  return { deps, dir, dbPath, sentinelPath, challengeFilePath, runtimeFilePath };
}

function makeDmMessage(
  userId: string,
  content: string,
  options: { system?: boolean } = {},
): {
  message: Message;
  replies: Array<{ content: string; flags?: number; components?: unknown[] }>;
} {
  const replies: Array<{ content: string; flags?: number; components?: unknown[] }> = [];
  const message = {
    content,
    author: { id: userId, bot: false, system: options.system ?? false },
    inGuild: () => false,
    reply: async (payload: { content: string; flags?: number; components?: unknown[] }) => {
      replies.push(payload);
      return undefined;
    },
  } as unknown as Message;

  return { message, replies };
}

describe('Owner Discord DM emergency controls', () => {
  it('allows owner DM stop, status, cancel, and two-step resume without ephemeral DM flags', async () => {
    const { deps, sentinelPath } = setupTempDeps();

    deps.guildSettings.setObservation(GUILD_ID, true);
    deps.guildSettings.setQuietMode(GUILD_ID, true);
    deps.guildSettings.setRoastLevel(GUILD_ID, 3);
    deps.channelAllowlist.add(GUILD_ID, '555', OWNER_ID);

    // Non-owner and system messages rejected/ignored
    const strangerStop = makeDmMessage(STRANGER_ID, 'stop hacked');
    await handleDmMessage(strangerStop.message, deps);
    expect(strangerStop.replies[0]?.content).toContain('not authorized');

    const systemStop = makeDmMessage(OWNER_ID, 'stop spoof', { system: true });
    await handleDmMessage(systemStop.message, deps);
    expect(systemStop.replies).toHaveLength(0);
    expect(deps.emergencyStop.isActive()).toBe(false);

    // Owner DM stop
    const ownerStop = makeDmMessage(OWNER_ID, 'stop urgent fix');
    await handleDmMessage(ownerStop.message, deps);
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(existsSync(sentinelPath)).toBe(true);
    expect(ownerStop.replies[0]?.flags).toBeUndefined();

    // Owner DM status
    const ownerStatus = makeDmMessage(OWNER_ID, 'status');
    await handleDmMessage(ownerStatus.message, deps);
    expect(ownerStatus.replies[0]?.content).toContain('ACTIVE');
    expect(ownerStatus.replies[0]?.flags).toBeUndefined();

    // Step 1 resume + DM cancel preserves stop and CLI challenge isolation
    const cliChallenge = deps.emergencyStop.requestResume('local-operator', 'cli');
    expect(cliChallenge.ok).toBe(true);

    const step1Cancel = makeDmMessage(OWNER_ID, 'resume');
    await handleDmMessage(step1Cancel.message, deps);
    const cancelledCode = step1Cancel.replies[0]?.content.match(/confirm ([A-Z2-9]{6})/)?.[1] ?? '';
    await handleDmMessage(makeDmMessage(OWNER_ID, 'cancel').message, deps);
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(deps.emergencyStop.confirmResume(OWNER_ID, cancelledCode, 'dm').ok).toBe(false);

    // Step 1 -> Step 2 resume succeeds
    const step1 = makeDmMessage(OWNER_ID, 'resume');
    await handleDmMessage(step1.message, deps);
    const codeMatch = step1.replies[0]?.content.match(/confirm ([A-Z2-9]{6})/);
    const step2 = makeDmMessage(OWNER_ID, `confirm ${codeMatch?.[1]}`);
    await handleDmMessage(step2.message, deps);
    expect(deps.emergencyStop.isActive()).toBe(false);
    expect(existsSync(sentinelPath)).toBe(false);

    const guild = deps.guildSettings.get(GUILD_ID);
    expect(guild.observationEnabled).toBe(true);
    expect(guild.quietMode).toBe(true);
    expect(guild.roastLevel).toBe(3);
    expect(deps.channelAllowlist.isAllowed(GUILD_ID, '555')).toBe(true);
  });

  it('rejects DM controls when DISCORD_OWNER_ID is unset and supports DM confirm/cancel buttons', async () => {
    const noOwner = setupTempDeps({ ownerId: '' });
    const dmNoOwner = makeDmMessage(OWNER_ID, 'stop test');
    await handleDmMessage(dmNoOwner.message, noOwner.deps);
    expect(dmNoOwner.replies[0]?.content).toContain('not authorized');
    expect(noOwner.deps.emergencyStop.isActive()).toBe(false);

    const { deps } = setupTempDeps();
    await handleDmMessage(makeDmMessage(OWNER_ID, 'stop maintenance').message, deps);
    const req1 = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(req1.ok).toBe(true);
    if (!req1.ok) return;

    const cancelUpdates: Array<{ content: string; components?: unknown[] }> = [];
    const cancelBtn = {
      customId: `${DM_EMERGENCY_CANCEL_PREFIX}${req1.challenge.id}`,
      user: { id: OWNER_ID },
      inGuild: () => false,
      isChatInputCommand: () => false,
      isButton: () => true,
      update: async (payload: { content: string; components?: unknown[] }) => {
        cancelUpdates.push(payload);
        return undefined;
      },
      reply: async () => undefined,
    } as unknown as ButtonInteraction;

    await handleInteraction(cancelBtn as unknown as Interaction, deps);
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(cancelUpdates[0]?.content).toContain('cancelled');

    const req2 = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(req2.ok).toBe(true);
    if (!req2.ok) return;

    const confirmUpdates: Array<{ content: string; components?: unknown[] }> = [];
    const confirmBtn = {
      customId: `${DM_EMERGENCY_CONFIRM_PREFIX}${req2.challenge.id}`,
      user: { id: OWNER_ID },
      inGuild: () => false,
      isChatInputCommand: () => false,
      isButton: () => true,
      update: async (payload: { content: string; components?: unknown[] }) => {
        confirmUpdates.push(payload);
        return undefined;
      },
      reply: async () => undefined,
    } as unknown as ButtonInteraction;

    await handleInteraction(confirmBtn as unknown as Interaction, deps);
    expect(deps.emergencyStop.isActive()).toBe(false);
    expect(confirmUpdates[0]?.content).toContain('CLEARED');
  });

  it('rejects expired, cross-source, and epoch-stale resume challenges, and keeps SQLite halted atomically if audit fails', async () => {
    const { deps, dbPath } = setupTempDeps({ challengeTtlMs: 15 });

    deps.emergencyStop.activate(OWNER_ID, 'initial stop', null, 'dm', 'owner');
    const req = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(req.ok).toBe(true);
    if (!req.ok) return;

    // Cross-source rejection (dm code rejected on cli)
    expect(deps.emergencyStop.confirmResume(OWNER_ID, req.challenge.code, 'cli').ok).toBe(false);

    // Epoch invalidation when re-activated before confirm
    const reqEpoch = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(reqEpoch.ok).toBe(true);
    deps.emergencyStop.activate(OWNER_ID, 'second stop', null, 'dm', 'owner');
    if (reqEpoch.ok) {
      expect(deps.emergencyStop.confirmResume(OWNER_ID, reqEpoch.challenge.code, 'dm').ok).toBe(false);
    }

    // Expired challenge rejected
    const expiring = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(expiring.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (expiring.ok) {
      const expiredRes = deps.emergencyStop.confirmResume(OWNER_ID, expiring.challenge.code, 'dm');
      expect(expiredRes.ok).toBe(false);
      expect(deps.emergencyStop.isActive()).toBe(true);
    }

    // Atomic rollback: if audit.record throws during confirmResume, bot_state in SQLite stays active across reopen!
    const valid = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(valid.ok).toBe(true);
    const mutableAudit = deps.audit as unknown as { record: () => void };
    const originalRecord = mutableAudit.record.bind(deps.audit);
    mutableAudit.record = () => {
      throw new Error('forced audit write failure');
    };

    if (valid.ok) {
      const failedResume = deps.emergencyStop.confirmResume(OWNER_ID, valid.challenge.code, 'dm');
      expect(failedResume.ok).toBe(false);
      expect(deps.emergencyStop.isActive()).toBe(true);
    }
    mutableAudit.record = originalRecord;

    const verifyDb = openDatabase({ path: dbPath });
    try {
      const row = new BotStateStore(verifyDb).get('emergency_stop');
      expect(row).toBeTruthy();
      expect(JSON.parse(row ?? '{}').active).toBe(true);
    } finally {
      closeDatabase(verifyDb);
    }
  });
});

describe('LocalControlServer, ACLs, syncExternalHalt, and host CLI fallback', () => {
  it('enforces Host header and bearer token, restricts ACLs, and immediately aborts queued Ollama work via IPC', async () => {
    const { deps, dir, dbPath, runtimeFilePath, sentinelPath } = setupTempDeps();

    const server = new LocalControlServer(deps.emergencyStop, {
      runtimeFilePath,
      dbPath,
      startedAt: deps.startedAt,
      logger: deps.logger,
    });
    const port = await server.start();
    cleanups.push(() => server.stop());

    expect(existsSync(runtimeFilePath)).toBe(true);
    if (process.platform === 'win32') {
      const acl = execFileSync('icacls', [runtimeFilePath], { encoding: 'utf8', windowsHide: true });
      expect(acl).not.toContain('BUILTIN\\Users');
      expect(acl).not.toContain('Authenticated Users');
    } else {
      expect(statSync(runtimeFilePath).mode & 0o777).toBe(0o600);
    }

    // Rejects unauthorized IPC calls and disallowed Host headers
    const unauth = await fetch(`http://127.0.0.1:${port}/control/emergency/stop`, { method: 'POST' });
    expect(unauth.status).toBe(401);

    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: '/control/status',
          method: 'GET',
          headers: { host: 'evil.example:1234', authorization: `Bearer ${server.authToken}` },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on('error', reject);
      req.end();
    });
    expect(badHostStatus).toBe(403);

    // Start an in-flight Ollama request + queued task
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((url: Parameters<typeof globalThis.fetch>[0], init?: { signal?: AbortSignal }) => {
      if (String(url).includes('127.0.0.1')) {
        return originalFetch(url, init);
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }) as typeof globalThis.fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });

    let queuedRan = false;
    const inflightHealth = deps.ollama.health();
    const queuedTask = deps.ollama.enqueue(async () => {
      queuedRan = true;
      return 'done';
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    // CLI stop delivers immediate IPC halt to running process
    const stopRes = await runEmergencyCli(['stop', 'runaway', 'cpu'], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(stopRes.exitCode).toBe(0);
    expect(stopRes.output).toContain('live IPC');
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(existsSync(sentinelPath)).toBe(true);

    const healthAfter = await inflightHealth;
    expect(healthAfter.available).toBe(false);
    await expect(queuedTask).rejects.toThrow(/emergency stop/i);
    expect(queuedRan).toBe(false);

    // CLI 2-step resume (verify ACLs on sentinel and challenge files too)
    if (process.platform === 'win32') {
      const sentinelAcl = execFileSync('icacls', [sentinelPath], { encoding: 'utf8', windowsHide: true });
      expect(sentinelAcl).not.toContain('BUILTIN\\Users');
      expect(sentinelAcl).not.toContain('Authenticated Users');
    } else {
      expect(statSync(sentinelPath).mode & 0o777).toBe(0o600);
    }

    const resumeStep1 = await runEmergencyCli(['resume'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
    expect(resumeStep1.exitCode).toBe(0);
    expect(deps.emergencyStop.isActive()).toBe(true);

    const challengePath = join(dir, 'emergency-resume-challenge.json');
    expect(existsSync(challengePath)).toBe(true);
    if (process.platform === 'win32') {
      const challengeAcl = execFileSync('icacls', [challengePath], { encoding: 'utf8', windowsHide: true });
      expect(challengeAcl).not.toContain('BUILTIN\\Users');
      expect(challengeAcl).not.toContain('Authenticated Users');
    } else {
      expect(statSync(challengePath).mode & 0o777).toBe(0o600);
    }

    const code = resumeStep1.output.match(/--confirm ([A-Z2-9]{6})/)?.[1];
    expect(code).toBeTruthy();

    const resumeStep2 = await runEmergencyCli(['resume', '--confirm', code ?? ''], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(resumeStep2.exitCode).toBe(0);
    expect(resumeStep2.output).toContain('live IPC');
    expect(deps.emergencyStop.isActive()).toBe(false);
    expect(existsSync(sentinelPath)).toBe(false);
  });

  it('writes sentinel BEFORE opening SQLite, handles stale runtime descriptors, and triggers syncExternalHalt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-cli-stale-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Corrupt directory path pretending to be SQLite DB: CLI stop MUST still write EMERGENCY_STOP.lock!
    const badDbPath = join(dir, 'corrupt.db');
    mkdirSync(badDbPath); // directory at DB path forces SQLite open failure
    const sentinel = join(dir, 'EMERGENCY_STOP.lock');
    const stopWithBrokenDb = await runEmergencyCli(['stop', 'corrupt', 'db'], {
      DATABASE_PATH: badDbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(stopWithBrokenDb.exitCode).toBe(0);
    expect(stopWithBrokenDb.output).toContain('sentinel lockfile');
    expect(existsSync(sentinel)).toBe(true);

    // 2. Stale runtime descriptor pointing to a dead PID and a random local 401 server still falls back cleanly!
    const validSubdir = join(dir, 'valid');
    const validDbPath = join(validSubdir, 'ayyoo.db');
    const validRuntimePath = join(validSubdir, 'control-runtime.json');
    const validSentinel = join(validSubdir, 'EMERGENCY_STOP.lock');

    const decoy = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unrelated service"}');
    });
    await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => decoy.close(() => resolve())));
    const decoyPort = (decoy.address() as AddressInfo).port;

    mkdirSync(validSubdir, { recursive: true });
    writeFileSync(
      validRuntimePath,
      JSON.stringify({ pid: 999999, port: decoyPort, token: 'dead-token', dbPath: validDbPath, startedAt: new Date().toISOString() }),
    );

    const staleStop = await runEmergencyCli(['stop', 'stale', 'descriptor'], {
      DATABASE_PATH: validDbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(staleStop.exitCode).toBe(0);
    expect(staleStop.output).toContain('sentinel fallback');
    expect(existsSync(validSentinel)).toBe(true);

    const step1 = await runEmergencyCli(['resume'], { DATABASE_PATH: validDbPath, DISCORD_OWNER_ID: OWNER_ID });
    expect(step1.exitCode).toBe(0);
    const code = step1.output.match(/--confirm ([A-Z2-9]{6})/)?.[1] ?? '';
    const step2 = await runEmergencyCli(['resume', '--confirm', code], {
      DATABASE_PATH: validDbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(step2.exitCode).toBe(0);
    expect(existsSync(validSentinel)).toBe(false);

    // 3. External lockfile triggers syncExternalHalt() and fires halt listeners immediately
    const tempEnv = setupTempDeps();
    let haltCount = 0;
    tempEnv.deps.emergencyStop.onHalt(() => {
      haltCount += 1;
    });
    writeFileSync(tempEnv.sentinelPath, JSON.stringify({ active: true, reason: 'external sentinel' }));
    expect(tempEnv.deps.emergencyStop.syncExternalHalt()).toBe(true);
    expect(haltCount).toBe(1);
    expect(tempEnv.deps.emergencyStop.isActive()).toBe(true);
  });

  it('fails closed on SQLite errors during read and resume', async () => {
    const { dir } = setupTempDeps();

    const brokenState = {
      get: () => {
        throw new Error('SQLITE_BUSY');
      },
      set: () => {
        throw new Error('SQLITE_FULL');
      },
      delete: () => undefined,
    } as unknown as BotStateStore;
    const brokenAudit = {
      record: () => {
        throw new Error('SQLITE_FULL');
      },
    } as unknown as AuditLog;

    const failClosedService = new EmergencyStopService(brokenState, brokenAudit, {
      sentinelPath: join(dir, 'FAIL_CLOSED.lock'),
    });
    expect(failClosedService.isActive()).toBe(true);

    let halted = false;
    failClosedService.onHalt(() => {
      halted = true;
    });
    const act = failClosedService.activate(OWNER_ID, 'disk full');
    expect(halted).toBe(true);
    expect(act.persistedToDb).toBe(false);
    expect(act.sentinelWritten).toBe(true);

    const req = failClosedService.requestResume(OWNER_ID, 'dm');
    expect(req.ok).toBe(true);
    if (req.ok) {
      const denied = failClosedService.confirmResume(OWNER_ID, req.challenge.code, 'dm');
      expect(denied.ok).toBe(false);
      expect(failClosedService.isActive()).toBe(true);
    }
  });
});

describe('Final hardening: Windows ACL failure, offline resume semantics, live-PID fallback, sentinel rollback, and DM/CLI isolation', () => {
  it('throws on Windows icacls ACL failure, cleans up temp files, and preserves existing target files without installing unsecured files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-acl-fail-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const logs: string[] = [];
    const logger = createLogger('error', {
      destination: {
        write(message: string) {
          logs.push(message);
        },
      },
    });

    // 1. Direct restrictWindowsAcl throws and logs error instead of continuing silently
    expect(() =>
      restrictWindowsAcl(join(dir, 'sample.txt'), logger, () => {
        throw new Error('icacls denied');
      }),
    ).toThrow(/Failed to restrict Windows NTFS ACL/);
    expect(logs.join('\n')).toContain('aborting installation');

    // 2. New target file is NOT created and temp file IS cleaned up when permission/ACL restriction fails
    const newSecretPath = join(dir, 'control-runtime.json');
    expect(() =>
      writePrivateFileAtomic(newSecretPath, '{"token":"secret"}', {
        logger,
        enforcePermissions: (tempPath) => restrictWindowsAcl(tempPath, logger, () => {
          throw new Error('simulated icacls exit 5');
        }),
      }),
    ).toThrow(/Failed to restrict Windows NTFS ACL/);
    expect(existsSync(newSecretPath)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);

    // 3. On Windows specifically, failing runAclCommand through default win32 path cleans up temp and preserves existing target
    const existingPath = join(dir, 'existing-runtime.json');
    writeFileSync(existingPath, '{"token":"previous-valid"}', 'utf8');
    if (process.platform === 'win32') {
      expect(() =>
        writePrivateFileAtomic(existingPath, '{"token":"unsecured-new"}', {
          logger,
          runAclCommand: () => {
            throw new Error('icacls binary error');
          },
        }),
      ).toThrow(/Failed to restrict Windows NTFS ACL/);
      expect(readFileSync(existingPath, 'utf8')).toBe('{"token":"previous-valid"}');
      expect(readdirSync(dir)).toEqual(['existing-runtime.json']);
    }

    // 4. POSIX chmodSync behavior / valid atomic write still works cleanly and leaves zero temp files
    const okPath = join(dir, 'valid-secret.json');
    writePrivateFileAtomic(okPath, '{"token":"ok"}', { logger });
    expect(existsSync(okPath)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['existing-runtime.json', 'valid-secret.json']);
    if (process.platform !== 'win32') {
      expect(statSync(okPath).mode & 0o777).toBe(0o600);
    }

    // 5. LocalControlServer refuses to expose a listening port if runtime descriptor creation fails
    const blockerFile = join(dir, 'blocker-file');
    writeFileSync(blockerFile, 'not-a-directory', 'utf8');
    const { deps } = setupTempDeps();
    const controlServer = new LocalControlServer(deps.emergencyStop, {
      runtimeFilePath: join(blockerFile, 'control-runtime.json'),
      dbPath: deps.config.database.path,
      startedAt: deps.startedAt,
      logger: deps.logger,
    });
    await expect(controlServer.start()).rejects.toThrow();
    expect(controlServer.port).toBeNull();
  });

  it('warns when offline CLI resume clears disk state while a running bot retains volatileActive fail-closed', async () => {
    const { deps, dbPath, sentinelPath } = setupTempDeps();

    // Activate stop directly on running service with NO LocalControlServer IPC available
    deps.emergencyStop.activate(OWNER_ID, 'offline resume check', null, 'dm', 'owner');
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(existsSync(sentinelPath)).toBe(true);

    const step1 = await runEmergencyCli(['resume'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
    expect(step1.exitCode).toBe(0);
    expect(step1.output).toContain('offline fallback');
    expect(step1.output).toContain('restarting the bot');
    const code = step1.output.match(/--confirm ([A-Z2-9]{6})/)?.[1] ?? '';
    expect(code).toBeTruthy();

    const step2 = await runEmergencyCli(['resume', '--confirm', code], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(step2.exitCode).toBe(0);
    expect(step2.output).toContain('has NOT resumed');
    expect(step2.output).toContain('restarting the bot may be necessary');
    expect(existsSync(sentinelPath)).toBe(false);

    // Running bot process retains fail-closed volatileActive in RAM until restarted
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(deps.emergencyStop.status().active).toBe(true);

    // Simulated process restart loads cleared disk state cleanly
    const restartedService = new EmergencyStopService(new BotStateStore(deps.db), deps.audit, {
      sentinelPath,
      db: deps.db,
    });
    expect(restartedService.isActive()).toBe(false);
  });

  it('falls back cleanly to offline SQLite/sentinel on live-PID recycled-port HTTP 401/403/404/405 responses', async () => {
    for (const statusCode of [401, 403, 404, 405] as const) {
      const dir = mkdtempSync(join(tmpdir(), `ayyoo-recycled-${statusCode}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const dbPath = join(dir, 'ayyoo.db');
      const runtimePath = join(dir, 'control-runtime.json');
      const sentinelPath = join(dir, 'EMERGENCY_STOP.lock');

      const db = openDatabase({ path: dbPath });
      const service = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), { sentinelPath, db });
      service.activate(OWNER_ID, `recycled-${statusCode}`, null, 'cli', 'local_operator');
      closeDatabase(db);

      const decoy = createServer((_req, res) => {
        res.writeHead(statusCode, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `http-${statusCode}` }));
      });
      await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => decoy.close(() => resolve())));
      const port = (decoy.address() as AddressInfo).port;

      // Use process.pid so isPidAlive() passes and HTTP 401/403/404/405 fallback path actually runs
      writeFileSync(
        runtimePath,
        JSON.stringify({
          pid: process.pid,
          port,
          token: 'stale-token',
          dbPath,
          startedAt: new Date().toISOString(),
        }),
      );

      const step1 = await runEmergencyCli(['resume'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
      expect(step1.exitCode).toBe(0);
      expect(step1.output).toContain(`PID ${process.pid}`);
      const code = step1.output.match(/--confirm ([A-Z2-9]{6})/)?.[1] ?? '';
      expect(code).toBeTruthy();

      const step2 = await runEmergencyCli(['resume', '--confirm', code], {
        DATABASE_PATH: dbPath,
        DISCORD_OWNER_ID: OWNER_ID,
      });
      expect(step2.exitCode).toBe(0);
      expect(step2.output).toContain(`PID ${process.pid}`);
      expect(step2.output).toContain('has NOT resumed');
      expect(existsSync(sentinelPath)).toBe(false);
    }
  });

  it('keeps SQLite and sentinel active fail-closed with rollback audit if sentinel deletion fails during confirmResume()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ayyoo-unlink-fail-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const dbPath = join(dir, 'ayyoo.db');
    const sentinelPath = join(dir, 'EMERGENCY_STOP.lock');
    const db = openDatabase({ path: dbPath });
    const audit = new AuditLog(db);
    const service = new EmergencyStopService(new BotStateStore(db), audit, {
      sentinelPath,
      db,
      unlinkFile: () => {
        throw new Error('EACCES: sentinel locked');
      },
    });

    service.activate(OWNER_ID, 'lock test', null, 'dm', 'owner');
    const req = service.requestResume(OWNER_ID, 'dm');
    expect(req.ok).toBe(true);
    if (!req.ok) return;

    const failedConfirm = service.confirmResume(OWNER_ID, req.challenge.code, 'dm', null, 'owner');
    expect(failedConfirm.ok).toBe(false);
    expect(service.isActive()).toBe(true);
    expect(existsSync(sentinelPath)).toBe(true);
    expect(audit.recent(1)[0]?.action).toBe('emergency_stop.resume_rollback');
    closeDatabase(db);

    // Reopening from disk still reads active fail-closed
    const reopenedDb = openDatabase({ path: dbPath });
    try {
      const row = new BotStateStore(reopenedDb).get('emergency_stop');
      expect(JSON.parse(row ?? '{}').active).toBe(true);
      const reopenedService = new EmergencyStopService(new BotStateStore(reopenedDb), new AuditLog(reopenedDb), {
        sentinelPath,
        db: reopenedDb,
      });
      expect(reopenedService.isActive()).toBe(true);
    } finally {
      closeDatabase(reopenedDb);
    }
  });

  it('preserves pending CLI challenge file and confirmation capability after DM text and button cancellations', async () => {
    const { deps, dbPath, challengeFilePath, sentinelPath } = setupTempDeps();

    deps.emergencyStop.activate(OWNER_ID, 'isolation test', null, 'cli', 'local_operator');
    const cliReq = deps.emergencyStop.requestResume(OWNER_ID, 'cli');
    expect(cliReq.ok).toBe(true);
    if (!cliReq.ok) return;
    expect(existsSync(challengeFilePath)).toBe(true);

    // DM text resume -> cancel must NOT remove or invalidate CLI challenge
    await handleDmMessage(makeDmMessage(OWNER_ID, 'resume').message, deps);
    await handleDmMessage(makeDmMessage(OWNER_ID, 'cancel').message, deps);
    expect(existsSync(challengeFilePath)).toBe(true);

    // DM button resume -> cancel must NOT remove or invalidate CLI challenge
    const dmBtnReq = deps.emergencyStop.requestResume(OWNER_ID, 'dm');
    expect(dmBtnReq.ok).toBe(true);
    if (!dmBtnReq.ok) return;
    const cancelBtn = {
      customId: `${DM_EMERGENCY_CANCEL_PREFIX}${dmBtnReq.challenge.id}`,
      user: { id: OWNER_ID },
      inGuild: () => false,
      isChatInputCommand: () => false,
      isButton: () => true,
      update: async () => undefined,
      reply: async () => undefined,
    } as unknown as ButtonInteraction;
    await handleInteraction(cancelBtn as unknown as Interaction, deps);

    expect(existsSync(challengeFilePath)).toBe(true);
    expect(deps.emergencyStop.isActive()).toBe(true);

    // CLI confirmation still succeeds via CLI fallback / disk challenge!
    const cliConfirm = await runEmergencyCli(['resume', '--confirm', cliReq.challenge.code], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(cliConfirm.exitCode).toBe(0);
    expect(existsSync(sentinelPath)).toBe(false);
    expect(existsSync(challengeFilePath)).toBe(false);

    // Cross-process re-trigger still invalidates an older CLI challenge via activationId
    deps.emergencyStop.activate(OWNER_ID, 'stop 1', null, 'cli', 'local_operator');
    const firstCli = deps.emergencyStop.requestResume(OWNER_ID, 'cli');
    expect(firstCli.ok).toBe(true);
    if (!firstCli.ok) return;
    const savedChallengeJson = readFileSync(challengeFilePath, 'utf8');
    deps.emergencyStop.activate(OWNER_ID, 'stop 2', null, 'dm', 'owner');
    writeFileSync(challengeFilePath, savedChallengeJson, 'utf8');

    const staleConfirm = await runEmergencyCli(['resume', '--confirm', firstCli.challenge.code], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(staleConfirm.exitCode).toBe(1);
    expect(staleConfirm.output).toContain('re-triggered');
    expect(existsSync(sentinelPath)).toBe(true);
  });
});

describe('Conditional acceptance remediation: M1 CLI status consistency, M2 HTTP response validation, CLI stop/challenge hardening', () => {
  it('M1: offline CLI status never misrepresents disk state as resumed live process state', async () => {
    const { deps, dbPath, sentinelPath, runtimeFilePath } = setupTempDeps();

    // Activate halt on running service WITHOUT IPC server running
    deps.emergencyStop.activate(OWNER_ID, 'm1 status check', null, 'dm', 'owner');
    const step1 = await runEmergencyCli(['resume'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
    expect(step1.exitCode).toBe(0);
    const code = step1.output.match(/--confirm ([A-Z2-9]{6})/)?.[1] ?? '';
    const step2 = await runEmergencyCli(['resume', '--confirm', code], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(step2.exitCode).toBe(0);
    expect(existsSync(sentinelPath)).toBe(false);
    expect(deps.emergencyStop.isActive()).toBe(true); // Running process remains halted!

    // 1. Subsequent offline `status` with NO descriptor distinguishes disk state from unconfirmed live process
    const statusNoDescriptor = await runEmergencyCli(['status'], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(statusNoDescriptor.exitCode).toBe(0);
    expect(statusNoDescriptor.output).toContain('Disk/SQLite emergency state: inactive');
    expect(statusNoDescriptor.output).toContain('live process state unconfirmed');
    expect(statusNoDescriptor.output).toContain('retains volatileActive until restarted');

    // 2. When a live PID descriptor exists (process.pid) whose IPC is unreachable, CLI status warns live process state is UNKNOWN / may be halted
    writeFileSync(
      runtimeFilePath,
      JSON.stringify({
        pid: process.pid,
        port: 1, // unreachable port
        token: 'dead',
        dbPath,
        startedAt: new Date().toISOString(),
      }),
    );
    const statusWithLivePid = await runEmergencyCli(['status'], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(statusWithLivePid.exitCode).toBe(0);
    expect(statusWithLivePid.output).toContain(`Live PID ${process.pid}`);
    expect(statusWithLivePid.output).toContain('live process state UNKNOWN');
    expect(statusWithLivePid.output).toContain('volatileActive');
    expect(statusWithLivePid.output).toContain('restart the bot');
  });

  it('M2: CLI falls back cleanly on recycled-port HTTP 200 {}, 500 JSON, and HTML/empty 401/404 while preserving genuine 409 rejections', async () => {
    const decoyCases: Array<{
      readonly label: string;
      readonly status: number;
      readonly contentType: string;
      readonly body: string;
    }> = [
      { label: '200-empty-object', status: 200, contentType: 'application/json', body: '{}' },
      { label: '500-json', status: 500, contentType: 'application/json', body: '{"error":"internal crash"}' },
      { label: '401-html', status: 401, contentType: 'text/html', body: '<html><body>Unauthorized</body></html>' },
      { label: '404-empty', status: 404, contentType: 'text/plain', body: '' },
    ];

    for (const entry of decoyCases) {
      const dir = mkdtempSync(join(tmpdir(), `ayyoo-m2-${entry.label}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const dbPath = join(dir, 'ayyoo.db');
      const runtimePath = join(dir, 'control-runtime.json');
      const sentinelPath = join(dir, 'EMERGENCY_STOP.lock');

      const db = openDatabase({ path: dbPath });
      const service = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), { sentinelPath, db });
      service.activate(OWNER_ID, `m2-${entry.label}`, null, 'cli', 'local_operator');
      closeDatabase(db);

      const decoy = createServer((_req, res) => {
        res.writeHead(entry.status, { 'content-type': entry.contentType });
        res.end(entry.body);
      });
      await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => decoy.close(() => resolve())));
      const port = (decoy.address() as AddressInfo).port;

      writeFileSync(
        runtimePath,
        JSON.stringify({
          pid: process.pid,
          port,
          token: 'stale-token',
          dbPath,
          startedAt: new Date().toISOString(),
        }),
      );

      const step1 = await runEmergencyCli(['resume'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
      expect(step1.exitCode).toBe(0);
      expect(step1.output).toContain('offline fallback');
      const code = step1.output.match(/--confirm ([A-Z2-9]{6})/)?.[1] ?? '';
      expect(code).toBeTruthy();

      const step2 = await runEmergencyCli(['resume', '--confirm', code], {
        DATABASE_PATH: dbPath,
        DISCORD_OWNER_ID: OWNER_ID,
      });
      expect(step2.exitCode).toBe(0);
      expect(existsSync(sentinelPath)).toBe(false);
    }

    // Security check: genuine AYYOO LocalControlServer 409 rejection (wrong confirmation code) is NOT bypassed to offline fallback!
    const { deps, dbPath, runtimeFilePath, sentinelPath } = setupTempDeps();
    const server = new LocalControlServer(deps.emergencyStop, {
      runtimeFilePath,
      dbPath,
      startedAt: deps.startedAt,
      logger: deps.logger,
    });
    await server.start();
    cleanups.push(() => server.stop());

    await runEmergencyCli(['stop', 'real-409-check'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
    await runEmergencyCli(['resume'], { DATABASE_PATH: dbPath, DISCORD_OWNER_ID: OWNER_ID });
    const badConfirm = await runEmergencyCli(['resume', '--confirm', 'ZZZZZZ'], {
      DATABASE_PATH: dbPath,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(badConfirm.exitCode).toBe(1);
    expect(badConfirm.output).toContain('No valid');
    expect(deps.emergencyStop.isActive()).toBe(true);
    expect(existsSync(sentinelPath)).toBe(true);
  });

  it('reports sentinel vs SQLite persistence independently on CLI stop (offline & live IPC) and cleans up CLI challenge memory on ACL failure', async () => {
    // 1. Offline CLI stop where sentinel creation fails (directory occupies sentinel path) while SQLite succeeds
    const dir1 = mkdtempSync(join(tmpdir(), 'ayyoo-sentinel-dir-'));
    cleanups.push(() => rmSync(dir1, { recursive: true, force: true }));
    const dbPath1 = join(dir1, 'ayyoo.db');
    const blockingSentinelDir = join(dir1, 'EMERGENCY_STOP.lock');
    mkdirSync(blockingSentinelDir);

    const stopPartial = await runEmergencyCli(['stop', 'sentinel blocked'], {
      DATABASE_PATH: dbPath1,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(stopPartial.exitCode).toBe(0);
    expect(stopPartial.output).toContain('local DB fallback (sentinel FAILED)');
    expect(stopPartial.output).toContain('Sentinel: FAILED');
    expect(stopPartial.output).toContain('SQLite: OK');
    expect(stopPartial.output).not.toContain('local DB + sentinel fallback');

    // 2. Live IPC stop where sentinel persistence failed on the running server warns explicitly about sentinel
    const dir2 = mkdtempSync(join(tmpdir(), 'ayyoo-ipc-sentinel-fail-'));
    cleanups.push(() => rmSync(dir2, { recursive: true, force: true }));
    const dbPath2 = join(dir2, 'ayyoo.db');
    const runtimePath2 = join(dir2, 'control-runtime.json');
    const blockedSentinel2 = join(dir2, 'EMERGENCY_STOP.lock');
    mkdirSync(blockedSentinel2);

    const db2 = openDatabase({ path: dbPath2 });
    cleanups.push(() => closeDatabase(db2));
    const service2 = new EmergencyStopService(new BotStateStore(db2), new AuditLog(db2), {
      sentinelPath: blockedSentinel2,
      db: db2,
    });
    const server2 = new LocalControlServer(service2, {
      runtimeFilePath: runtimePath2,
      dbPath: dbPath2,
      startedAt: Date.now(),
    });
    await server2.start();
    cleanups.push(() => server2.stop());

    const ipcStopPartial = await runEmergencyCli(['stop', 'ipc sentinel blocked'], {
      DATABASE_PATH: dbPath2,
      DISCORD_OWNER_ID: OWNER_ID,
    });
    expect(ipcStopPartial.exitCode).toBe(0);
    expect(ipcStopPartial.output).toContain('Sentinel: FAILED, SQLite: OK');
    expect(ipcStopPartial.output).toContain('EMERGENCY_STOP.lock sentinel write failed');

    // 3. CLI challenge-file ACL failure deletes challenge from memory cleanly and writes zero disk files
    const dir3 = mkdtempSync(join(tmpdir(), 'ayyoo-challenge-acl-'));
    cleanups.push(() => rmSync(dir3, { recursive: true, force: true }));
    const challengePath3 = join(dir3, 'emergency-resume-challenge.json');
    let capturedCode = '';

    const db3 = openDatabase({ path: join(dir3, 'ayyoo.db') });
    cleanups.push(() => closeDatabase(db3));
    const service3 = new EmergencyStopService(new BotStateStore(db3), new AuditLog(db3), {
      sentinelPath: join(dir3, 'EMERGENCY_STOP.lock'),
      challengeFilePath: challengePath3,
      db: db3,
      writePrivateFile: (path, content, options) => {
        const parsed = JSON.parse(content) as { code?: string };
        capturedCode = parsed.code ?? '';
        return writePrivateFileAtomic(path, content, {
          ...options,
          enforcePermissions: (tempPath) =>
            restrictWindowsAcl(tempPath, options?.logger, () => {
              throw new Error('simulated icacls exit 5');
            }),
        });
      },
    });

    service3.activate(OWNER_ID, 'acl challenge test', null, 'cli', 'local_operator');
    const failedReq = service3.requestResume(OWNER_ID, 'cli');
    expect(failedReq.ok).toBe(false);
    expect(capturedCode).toMatch(/^[A-Z2-9]{6}$/);
    expect(existsSync(challengePath3)).toBe(false);
    expect(readdirSync(dir3).filter((name) => name.includes('.tmp'))).toEqual([]);
    // In-memory challenge was deleted so replaying captured code fails
    expect(service3.confirmResume(OWNER_ID, capturedCode, 'cli').ok).toBe(false);
  });
});
