# AYYOO BOT — Operations, Security & Backup Guide (Phase 2A)

## 1. Emergency Stop & Resume Controls

AYYOO BOT uses Architecture V2.0 global emergency controls across two authenticated channels (there is **no** guild `/emergency` command):

1. **Owner-Authenticated Discord DM (`DISCORD_OWNER_ID`):**
   - `stop [reason]` — immediately trips the global halt, cancels queued Ollama requests, persists `EMERGENCY_STOP.lock` and SQLite state, and rejects all non-owner senders.
   - `status` — inspects global halt status, tracked server count, and Ollama health.
   - `resume` / `confirm <CODE>` (or interactive DM buttons) — requires two-step confirmation within 60 seconds; leaves guild observation, quiet mode, channel allowlists, and roast levels unchanged.
   - `cancel` — cancels only pending DM resume challenges (CLI challenges are isolated).

2. **Local Host CLI (`npm run emergency -- <command>`):**
   - `npm run emergency -- stop [reason]` — sends an immediate authenticated IPC halt to the live bot if reachable; otherwise writes `EMERGENCY_STOP.lock` atomically before opening SQLite so the bot halts even if SQLite is locked or damaged.
   - `npm run emergency -- status` — checks live IPC status or offline SQLite/sentinel state.
   - `npm run emergency -- resume` and `npm run emergency -- resume --confirm <CODE>` — performs two-step confirmation.
   - **Important (Offline Resume vs Running Bot Process):** When live IPC is unavailable (for example, `data/control-runtime.json` is missing, corrupt, or bound to a recycled port), offline `resume --confirm` clears **only disk state** (SQLite + `EMERGENCY_STOP.lock`). Because `EmergencyStopService` fails closed in RAM (`volatileActive`), an already-running bot process **has NOT resumed** and must be restarted to lift its in-memory halt.

---

## 2. Securing the `data/` Directory

The bot automatically writes sensitive runtime files (`control-runtime.json`, `EMERGENCY_STOP.lock`, `emergency-resume-challenge.json`) via atomic temporary creation with strict owner-only permissions (`icacls /inheritance:r` on Windows granting only the current user SID + `SYSTEM`; `0o600` on POSIX) and **refuses to install** the file if permission restriction fails.

However, the SQLite database files (`data/ayyoo.db`, `ayyoo.db-wal`, `ayyoo.db-shm`) inherit the parent `data/` directory permissions. On multi-user hosts, restrict the `data/` directory to the service user only:

- **Windows (PowerShell as the bot user or Administrator):**
  ```powershell
  $me = ([System.Security.Principal.WindowsIdentity]::GetCurrent()).User.Value
  icacls ".\data" /inheritance:r /grant:r "*${me}:(OI)(CI)(F)" "*S-1-5-18:(OI)(CI)(F)"
  ```
- **Linux / macOS / WSL:**
  ```bash
  chmod 700 ./data
  chmod 600 ./data/ayyoo.db* 2>/dev/null || true
  ```

---

## 3. SQLite WAL Checkpointing & Manual Backups

AYYOO opens SQLite in **WAL mode** (`PRAGMA journal_mode = WAL`) with `PRAGMA foreign_keys = ON`. While running, committed transactions live in `data/ayyoo.db-wal` until checkpointed. On clean process shutdown (`SIGINT`/`SIGTERM`, or when CLI commands close their handle), `closeDatabase()` runs:

```sql
PRAGMA wal_checkpoint(TRUNCATE);
```

### Safe Manual Backup Rules

1. **Single-file copy (`data/ayyoo.db` only):**
   - **Required:** Cleanly stop the running AYYOO bot process first (wait for shutdown log completion, or verify `data/control-runtime.json`, `data/ayyoo.db-wal`, and `data/ayyoo.db-shm` are absent/empty) and ensure no `npm run emergency` command is running.
   - Once cleanly stopped and WAL checkpointing has completed, copying `data/ayyoo.db` alone captures the complete committed state.
2. **Never copy `data/ayyoo.db` alone while the bot is running:**
   - Copying only `.db` on a live WAL database can omit recently committed frames stored in `ayyoo.db-wal`.
   - If you must snapshot while stopped abruptly or without a clean checkpoint, back up all database files together (`ayyoo.db`, `ayyoo.db-wal`, `ayyoo.db-shm`) or use SQLite's online `.backup` API.

---

## 4. Startup & Preflight (controlled production start)

### Prerequisites
- **Node.js** `>=22.12.0` (the project is developed and verified on Node 24 LTS).
- **Ollama** running locally with the single approved model pulled:
  ```powershell
  ollama pull gemma3:4b
  ollama list        # confirm gemma3:4b is present
  ```
- A configured `.env` (copy `.env.example` to `.env`). Do **not** commit `.env`. Required keys:
  - `DISCORD_TOKEN`, `DISCORD_CLIENT_ID` (and `DISCORD_OWNER_ID` to enable owner DM emergency control).
  - `OLLAMA_URL` — must be loopback-only (`http://127.0.0.1:11434`, `http://localhost:11434`, or `http://[::1]:11434`); remote hosts are rejected at startup.
  - `OLLAMA_MODEL=gemma3:4b`.
  - `DATABASE_PATH` — must be an **absolute** path (e.g. `C:\AYYOO BOT\data\ayyoo.db`) or `:memory:` for tests; relative paths are rejected at startup.

### Preflight checks
```powershell
npm run typecheck     # static type validation
npm test              # full unit/integration/safety/lifecycle suite
npm run build         # compile to dist/
```

### Start
```powershell
npm start             # runs node dist/index.js (build first)
```
The bot acquires an exclusive single-instance lock (`data/instance.lock`) **before** opening the database. A second concurrent start is refused and exits non-zero without touching the running instance's files. If the process loses ownership (lock reclaimed after a crash/suspension), it fences new work and delivery and performs a controlled fatal shutdown.

### Emergency control (no restart required for a live halt)
```powershell
npm run emergency -- stop "reason"
npm run emergency -- status
npm run emergency -- resume            # step 1 of 2
npm run emergency -- resume --confirm <CODE>
```
See sections 1–3 above for offline-resume caveats and backup rules.
