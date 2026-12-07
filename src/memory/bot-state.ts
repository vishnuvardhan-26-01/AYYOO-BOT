import type { DatabaseConnection } from './database.js';

/** Durable key/value flags (global kill switch, future feature toggles). */
export class BotStateStore {
  public constructor(private readonly db: DatabaseConnection) {}

  public get connection(): DatabaseConnection {
    return this.db;
  }

  public get(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM bot_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  public set(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  public delete(key: string): void {
    this.db.prepare('DELETE FROM bot_state WHERE key = ?').run(key);
  }
}
