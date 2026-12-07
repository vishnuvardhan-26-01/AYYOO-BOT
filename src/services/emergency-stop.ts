import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { BOT_STATE_KEYS, PHASE2A_DEFAULTS } from '../config/defaults.js';
import type { AuditAuthority, AuditLog, AuditSource } from '../memory/audit-log.js';
import type { BotStateStore } from '../memory/bot-state.js';
import type { DatabaseConnection } from '../memory/database.js';
import type { Logger } from '../utils/logger.js';
import { writePrivateFileAtomic } from '../utils/secure-file.js';

export interface EmergencyStopState {
  readonly active: boolean;
  readonly since: string | null;
  readonly actorId: string | null;
  readonly reason: string | null;
  readonly source?: AuditSource | null;
  readonly activationId?: string;
}

export interface EmergencyActivateResult {
  readonly state: EmergencyStopState;
  readonly persistedToDb: boolean;
  readonly sentinelWritten: boolean;
}

export interface EmergencyResumeChallenge {
  readonly id: string;
  readonly code: string;
  readonly actorId: string;
  readonly source: AuditSource;
  readonly stopEpoch: number;
  readonly activationId?: string | null;
  readonly createdAt: string;
  readonly expiresAtMs: number;
}

export type ResumeRequestResult =
  | {
      readonly ok: true;
      readonly challenge: EmergencyResumeChallenge;
      readonly state: EmergencyStopState;
    }
  | { readonly ok: false; readonly error: string };

export type ResumeConfirmResult =
  | { readonly ok: true; readonly state: EmergencyStopState }
  | { readonly ok: false; readonly error: string };

export interface EmergencyStopOptions {
  readonly sentinelPath?: string;
  readonly challengeFilePath?: string;
  readonly db?: DatabaseConnection;
  readonly logger?: Logger;
  readonly challengeTtlMs?: number;
  /** Optional file deletion hook (defaults to fs.unlinkSync; used by tests). */
  readonly unlinkFile?: (filePath: string) => void;
  /** Optional private-file writer hook (defaults to writePrivateFileAtomic; used by tests). */
  readonly writePrivateFile?: typeof writePrivateFileAtomic;
}

const INACTIVE: EmergencyStopState = {
  active: false,
  since: null,
  actorId: null,
  reason: null,
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateConfirmationCode(length = 6): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[(bytes[i] ?? 0) % CODE_ALPHABET.length];
  }
  return out;
}

function getConnection(state: BotStateStore, options: EmergencyStopOptions): DatabaseConnection | null {
  if (options.db) return options.db;
  const candidate = (state as { connection?: DatabaseConnection }).connection;
  return candidate && typeof candidate.transaction === 'function' ? candidate : null;
}

/**
 * Global kill switch. When active, no component may produce autonomous or
 * non-essential output in any guild, regardless of guild settings.
 *
 * Guarantees:
 *  - Synchronous in-memory latch + immediate halt listeners
 *  - Restricted-ACL sentinel lockfile + atomic SQLite fail-closed persistence
 *  - Two-step confirmation required to resume; resume never alters guild settings
 */
export class EmergencyStopService {
  private volatileActive = false;
  private volatileState: EmergencyStopState | null = null;
  private stopEpoch = 0;
  private readonly haltListeners = new Set<(state: EmergencyStopState) => void>();
  private readonly resumeListeners = new Set<(state: EmergencyStopState) => void>();
  private readonly challenges = new Map<string, EmergencyResumeChallenge>();
  private readonly challengeTtlMs: number;

  public constructor(
    private readonly state: BotStateStore,
    private readonly audit: AuditLog,
    private readonly options: EmergencyStopOptions = {},
  ) {
    this.challengeTtlMs = options.challengeTtlMs ?? PHASE2A_DEFAULTS.emergencyResumeChallengeTtlMs;
    const initial = this.readStateFailClosed();
    if (initial.active) {
      this.volatileActive = true;
      this.volatileState = initial;
    }
  }

  public get epoch(): number {
    return this.stopEpoch;
  }

  /** Registers an immediate synchronous callback invoked whenever emergency stop activates. */
  public onHalt(listener: (state: EmergencyStopState) => void): () => void {
    this.haltListeners.add(listener);
    return () => {
      this.haltListeners.delete(listener);
    };
  }

  /** Registers an immediate callback invoked when global emergency stop deactivates cleanly. */
  public onResume(listener: (state: EmergencyStopState) => void): () => void {
    this.resumeListeners.add(listener);
    return () => {
      this.resumeListeners.delete(listener);
    };
  }

  public status(): EmergencyStopState {
    const persisted = this.readStateFailClosed();
    if (persisted.active) {
      this.volatileActive = true;
      if (!this.volatileState || persisted.since !== null) {
        this.volatileState = persisted;
      }
      return persisted;
    }

    if (this.volatileActive) {
      return (
        this.volatileState ?? {
          active: true,
          since: null,
          actorId: null,
          reason: 'active in memory',
        }
      );
    }

    return INACTIVE;
  }

  public isActive(): boolean {
    // Hot path (called many times per message/turn): never touch the filesystem or
    // SQLite here. The volatile flag is the authoritative in-process mirror, kept
    // fresh by the one-time startup read, the external lock-watch interval, gateway
    // resume sync and CLI IPC. Ingress points that need a guaranteed-fresh read call
    // syncExternalHalt() first, so fail-closed behaviour is preserved.
    return this.volatileActive;
  }

  /**
   * Synchronizes external activation (for example, CLI wrote sentinel/SQLite while IPC was bypassed)
   * and invokes halt listeners if transitioning into active state.
   */
  public syncExternalHalt(): boolean {
    if (this.volatileActive) {
      return true;
    }
    const current = this.readStateFailClosed();
    if (!current.active) {
      return false;
    }

    this.volatileActive = true;
    this.volatileState = current;
    this.stopEpoch += 1;
    this.challenges.clear();
    this.notifyHaltListeners(current);
    return true;
  }

  public activate(
    actorId: string,
    reason?: string,
    guildId: string | null = null,
    source: AuditSource = 'dm',
    actorAuthority: AuditAuthority = 'owner',
  ): EmergencyActivateResult {
    const next: EmergencyStopState = {
      active: true,
      since: new Date().toISOString(),
      actorId,
      reason: reason && reason.trim() !== '' ? reason.trim().slice(0, 200) : null,
      source,
      activationId: randomBytes(8).toString('hex'),
    };

    // 1. Flip synchronous in-memory latch and cancel pending resumes BEFORE any I/O.
    this.volatileActive = true;
    this.volatileState = next;
    this.stopEpoch += 1;
    this.challenges.clear();
    this.deleteChallengeFile();

    // 2. Abort all registered in-flight pipelines synchronously.
    this.notifyHaltListeners(next);

    // 3. Best-effort lock sentinel on disk with restricted permissions.
    let sentinelWritten = false;
    if (this.options.sentinelPath) {
      try {
        writePrivateFileAtomic(this.options.sentinelPath, JSON.stringify(next), {
          ...(this.options.logger ? { logger: this.options.logger } : {}),
        });
        sentinelWritten = true;
      } catch (error) {
        this.options.logger?.error(
          { err: error, sentinelPath: this.options.sentinelPath },
          'failed to write emergency sentinel file',
        );
      }
    }

    // 4. Best-effort atomic SQLite state + audit commit.
    let persistedToDb = false;
    try {
      const db = getConnection(this.state, this.options);
      const persist = () => {
        this.state.set(BOT_STATE_KEYS.emergencyStop, JSON.stringify(next));
        this.audit.record({
          guildId,
          actorId,
          action: 'emergency_stop.activate',
          actorAuthority,
          source,
          ...(next.reason ? { detail: next.reason } : {}),
        });
      };
      if (db) {
        db.transaction(persist)();
      } else {
        persist();
      }
      persistedToDb = true;
    } catch (error) {
      this.options.logger?.error({ err: error }, 'failed to persist emergency stop to SQLite; live halt remains ACTIVE');
    }

    return { state: next, persistedToDb, sentinelWritten };
  }

  public requestResume(actorId: string, source: AuditSource): ResumeRequestResult {
    const current = this.status();
    if (!current.active) {
      return { ok: false, error: 'Emergency stop is not currently active.' };
    }

    this.pruneExpiredChallenges();

    const nowMs = Date.now();
    const challenge: EmergencyResumeChallenge = {
      id: randomBytes(8).toString('hex'),
      code: generateConfirmationCode(6),
      actorId,
      source,
      stopEpoch: this.stopEpoch,
      activationId: current.activationId ?? null,
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + this.challengeTtlMs,
    };

    this.challenges.set(challenge.id, challenge);
    if (source === 'cli' && this.options.challengeFilePath) {
      const writePrivate = this.options.writePrivateFile ?? writePrivateFileAtomic;
      try {
        writePrivate(this.options.challengeFilePath, JSON.stringify(challenge), {
          ...(this.options.logger ? { logger: this.options.logger } : {}),
        });
      } catch (error) {
        this.challenges.delete(challenge.id);
        this.options.logger?.error({ err: error }, 'failed to write CLI resume challenge file securely');
        return { ok: false, error: 'Failed to securely store CLI resume challenge file.' };
      }
    }

    return { ok: true, challenge, state: current };
  }

  public cancelChallenge(challengeIdOrActorId: string, source?: AuditSource): boolean {
    let removed = false;
    const direct = this.challenges.get(challengeIdOrActorId);
    if (direct && (!source || direct.source === source)) {
      this.challenges.delete(challengeIdOrActorId);
      removed = true;
    }

    for (const [id, challenge] of this.challenges.entries()) {
      if (challenge.actorId === challengeIdOrActorId && (!source || challenge.source === source)) {
        this.challenges.delete(id);
        removed = true;
      }
    }

    if ((!source || source === 'cli') && this.options.challengeFilePath && existsSync(this.options.challengeFilePath)) {
      this.deleteChallengeFile();
      removed = true;
    }

    return removed;
  }

  public confirmResume(
    actorId: string,
    tokenOrCode: string,
    source: AuditSource,
    guildId: string | null = null,
    actorAuthority: AuditAuthority = 'owner',
    auditDetail?: string,
  ): ResumeConfirmResult {
    if (!this.isActive()) {
      return { ok: false, error: 'Emergency stop is not currently active.' };
    }

    this.pruneExpiredChallenges();
    const normalized = tokenOrCode.trim().toUpperCase();
    const found = this.findChallenge(actorId, source, tokenOrCode.trim(), normalized);

    if (!found) {
      return {
        ok: false,
        error: 'No valid, unexpired resume confirmation challenge found. Request a new resume confirmation first.',
      };
    }

    const matched = found.challenge;

    if (Date.now() > matched.expiresAtMs) {
      this.challenges.delete(matched.id);
      if (matched.source === 'cli') this.deleteChallengeFile();
      return { ok: false, error: 'Resume confirmation expired. Request a new resume confirmation.' };
    }

    const currentStatus = this.status();
    const epochMismatch = found.fromMemory && matched.stopEpoch !== this.stopEpoch;
    const activationMismatch =
      matched.activationId !== undefined && matched.activationId !== (currentStatus.activationId ?? null);

    if (epochMismatch || activationMismatch) {
      this.challenges.delete(matched.id);
      if (matched.source === 'cli') this.deleteChallengeFile();
      return { ok: false, error: 'Emergency stop was re-triggered since this challenge was issued. Start resume again.' };
    }

    // Consume challenge single-use before attempting durable clear.
    this.challenges.delete(matched.id);
    if (matched.source === 'cli') {
      this.deleteChallengeFile();
    }

    // Atomic fail-closed SQLite deactivation + audit commit.
    let previousRaw: string | null | undefined;
    const db = getConnection(this.state, this.options);
    try {
      if (!db) {
        previousRaw = this.state.get(BOT_STATE_KEYS.emergencyStop);
      }

      const commitResume = () => {
        this.state.set(BOT_STATE_KEYS.emergencyStop, JSON.stringify(INACTIVE));
        this.audit.record({
          guildId,
          actorId,
          action: 'emergency_stop.deactivate',
          actorAuthority,
          source,
          ...(auditDetail ? { detail: auditDetail } : {}),
        });
      };

      if (db) {
        db.transaction(commitResume)();
      } else {
        commitResume();
      }
    } catch (error) {
      if (!db && previousRaw !== undefined) {
        try {
          if (previousRaw === null) {
            this.state.delete(BOT_STATE_KEYS.emergencyStop);
          } else {
            this.state.set(BOT_STATE_KEYS.emergencyStop, previousRaw);
          }
        } catch {
          // Volatile latch remains active fail-closed.
        }
      }
      this.options.logger?.error({ err: error }, 'SQLite unavailable during emergency resume; staying halted (fail-closed)');
      return {
        ok: false,
        error: 'Cannot resume: SQLite could not atomically record deactivation and audit log. Bot remains STOPPED (fail-closed).',
      };
    }

    if (this.options.sentinelPath && existsSync(this.options.sentinelPath)) {
      const removeFile = this.options.unlinkFile ?? unlinkSync;
      try {
        removeFile(this.options.sentinelPath);
      } catch (error) {
        this.options.logger?.error({ err: error, sentinelPath: this.options.sentinelPath }, 'failed to remove sentinel lock; staying halted');
        try {
          const rollbackDb = getConnection(this.state, this.options);
          const revertState = () => {
              this.state.set(
                BOT_STATE_KEYS.emergencyStop,
                JSON.stringify({
                  active: true,
                  since: new Date().toISOString(),
                  actorId,
                  reason: 'sentinel lock could not be removed during resume',
                  source,
                  activationId: randomBytes(8).toString('hex'),
                }),
              );
            this.audit.record({
              guildId,
              actorId,
              action: 'emergency_stop.resume_rollback',
              detail: 'sentinel lock could not be removed during resume',
              actorAuthority,
              source,
            });
          };
          if (rollbackDb) {
            rollbackDb.transaction(revertState)();
          } else {
            revertState();
          }
        } catch {
          // Sentinel remains on disk as fail-closed guard.
        }
        return {
          ok: false,
          error: 'Cannot resume: failed to clear local EMERGENCY_STOP.lock sentinel. Bot remains STOPPED.',
        };
      }
    }

    this.volatileActive = false;
    this.volatileState = null;
    this.stopEpoch += 1;
    this.notifyResumeListeners(INACTIVE);

    return { ok: true, state: INACTIVE };
  }

  private findChallenge(
    actorId: string,
    source: AuditSource,
    rawToken: string,
    upperCode: string,
  ): { readonly challenge: EmergencyResumeChallenge; readonly fromMemory: boolean } | null {
    for (const challenge of this.challenges.values()) {
      if (challenge.actorId !== actorId || challenge.source !== source) continue;
      if (challenge.id === rawToken || challenge.code === upperCode) {
        return { challenge, fromMemory: true };
      }
    }

    if (source === 'cli' && this.options.challengeFilePath && existsSync(this.options.challengeFilePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.options.challengeFilePath, 'utf8')) as Partial<EmergencyResumeChallenge>;
        if (
          typeof parsed.id === 'string' &&
          typeof parsed.code === 'string' &&
          parsed.actorId === actorId &&
          parsed.source === 'cli' &&
          typeof parsed.stopEpoch === 'number' &&
          typeof parsed.expiresAtMs === 'number' &&
          (parsed.id === rawToken || parsed.code === upperCode)
        ) {
          return { challenge: parsed as EmergencyResumeChallenge, fromMemory: false };
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  private pruneExpiredChallenges(): void {
    const now = Date.now();
    for (const [id, challenge] of this.challenges.entries()) {
      if (now > challenge.expiresAtMs) {
        this.challenges.delete(id);
      }
    }
  }

  private deleteChallengeFile(): void {
    if (!this.options.challengeFilePath) return;
    try {
      if (existsSync(this.options.challengeFilePath)) {
        unlinkSync(this.options.challengeFilePath);
      }
    } catch {
      // Non-fatal cleanup.
    }
  }

  private notifyHaltListeners(state: EmergencyStopState): void {
    for (const listener of this.haltListeners) {
      try {
        listener(state);
      } catch (error) {
        this.options.logger?.error({ err: error }, 'emergency halt listener failed');
      }
    }
  }

  private notifyResumeListeners(state: EmergencyStopState): void {
    for (const listener of this.resumeListeners) {
      try {
        listener(state);
      } catch (error) {
        this.options.logger?.error({ err: error }, 'emergency resume listener failed');
      }
    }
  }

  private readStateFailClosed(): EmergencyStopState {
    if (this.options.sentinelPath && existsSync(this.options.sentinelPath)) {
      try {
        const sentinelRaw = readFileSync(this.options.sentinelPath, 'utf8');
        const parsed = JSON.parse(sentinelRaw) as Partial<EmergencyStopState>;
        return {
          active: true,
          since: typeof parsed.since === 'string' ? parsed.since : null,
          actorId: typeof parsed.actorId === 'string' ? parsed.actorId : null,
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'EMERGENCY_STOP.lock sentinel present',
          source: parsed.source ?? null,
          ...(typeof parsed.activationId === 'string' ? { activationId: parsed.activationId } : {}),
        };
      } catch {
        return {
          active: true,
          since: null,
          actorId: null,
          reason: 'EMERGENCY_STOP.lock sentinel present',
        };
      }
    }

    let raw: string | null;
    try {
      raw = this.state.get(BOT_STATE_KEYS.emergencyStop);
    } catch (error) {
      this.options.logger?.error({ err: error }, 'failed to read emergency stop state from SQLite; failing closed');
      return {
        active: true,
        since: this.volatileState?.since ?? null,
        actorId: this.volatileState?.actorId ?? null,
        reason: 'database unavailable (fail-closed)',
      };
    }

    if (!raw) return INACTIVE;

    try {
      const parsed = JSON.parse(raw) as Partial<EmergencyStopState>;
      return {
        active: parsed.active === true,
        since: typeof parsed.since === 'string' ? parsed.since : null,
        actorId: typeof parsed.actorId === 'string' ? parsed.actorId : null,
        reason: typeof parsed.reason === 'string' ? parsed.reason : null,
        ...(parsed.source ? { source: parsed.source } : {}),
        ...(typeof parsed.activationId === 'string' ? { activationId: parsed.activationId } : {}),
      };
    } catch {
      // Corrupt state must fail closed: an unreadable flag means "stopped".
      return { active: true, since: null, actorId: null, reason: 'state could not be parsed' };
    }
  }
}
