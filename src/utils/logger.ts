import pino from 'pino';
import type { Logger } from 'pino';
import type { LogLevel } from '../config/environment.js';

export type { Logger };

const REDACTED_PATHS = [
  'token',
  'DISCORD_TOKEN',
  'config.discord.token',
  'discord.token',
  'err.token',
  'headers.authorization',
  'authorization',
];

export interface LoggerOptions {
  readonly pretty?: boolean;
  /** Override the destination stream; used by tests that assert redaction. */
  readonly destination?: { write(message: string): void };
}

/** Creates the process-wide logger. Secrets are redacted before anything is written. */
export function createLogger(level: LogLevel, options: LoggerOptions = {}): Logger {
  const pretty = options.pretty ?? false;

  return pino(
    {
      level,
      redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
      base: undefined,
      ...(pretty
        ? {
            transport: {
              target: 'pino-pretty',
              options: {
                colorize: true,
                translateTime: 'HH:MM:ss.l',
                ignore: 'pid,hostname',
              },
            },
          }
        : {}),
    },
    options.destination,
  );
}

/** A logger that writes nothing; used by unit tests. */
export function createSilentLogger(): Logger {
  return pino({ level: 'silent' });
}
