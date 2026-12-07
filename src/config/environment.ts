import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../utils/errors.js';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

/**
 * Canonical production database location for this installation.
 * Absolute and working-directory independent so the bot, emergency CLI and
 * utilities always resolve the same file regardless of where they are launched.
 */
export const DEFAULT_DATABASE_PATH = 'C:\\AYYOO BOT\\data\\ayyoo.db';

/** The single locally-resident model AYYOO is approved to run. */
export const APPROVED_OLLAMA_MODEL = 'gemma3:4b';

/** File names derived from the database directory, shared by the bot and the emergency CLI. */
export const DATABASE_ARTIFACT_NAMES = {
  sentinel: 'EMERGENCY_STOP.lock',
  challenge: 'emergency-resume-challenge.json',
  runtime: 'control-runtime.json',
  instanceLock: 'instance.lock',
} as const;

export interface ResolvedDatabasePaths {
  /** Absolute database path, or ':memory:'. */
  readonly dbPath: string;
  /** Directory holding the database and its sibling artifacts; undefined for ':memory:'. */
  readonly dataDir: string | undefined;
  readonly sentinelPath: string | undefined;
  readonly challengeFilePath: string | undefined;
  readonly runtimeFilePath: string | undefined;
  readonly instanceLockPath: string | undefined;
}

/**
 * Single source of truth for resolving the database file and its sibling artifacts
 * (sentinel, resume challenge, runtime descriptor, instance lock). The bot, the
 * emergency CLI and utilities all call this so they agree on the same absolute paths
 * regardless of the current working directory. Relative paths are rejected upstream by
 * config validation; this function resolves defensively against cwd as a last resort.
 */
export function resolveDatabasePaths(databasePath: string): ResolvedDatabasePaths {
  if (databasePath === ':memory:') {
    return {
      dbPath: ':memory:',
      dataDir: undefined,
      sentinelPath: undefined,
      challengeFilePath: undefined,
      runtimeFilePath: undefined,
      instanceLockPath: undefined,
    };
  }

  const dbPath = isAbsolute(databasePath) ? databasePath : resolve(databasePath);
  const dataDir = dirname(dbPath);
  return {
    dbPath,
    dataDir,
    sentinelPath: join(dataDir, DATABASE_ARTIFACT_NAMES.sentinel),
    challengeFilePath: join(dataDir, DATABASE_ARTIFACT_NAMES.challenge),
    runtimeFilePath: join(dataDir, DATABASE_ARTIFACT_NAMES.runtime),
    instanceLockPath: join(dataDir, DATABASE_ARTIFACT_NAMES.instanceLock),
  };
}

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly discord: {
    readonly token: string;
    readonly clientId: string;
    readonly guildId?: string;
    readonly ownerId?: string;
  };
  readonly ollama: {
    readonly url: string;
    readonly model: string;
    readonly timeoutMs: number;
  };
  readonly database: { readonly path: string };
  readonly logLevel: LogLevel;
}

const snowflake = z.string().regex(/^\d{17,20}$/, 'must be a Discord snowflake (17-20 digits)');

const httpUrl = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .refine((value) => /^https?:\/\//i.test(value), 'must start with http:// or https://');

/** Loopback-only Ollama endpoint: localhost, IPv4 127.0.0.0/8, or IPv6 [::1]. */
export function isLoopbackOllamaUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.pathname && !/^\/+$/.test(parsed.pathname)) return false;
  if (parsed.search || parsed.hash) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

const ollamaUrl = httpUrl.refine(
  (value) => isLoopbackOllamaUrl(value),
  'must be a loopback-only Ollama URL (http://localhost, http://127.0.0.1, or http://[::1])',
);

const databasePath = z
  .string()
  .min(1, 'is required')
  .refine(
    (value) => value === ':memory:' || isAbsolute(value),
    'must be an absolute filesystem path (or ":memory:" for tests); relative paths are rejected to avoid working-directory ambiguity',
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DISCORD_TOKEN: z.string().min(10, 'is required (copy the bot token from the Discord developer portal)'),
  DISCORD_CLIENT_ID: snowflake,
  DISCORD_GUILD_ID: z
    .string()
    .optional()
    .transform((value) => (value && value.trim() !== '' ? value.trim() : undefined))
    .pipe(snowflake.optional()),
  DISCORD_OWNER_ID: z
    .string()
    .optional()
    .transform((value) => (value && value.trim() !== '' ? value.trim() : undefined))
    .pipe(snowflake.optional()),
  OLLAMA_URL: ollamaUrl.default('http://127.0.0.1:11434'),
  OLLAMA_MODEL: z.string().min(1).default(APPROVED_OLLAMA_MODEL),
  OLLAMA_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(25_000),
  DATABASE_PATH: databasePath.default(DEFAULT_DATABASE_PATH),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

/**
 * Parses environment variables into a typed config.
 * Every invalid field is reported at once so the operator can fix them in one pass.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join('.') : '(root)';
        return `${field}: ${issue.message}`;
      })
      .sort();
    throw new ConfigError([...new Set(details)]);
  }

  const env = parsed.data;

  return {
    nodeEnv: env.NODE_ENV,
    discord: {
      token: env.DISCORD_TOKEN.trim(),
      clientId: env.DISCORD_CLIENT_ID,
      ...(env.DISCORD_GUILD_ID ? { guildId: env.DISCORD_GUILD_ID } : {}),
      ...(env.DISCORD_OWNER_ID ? { ownerId: env.DISCORD_OWNER_ID } : {}),
    },
    ollama: {
      url: env.OLLAMA_URL.replace(/\/+$/, ''),
      model: env.OLLAMA_MODEL,
      timeoutMs: env.OLLAMA_TIMEOUT_MS,
    },
    database: { path: env.DATABASE_PATH },
    logLevel: env.LOG_LEVEL,
  };
}
