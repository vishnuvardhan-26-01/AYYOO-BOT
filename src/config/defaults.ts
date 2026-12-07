export type RoastLevel = 3 | 4 | 5;

export const ROAST_LEVEL_LABELS: Record<RoastLevel, string> = {
  3: 'Savage',
  4: 'Brutal',
  5: 'Unhinged',
} as const;

export function isRoastLevel(value: number): value is RoastLevel {
  return value === 3 || value === 4 || value === 5;
}

/** Values used when a guild has not configured anything yet. */
export const GUILD_SETTING_DEFAULTS = {
  /** Spontaneous commentary stays OFF until an administrator runs /observe on. */
  observationEnabled: false,
  /** Quiet mode suppresses autonomous participation and voice initiation for the server. */
  quietMode: false,
  /** Server-wide default roast intensity: Level 5 (Unhinged). */
  roastLevel: 5 as RoastLevel,
  /** Brutal roasting stays OFF until the Discord server owner explicitly enables it. */
  brutalRoastEnabled: false,
} as const;

/** Approved M8 persistent server-wide cooldown durations (independent of M1–M7). */
export const ENTERTAINMENT_COMMAND_COOLDOWN_DEFAULTS = {
  roastMs: 5 * 60 * 1000,
  brutalRoastMs: 10 * 60 * 1000,
} as const;

/** Keys stored in the bot_state table. */
export const BOT_STATE_KEYS = {
  emergencyStop: 'emergency_stop',
  emergencyResumeChallenge: 'emergency_resume_challenge',
} as const;

/** Phase 2A operational timers and emergency control defaults. */
export const PHASE2A_DEFAULTS = {
  emergencyResumeChallengeTtlMs: 60_000,
  helpButtonDebounceMs: 3_000,
  localIpcTimeoutMs: 1_500,
  externalLockWatchIntervalMs: 2_000,
} as const;
