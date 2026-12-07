import { initialMigration } from './001-initial.js';
import { guildControlsAndPrivacyMigration } from './002-guild-controls-and-privacy.js';
import { statsAndCooldownsMigration } from './003-stats-and-cooldowns.js';
import { m8EntertainmentMigration } from './004-m8-entertainment.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  /** SQL executed inside a transaction. Must be safe to run only once. */
  readonly up: string;
}

/** Append-only list. Never edit a shipped migration; add a new one. */
export const migrations: readonly Migration[] = [
  initialMigration,
  guildControlsAndPrivacyMigration,
  statsAndCooldownsMigration,
  m8EntertainmentMigration,
];
