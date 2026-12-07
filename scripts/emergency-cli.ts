import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { DEFAULT_DATABASE_PATH, resolveDatabasePaths } from '../src/config/environment.js';
import { PHASE2A_DEFAULTS } from '../src/config/defaults.js';
import { AuditLog } from '../src/memory/audit-log.js';
import { BotStateStore } from '../src/memory/bot-state.js';
import { closeDatabase, openDatabase } from '../src/memory/database.js';
import { EmergencyStopService } from '../src/services/emergency-stop.js';
import type { ControlRuntimeDescriptor } from '../src/services/local-control-server.js';
import { writePrivateFileAtomic } from '../src/utils/secure-file.js';

export interface CliResult {
  readonly exitCode: number;
  readonly output: string;
}

interface ParsedArgs {
  readonly command: 'stop' | 'status' | 'resume' | 'help';
  readonly reason?: string;
  readonly confirmCode?: string;
}

export function parseEmergencyCliArgs(argv: readonly string[]): ParsedArgs {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    return { command: 'help' };
  }

  if (sub === 'status') {
    return { command: 'status' };
  }

  if (sub === 'stop') {
    const reason = rest.join(' ').trim();
    return reason ? { command: 'stop', reason } : { command: 'stop' };
  }

  if (sub === 'resume') {
    const confirmIdx = rest.indexOf('--confirm');
    const confirmCode = confirmIdx >= 0 ? rest[confirmIdx + 1] : undefined;
    return confirmCode ? { command: 'resume', confirmCode } : { command: 'resume' };
  }

  return { command: 'help' };
}

function readDescriptor(runtimeFilePath: string): ControlRuntimeDescriptor | null {
  if (!existsSync(runtimeFilePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(runtimeFilePath, 'utf8')) as Partial<ControlRuntimeDescriptor>;
    if (
      typeof parsed.port === 'number' &&
      parsed.port > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.pid === 'number' &&
      parsed.pid > 0
    ) {
      return parsed as ControlRuntimeDescriptor;
    }
    return null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

async function callLocalIpc(
  descriptor: ControlRuntimeDescriptor,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ ok: true; status: number; data: unknown } | { ok: false; error: string }> {
  try {
    const response = await fetch(`http://127.0.0.1:${descriptor.port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${descriptor.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(PHASE2A_DEFAULTS.localIpcTimeoutMs),
    });

    const raw = await response.text();
    if (!raw.trim()) {
      return { ok: false, error: `empty response body (HTTP ${response.status})` };
    }
    let data: unknown;
    try {
      data = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, error: `non-JSON response (HTTP ${response.status})` };
    }
    return { ok: true, status: response.status, data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

interface ValidStopIpcPayload {
  readonly state: { readonly active: boolean; readonly since: string | null; readonly reason: string | null };
  readonly persistedToDb: boolean;
  readonly sentinelWritten: boolean;
}

function isValidStopIpcResponse(status: number, data: unknown): data is ValidStopIpcPayload {
  return (
    status === 200 &&
    isRecord(data) &&
    isRecord(data.state) &&
    typeof data.state.active === 'boolean' &&
    typeof data.persistedToDb === 'boolean' &&
    typeof data.sentinelWritten === 'boolean'
  );
}

interface ValidStatusIpcPayload {
  readonly pid: number;
  readonly uptimeSeconds: number;
  readonly emergency: { readonly active: boolean; readonly since: string | null; readonly reason: string | null };
}

function isValidStatusIpcResponse(status: number, data: unknown): data is ValidStatusIpcPayload {
  return (
    status === 200 &&
    isRecord(data) &&
    typeof data.pid === 'number' &&
    typeof data.uptimeSeconds === 'number' &&
    isRecord(data.emergency) &&
    typeof data.emergency.active === 'boolean'
  );
}

type ValidResumeRequestIpcPayload =
  | {
      readonly ok: true;
      readonly challenge: { readonly code: string };
      readonly state: { readonly since: string | null; readonly reason: string | null };
    }
  | { readonly ok: false; readonly error: string };

function isValidResumeRequestIpcResponse(status: number, data: unknown): data is ValidResumeRequestIpcPayload {
  if (
    status === 200 &&
    isRecord(data) &&
    data.ok === true &&
    isRecord(data.challenge) &&
    typeof data.challenge.code === 'string' &&
    isRecord(data.state)
  ) {
    return true;
  }
  if (status === 409 && isRecord(data) && data.ok === false && typeof data.error === 'string') {
    return true;
  }
  return false;
}

type ValidResumeConfirmIpcPayload =
  | { readonly ok: true; readonly state: { readonly active: boolean } }
  | { readonly ok: false; readonly error: string };

function isValidResumeConfirmIpcResponse(status: number, data: unknown): data is ValidResumeConfirmIpcPayload {
  if (
    status === 200 &&
    isRecord(data) &&
    data.ok === true &&
    isRecord(data.state) &&
    typeof data.state.active === 'boolean'
  ) {
    return true;
  }
  if ((status === 400 || status === 409) && isRecord(data) && data.ok === false && typeof data.error === 'string') {
    return true;
  }
  return false;
}

export async function runEmergencyCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliResult> {
  const parsed = parseEmergencyCliArgs(argv);
  if (parsed.command === 'help') {
    return {
      exitCode: 0,
      output: [
        'Usage:',
        '  npm run emergency -- stop [reason]',
        '  npm run emergency -- status',
        '  npm run emergency -- resume',
        '  npm run emergency -- resume --confirm <CODE>',
      ].join('\n'),
    };
  }

  // Centralized resolution shared with the bot: same absolute DB, sentinel, challenge and
  // runtime descriptor paths regardless of the current working directory. When DATABASE_PATH
  // is unset the CLI uses the same absolute DEFAULT_DATABASE_PATH as the bot (never a
  // cwd-relative path), so both always target the same files.
  const dbPath = env.DATABASE_PATH && env.DATABASE_PATH.trim() !== '' ? env.DATABASE_PATH.trim() : DEFAULT_DATABASE_PATH;
  const paths = resolveDatabasePaths(dbPath);
  const resolvedDb = paths.dbPath;
  const sentinelPath = paths.sentinelPath ?? '';
  const challengePath = paths.challengeFilePath ?? '';
  const runtimePath = paths.runtimeFilePath ?? '';
  const actorId = env.DISCORD_OWNER_ID && env.DISCORD_OWNER_ID.trim() !== '' ? env.DISCORD_OWNER_ID.trim() : 'local-operator';

  const descriptor = readDescriptor(runtimePath);
  const liveDescriptor = descriptor && isPidAlive(descriptor.pid) ? descriptor : null;

  if (parsed.command === 'stop') {
    if (liveDescriptor) {
      const ipc = await callLocalIpc(liveDescriptor, 'POST', '/control/emergency/stop', {
        actorId,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      });
      if (ipc.ok && isValidStopIpcResponse(ipc.status, ipc.data)) {
        const result = ipc.data;
        const persistenceWarnings: string[] = [];
        if (!result.sentinelWritten) {
          persistenceWarnings.push('Warning: EMERGENCY_STOP.lock sentinel write failed.');
        }
        if (!result.persistedToDb) {
          persistenceWarnings.push('Warning: SQLite persistence failed.');
        }
        const warningLine =
          persistenceWarnings.length > 0
            ? ` ${persistenceWarnings.join(' ')} Live in-memory halt remains ACTIVE.`
            : '';
        return {
          exitCode: 0,
          output:
            `Emergency stop ACTIVE via live IPC (PID ${liveDescriptor.pid}) at ${result.state.since ?? 'now'}.` +
            (result.state.reason ? ` Reason: ${result.state.reason}.` : '') +
            ` Sentinel: ${result.sentinelWritten ? 'OK' : 'FAILED'}, SQLite: ${result.persistedToDb ? 'OK' : 'FAILED'}.` +
            warningLine,
        };
      }
    }

    // IPC missing, dead PID, or unreachable -> ALWAYS write EMERGENCY_STOP.lock FIRST before touching SQLite.
    const sentinelPayload = {
      active: true,
      since: new Date().toISOString(),
      actorId,
      reason: parsed.reason ? parsed.reason.slice(0, 200) : null,
      source: 'cli' as const,
      activationId: randomBytes(8).toString('hex'),
    };

    let sentinelWritten = false;
    let sentinelError: string | null = null;
    try {
      writePrivateFileAtomic(sentinelPath, JSON.stringify(sentinelPayload));
      sentinelWritten = true;
    } catch (error) {
      sentinelError = error instanceof Error ? error.message : String(error);
      // Continue to attempt SQLite fallback before failing.
      if (resolvedDb === ':memory:') {
        return {
          exitCode: 1,
          output: `Emergency stop failed: could not write sentinel (${sentinelError}).`,
        };
      }
    }

    let dbPersisted = false;
    let activateSentinelWritten = false;
    let dbError: string | null = null;
    try {
      const db = openDatabase({ path: dbPath });
      try {
        const service = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), {
          sentinelPath,
          challengeFilePath: challengePath,
          db,
        });
        const result = service.activate(actorId, parsed.reason, null, 'cli', 'local_operator');
        dbPersisted = result.persistedToDb;
        activateSentinelWritten = result.sentinelWritten;
      } finally {
        closeDatabase(db);
      }
    } catch (error) {
      dbError = error instanceof Error ? error.message : String(error);
    }

    const finalSentinelWritten = sentinelWritten || activateSentinelWritten;

    if (!finalSentinelWritten && !dbPersisted) {
      return {
        exitCode: 1,
        output: `Emergency stop FAILED: neither sentinel (${sentinelError ?? 'write failed'}) nor SQLite (${dbError ?? 'write failed'}) could be written.`,
      };
    }

    const livePidNote = liveDescriptor
      ? ` Warning: live PID ${liveDescriptor.pid} did not answer IPC; terminate PID ${liveDescriptor.pid} manually if hung.`
      : '';
    const modeLabel =
      finalSentinelWritten && dbPersisted
        ? 'local DB + sentinel fallback'
        : finalSentinelWritten
          ? 'sentinel lockfile fallback (SQLite FAILED)'
          : 'local DB fallback (sentinel FAILED)';
    const sentinelReport = `Sentinel: ${finalSentinelWritten ? 'OK' : `FAILED (${sentinelError ?? 'write failed'})`}`;
    const dbReport = `SQLite: ${dbPersisted ? 'OK' : `FAILED (${dbError ?? 'write failed'})`}`;

    return {
      exitCode: 0,
      output:
        `Emergency stop ACTIVE (${modeLabel}) at ${sentinelPayload.since}. ${sentinelReport}, ${dbReport}.` +
        `${livePidNote}`,
    };
  }

  if (parsed.command === 'status') {
    if (liveDescriptor) {
      const ipc = await callLocalIpc(liveDescriptor, 'GET', '/control/status');
      if (ipc.ok && isValidStatusIpcResponse(ipc.status, ipc.data)) {
        const payload = ipc.data;
        return {
          exitCode: 0,
          output:
            `Bot running (PID ${payload.pid}, uptime ${payload.uptimeSeconds}s). ` +
            `Emergency stop: ${payload.emergency.active ? `ACTIVE since ${payload.emergency.since ?? 'unknown'}` : 'inactive'}` +
            (payload.emergency.reason ? ` (${payload.emergency.reason})` : ''),
        };
      }
    }

    const db = openDatabase({ path: dbPath });
    try {
      const audit = new AuditLog(db);
      const service = new EmergencyStopService(new BotStateStore(db), audit, {
        sentinelPath,
        challengeFilePath: challengePath,
        db,
      });
      const diskStatus = service.status();
      const latestAudit = audit.recent(1)[0];
      const diskSummary = `Disk/SQLite emergency state: ${diskStatus.active ? `ACTIVE since ${diskStatus.since ?? 'unknown'}` : 'inactive'}${diskStatus.reason ? ` (${diskStatus.reason})` : ''}.`;

      if (liveDescriptor) {
        return {
          exitCode: 0,
          output: [
            `Live PID ${liveDescriptor.pid} is present, but IPC did not respond or failed validation (live process state UNKNOWN).`,
            diskSummary,
            'Warning: If a bot process is still running, it may retain an in-memory halt (volatileActive) and has NOT been confirmed resumed — verify via owner DM or restart the bot.',
          ].join('\n'),
        };
      }

      const offlineDeactivateNotice =
        !diskStatus.active &&
        latestAudit?.action === 'emergency_stop.deactivate' &&
        latestAudit.detail === 'offline_fallback'
          ? 'Note: Most recent deactivation ran via offline CLI fallback — any un-restarted running bot process retains volatileActive until restarted.'
          : 'Live process state: unknown (IPC unavailable / bot appears offline). Any running bot process must be confirmed via owner DM or restarted.';

      return {
        exitCode: 0,
        output: [
          'Bot offline / IPC unreachable (live process state unconfirmed).',
          diskSummary,
          offlineDeactivateNotice,
        ].join('\n'),
      };
    } finally {
      closeDatabase(db);
    }
  }

  // parsed.command === 'resume'
  if (!parsed.confirmCode) {
    if (liveDescriptor) {
      const ipc = await callLocalIpc(liveDescriptor, 'POST', '/control/emergency/resume/request', { actorId });
      if (ipc.ok && isValidResumeRequestIpcResponse(ipc.status, ipc.data)) {
        const res = ipc.data;
        if (!res.ok) {
          return { exitCode: 1, output: res.error || 'Could not initiate resume.' };
        }
        return {
          exitCode: 0,
          output: [
            'Two-Step Global Resume Confirmation (Step 1 of 2):',
            `  Stopped since: ${res.state.since ?? 'unknown'}`,
            `  Reason: ${res.state.reason ?? '(none)'}`,
            '  Guild observation, quiet mode, channel allowlists, and roast levels will NOT be changed.',
            `Run within 60s: npm run emergency -- resume --confirm ${res.challenge.code}`,
          ].join('\n'),
        };
      }
    }

    const db = openDatabase({ path: dbPath });
    try {
      const service = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), {
        sentinelPath,
        challengeFilePath: challengePath,
        db,
      });
      const req = service.requestResume(actorId, 'cli');
      if (!req.ok) {
        return { exitCode: 1, output: req.error };
      }
      const offlineNote = liveDescriptor
        ? `  Note: Live IPC did not respond on PID ${liveDescriptor.pid}. Step 2 clears disk state only; a running bot process will retain its in-memory halt until restarted.`
        : '  Note: Offline mode clears disk state only; if a bot process is still running, restarting the bot will be required before it resumes.';
      return {
        exitCode: 0,
        output: [
          'Two-Step Global Resume Confirmation (Step 1 of 2, offline fallback):',
          `  Stopped since: ${req.state.since ?? 'unknown'}`,
          `  Reason: ${req.state.reason ?? '(none)'}`,
          '  Guild observation, quiet mode, channel allowlists, and roast levels will NOT be changed.',
          offlineNote,
          `Run within 60s: npm run emergency -- resume --confirm ${req.challenge.code}`,
        ].join('\n'),
      };
    } finally {
      closeDatabase(db);
    }
  }

  // Step 2: --confirm <CODE>
  if (liveDescriptor) {
    const ipc = await callLocalIpc(liveDescriptor, 'POST', '/control/emergency/resume/confirm', {
      actorId,
      code: parsed.confirmCode,
    });
    if (ipc.ok && isValidResumeConfirmIpcResponse(ipc.status, ipc.data)) {
      const res = ipc.data;
      if (!res.ok) {
        return { exitCode: 1, output: res.error || 'Resume confirmation rejected.' };
      }
      return {
        exitCode: 0,
        output: `Emergency stop CLEARED via live IPC (PID ${liveDescriptor.pid}). Guild settings remain unchanged.`,
      };
    }
  }

  const db = openDatabase({ path: dbPath });
  try {
    const service = new EmergencyStopService(new BotStateStore(db), new AuditLog(db), {
      sentinelPath,
      challengeFilePath: challengePath,
      db,
    });
    const confirmed = service.confirmResume(
      actorId,
      parsed.confirmCode,
      'cli',
      null,
      'local_operator',
      'offline_fallback',
    );
    if (!confirmed.ok) {
      return { exitCode: 1, output: confirmed.error };
    }
    const processWarning = liveDescriptor
      ? `Warning: Live IPC for PID ${liveDescriptor.pid} did not answer or was rejected, so only local SQLite and EMERGENCY_STOP.lock were cleared. Any running bot process still retains its in-memory emergency halt and has NOT resumed — restarting the bot may be necessary (or verify PID ${liveDescriptor.pid}).`
      : 'Warning: Live IPC was unavailable, so only local SQLite and EMERGENCY_STOP.lock were cleared. If a bot process is currently running, it still retains its in-memory emergency halt and has NOT resumed — restarting the bot may be necessary before normal operation resumes.';
    return {
      exitCode: 0,
      output: [
        'Offline emergency stop disk state cleared (SQLite + EMERGENCY_STOP.lock removed). Guild settings remain unchanged.',
        processWarning,
      ].join('\n'),
    };
  } finally {
    closeDatabase(db);
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  loadDotenv({ quiet: true });
  runEmergencyCli(process.argv.slice(2))
    .then((result) => {
      const stream = result.exitCode === 0 ? process.stdout : process.stderr;
      stream.write(`${result.output}\n`);
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      process.stderr.write(`Emergency CLI failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
