import type { DatabaseConnection } from './database.js';

export type AuditAuthority =
  | 'owner'
  | 'owner_override'
  | 'guild_admin'
  | 'member'
  | 'local_operator';

export type AuditSource = 'guild_slash' | 'dm' | 'cli';

export interface AuditEntryInput {
  readonly guildId: string | null;
  readonly actorId: string;
  readonly action: string;
  readonly detail?: string;
  readonly actorAuthority?: AuditAuthority;
  readonly source?: AuditSource;
}

export interface AuditEntry {
  readonly id: number;
  readonly guildId: string | null;
  readonly actorId: string;
  readonly action: string;
  readonly detail: string | null;
  readonly actorAuthority: AuditAuthority;
  readonly source: AuditSource;
  readonly createdAt: string;
}

interface AuditRow {
  id: number;
  guild_id: string | null;
  actor_id: string;
  action: string;
  detail: string | null;
  actor_authority: string;
  source: string;
  created_at: string;
}

/** Records control and privacy changes so privileged and owner-override actions are accountable. */
export class AuditLog {
  public constructor(private readonly db: DatabaseConnection) {}

  public record(entry: AuditEntryInput): void {
    this.db
      .prepare(
        `INSERT INTO command_audit
           (guild_id, actor_id, action, detail, actor_authority, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.guildId,
        entry.actorId,
        entry.action,
        entry.detail ?? null,
        entry.actorAuthority ?? 'guild_admin',
        entry.source ?? 'guild_slash',
        new Date().toISOString(),
      );
  }

  public recent(limit = 5): AuditEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM command_audit ORDER BY id DESC LIMIT ?')
      .all(limit) as AuditRow[];

    return rows.map((row) => ({
      id: row.id,
      guildId: row.guild_id,
      actorId: row.actor_id,
      action: row.action,
      detail: row.detail,
      actorAuthority: row.actor_authority as AuditAuthority,
      source: row.source as AuditSource,
      createdAt: row.created_at,
    }));
  }

  public count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM command_audit').get() as { count: number };
    return row.count;
  }

  public countForGuild(guildId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM command_audit WHERE guild_id = ?')
      .get(guildId) as { count: number };
    return row.count;
  }
}
