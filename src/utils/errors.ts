/** Base class for errors AYYOO reports to the operator with actionable context. */
export class AppError extends Error {
  public readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Invalid or missing environment configuration. Carries every problem found, not just the first. */
export class ConfigError extends AppError {
  public readonly details: readonly string[];

  constructor(details: readonly string[]) {
    super(
      'CONFIG_INVALID',
      `Invalid configuration:\n${details.map((detail) => `  - ${detail}`).join('\n')}`,
    );
    this.details = details;
  }
}

/** The Discord bot could not start or stay connected. */
export class DiscordStartupError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('DISCORD_STARTUP_FAILED', message, options);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
