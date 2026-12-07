import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname } from 'node:path';
import type { Logger } from './logger.js';

export type AclCommandRunner = (command: string, args: readonly string[]) => void;

export interface PrivateFileOptions {
  readonly logger?: Logger;
  readonly restrictAcl?: boolean;
  /** Optional command runner overriding `icacls` on Windows (primarily for deterministic failure tests). */
  readonly runAclCommand?: AclCommandRunner;
  /** Optional override for the full permission-enforcement step on any platform (primarily for tests). */
  readonly enforcePermissions?: (filePath: string) => void;
}

let cachedWindowsSid: string | null | undefined;

function getWindowsCurrentUserPrincipal(): string {
  if (cachedWindowsSid !== undefined) {
    return cachedWindowsSid ?? userInfo().username;
  }

  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2_000,
    });
    // CSV format: "DOMAIN\\User","S-1-5-21-..." (take final field in case display name contains commas)
    const parts = out.trim().split(',');
    const rawSid = parts.at(-1)?.replace(/^"|"$/g, '').trim();
    if (rawSid && rawSid.startsWith('S-1-')) {
      cachedWindowsSid = `*${rawSid}`;
      return cachedWindowsSid;
    }
  } catch {
    // Fall back to OS username below.
  }

  cachedWindowsSid = null;
  return userInfo().username;
}

function defaultAclRunner(command: string, args: readonly string[]): void {
  execFileSync(command, [...args], { windowsHide: true, timeout: 3_000, stdio: 'pipe', encoding: 'utf8' });
}

export function restrictWindowsAcl(
  filePath: string,
  logger?: Logger,
  runAclCommand: AclCommandRunner = defaultAclRunner,
): void {
  const principal = getWindowsCurrentUserPrincipal();
  const args = [
    filePath,
    '/inheritance:r',
    '/grant:r',
    `${principal}:(F)`,
    '*S-1-5-18:(F)', // NT AUTHORITY\SYSTEM
  ] as const;

  try {
    runAclCommand('icacls', args);
  } catch (error) {
    logger?.error(
      { err: error, filePath },
      'failed to restrict Windows NTFS ACL on sensitive runtime file; aborting installation',
    );
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to restrict Windows NTFS ACL on ${filePath}: ${reason}`, { cause: error });
  }
}

/**
 * Atomically writes a sensitive runtime file with owner-restricted permissions:
 *  - POSIX: directory 0o700, file 0o600
 *  - Windows: strips inherited Users/Authenticated Users NTFS ACLs via icacls,
 *    granting access only to the current user SID and SYSTEM.
 *
 * Fails closed: if permission/ACL restriction fails on any OS, the temporary file
 * is deleted and the target file is never installed or overwritten.
 */
export function writePrivateFileAtomic(
  targetPath: string,
  content: string,
  options: PrivateFileOptions = {},
): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;

  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });

    if (options.restrictAcl !== false) {
      if (options.enforcePermissions) {
        options.enforcePermissions(tempPath);
      } else if (process.platform === 'win32') {
        restrictWindowsAcl(tempPath, options.logger, options.runAclCommand);
      } else {
        chmodSync(tempPath, 0o600);
      }
    }

    renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}
