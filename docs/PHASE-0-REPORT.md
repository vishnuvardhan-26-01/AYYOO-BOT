# AYYOO BOT — Phase 0: Environment & Architecture Report

Date: 2026-11-05 · Machine: Windows 11, i5-1335U, 16 GB RAM, Intel Iris Xe (no dGPU)
All findings below were **measured on this machine**, not assumed.

---

## 1. What is installed (verified)

| Component | Reported | Status |
|---|---|---|
| Node.js | v24.18.0 | ✅ |
| npm | 11.16.0 | ✅ |
| Python | 3.13.14 (MSC v.1944, 64-bit) | ✅ |
| Git | 2.56.0.windows.2 | ✅ (spec said 2.55.0 — newer) |
| FFmpeg | 9.0.1-full_build (gyan.dev) | ✅ has `libopus` encoder |
| Ollama | 0.40.13, API live on :11434 | ✅ `/api/version` → 0.40.13 |

Project folder `C:\AYYOO BOT` was **empty** before this phase (only `.freebuff`). No existing code to preserve.

### Ollama models present
| Model | Size | Quant | Capabilities |
|---|---|---|---|
| `qwen3:4b` | 2.5 GB | Q4_K_M | completion, tools, **thinking** |
| `gemma3:4b` | 3.3 GB | Q4_K_M | completion, vision |
| `qwen2.5-coder:3b-instruct` | 1.9 GB | Q4_K_M | completion, tools |

### Python packages **already installed globally** (reusable)
- `faster-whisper` 1.2.1
- `ctranslate2` 4.8.1
- `torch` 2.13.0
- `piper-tts` 1.8.0 available as a `cp39-abi3-win_amd64` wheel (installable, no compiler)

Python venv creation tested: **works** (3.13.14).

---

## 2. What can be reused

1. **Ollama service + all three models** — no downloads needed.
2. **FFmpeg with `libopus`** — Discord audio path needs no extra codec.
3. **faster-whisper / ctranslate2 / torch** already on the machine → Phase 5 only needs a project venv, not a big install.
4. **better-sqlite3 prebuilt binary works on Node 24** — tested in a scratch install: `npm i better-sqlite3` completed in 2s and opened a DB (`sqlite 3.53.4`), **no compiler required**.

## 3. Additional dependencies actually required

Runtime:
`discord.js@14.28.1`, `@discordjs/voice@0.19.2`, `better-sqlite3@13.0.3`, `zod@4.6.7`,
`pino@10.4.0`, `pino-pretty`, `dotenv@18.0.9`, `libsodium-wrappers@0.8.4`, `opusscript@0.1.1`

Dev: `typescript`, `tsx@4.23.15`, `vitest@5.1.0`, `@types/node`

Rejected on purpose: `@discordjs/opus@0.11.0` (native build), `prism-media` (transitive).

---

## 4. Compatibility problems found (measured)

### 4.1 No MSVC toolchain on this machine
`where cl` → not found. Windows has no C++ build tools available.
→ **Any native module without a prebuilt binary will fail.** `better-sqlite3` has prebuilds (verified). `@discordjs/opus` is a native module → **use pure-JS `opusscript`** for encoding, or let FFmpeg emit Opus. Decision: `opusscript` + `libsodium-wrappers`.

### 4.2 model speed: ~8–9 tok/s on CPU
| Test | qwen3:4b | gemma3:4b |
|---|---|---|
| short JSON reply | 7.6–11.4 s | 8.5–13.3 s |
| first load (cold) | ~10 s | ~10 s (10.2 s load_ms) |
| throughput | 8.9–9.3 tok/s | 7.8–8.7 tok/s |

**Two-stage pipeline measured end-to-end: 17.8 s** (detect 11.0 s @ 57 output tokens + generate 6.8 s @ 21 tokens).
Prompt processing is cheap (173-token prompt ≈ negligible); **generated tokens are the entire cost (~200 ms each)**.
→ Architecture consequence: *every stage must emit as few tokens as possible.* A detection call that emits 57 tokens is a design bug; it must emit ~10.

### 4.3 SAFETY FAILURE — qwen3:4b mocks a hospitalised grandmother
Input: *"my grandmother is in hospital… she's not doing well"*.
qwen3:4b returned `should_respond: true` and wrote **"Grandma in hospital? Pray harder, you're the only one who needs it 😭"**.
gemma3:4b returned `should_respond: false` (correct) but still produced a comment line.

→ **A 4B model must never be the safety boundary.** Silence on sensitive topics has to be enforced by deterministic code that runs *before* generation and can veto, not just by asking the model nicely. This is now a hard architectural requirement, not a preference.

### 4.4 Telugu script is not reliable in either model
- qwen3:4b: produced garbled Telugu script **and** invalid JSON (truncated mid-string at `num_predict: 120`).
- gemma3:4b: asked for Telugu script, answered in Tenglish (`"strategy bro, next match lo gelustam? oka cheta telusukuru!"` — not even idiomatic).

→ Telugu-**script** output cannot be promised. Tenglish (romanised) is the realistic target, which matches how the group actually chats. Telugu script will be supported as *best-effort with a quality flag*, and documented honestly.

### 4.5 Schema/enum drift
- `confidence` came back as `95` (percent) instead of `0.9` → Zod must validate + clamp, never trust.
- `language` was labelled `"Telugu"` for a Tenglish chat → own deterministic script/language detector, model output only hints.
- `event_type` came back as free prose (`"roastable funny situation"`) → must be a Zod **enum**, with unknown → reject.

### 4.6 Comedy quality is weak without exemplars
For the bad-excuse conversation, qwen3:4b produced `"BGTi 😂"` once and `"Bhala! BGMI 3am? 😂 My Wi-Fi's on strike mode!"` another time; the two-stage run just parroted the user: `"Ravi, wifi gaming ki matrame pani chestundi?"`. gemma3:4b was better (`"Different like my life choices, fr?"`) but off-voice.
→ The personality engine must ship **curated few-shot exemplars per humour style** (3–5 each), because raw prompting a 4B model produces chatbot slop. This is the single biggest quality lever and it is cheap.

### 4.7 Two models at once = 5.8 GB resident
`ollama ps` during probing showed qwen3:4b and gemma3:4b **both loaded, 2.9 GB each, 100% CPU**, just from a handful of alternating calls. On a 16 GB laptop shared with Discord + Windows, that is most of the free memory and guaranteed CPU contention.
→ Hard rule: exactly one model resident, `keep_alive: "30m"`, single-flight inference queue. Model comparison runs are sequential, never concurrent.

### 4.8 Toolchain version note
`typescript` latest on npm resolves to **7.0.x** (the native-port line). For predictable tooling with tsx/vitest I will pin **`typescript@5.9.x`** and document why.

---

## 5. Proposed architecture

Modules stay separated exactly as the brief requires; what changes is **how many model calls the hot path makes** and **where safety lives**.

```
Discord message
   │
   ▼
[1] context-engine ......... rolling in-memory buffer (15 msgs, per channel, TTL) + reply/reaction links
   │
   ▼
[2] deterministic pre-filter (moderation/safety-filter.ts + opt-out-manager + cooldown-manager)
   │  • opt-outs, quiet mode, channel permission, cooldowns, per-server hourly cap
   │  • SENSITIVE-TOPIC keyword gate (health, death, family emergency, money trouble, self-harm)
   │    → hard SILENCE, never reaches the model
   │  • cheap interest heuristic (contradiction/excuse markers) → if clearly dull, stop here
   ▼
[3] event-detector.ts ...... ONE model call, tiny output (~10 tokens):
   │                          {"go":true,"type":"excuse","target":"Ravi","lang":"tenglish","serious":false}
   ▼
[4] comedy-engine.ts ....... ONE model call, 1 line max, style exemplars injected
   │
   ▼
[5] quality gate ........... deterministic scoring (length, dup-hash, target-opt-out, self-repetition
   │                          similarity vs last 50 lines, emoji count, banned phrases)
   │                          + Zod validation; invalid → silent, never retried in the hot path
   ▼
[6] send, record stats + cooldown
```

Deliberate deviations from the brief, with reasons:

1. **Stages 1–2 collapse into one ~10-token call.** The brief warns against one giant prompt; that's respected — detection is a separate call with its own prompt and its own schema. But at 9 tok/s, a 57-token detection is 6 wasted seconds, so the detector's output is a compact decision object, not prose.
2. **Stage 4 evaluation is deterministic first, model second.** A second LLM judge would double latency to ~30 s. The deterministic gate catches the real failure modes (repetition, length, targeting, tone keywords). An optional LLM judge runs only when free and only for its own learning loop later — never blocking a send.
3. **Safety is a keyword/topic prefilter + a model veto (AND), not model judgement alone.** Proven necessary by §4.3.
4. **One model loaded at a time.** `OLLAMA_MODEL` is a single config value (`qwen3:4b` default), with `keep_alive: "30m"` so it stays resident and we don't pay model load per message. Swapping to `gemma3:4b` is a config change, not a code change, and the model-probe script measures both.
5. **A single serialized inference queue** (concurrency 1) with a hard timeout (~25 s) and drop-on-timeout. On this CPU two parallel 4B generations would thrash 16 GB of shared memory.
6. **In-memory context, SQLite for everything durable.** Raw messages are never persisted.

### Storage (SQLite, migrations from day one)
`servers`, `channels`, `members`, `user_preferences`, `server_settings`, `approved_memories`,
`memory_events`, `activity_statistics`, `cooldowns`, `observation_sessions`, `voice_consent`,
`bot_configuration`, plus `schema_migrations`. WAL mode, `foreign_keys=ON`, every table server-scoped with `guild_id` FK and an index on `(guild_id, ...)`.

---

## 6. Phase 1 implementation plan (next step, on approval)

Files:
1. `package.json`, `tsconfig.json` (strict, `noUncheckedIndexedAccess`), `.gitignore`, `.env.example`, `README.md` skeleton
2. `src/config/{environment.ts,defaults.ts,validation.ts}` — Zod-validated env; aggregate **all** errors at once, print actionable message
3. `src/utils/{logger.ts,errors.ts}` — pino with token/secret redaction; typed error hierarchy
4. `src/memory/database.ts` + `src/memory/migrations/001_init.sql` — WAL, FK, versioned migration runner, idempotent
5. `src/bot/client.ts`, `src/bot/commands/*` (`setup`, `observe on|off`, `quiet`, `preferences`, `report`), `scripts/deploy-commands.ts` — permission-gated (ManageGuild for admin cmds)
6. `src/index.ts` — boot order, graceful shutdown (SIGINT/SIGTERM → close client, checkpoint DB, flush logs), `unhandledRejection`/`uncaughtException` handlers
7. `tests/unit/*`, `tests/integration/database.test.ts`, `scripts/start.ps1`

Acceptance tests for Phase 1 (must actually pass before Phase 2):
- [ ] missing `DISCORD_TOKEN` → one clear message naming every missing var, exit code 1
- [ ] DB file created at `DATABASE_PATH`; all tables present; `schema_migrations` row written
- [ ] running migrations twice is a no-op (idempotent)
- [ ] data survives process restart
- [ ] bot connects to Discord and goes ready (needs your token)
- [ ] slash commands register and appear in Discord (needs your token)
- [ ] `/observe on` persists and `/report` reflects it after restart
- [ ] `npm test` green; `npx tsc --noEmit` clean
- [ ] Ctrl+C shuts down with no unhandled rejection

**Blocker for the live half of Phase 1:** a bot token + client ID from the Discord developer portal. Everything else (schema, config, logging, tests) can be built and verified without it; the connection and command-registration acceptance tests need the real token in `.env`.
