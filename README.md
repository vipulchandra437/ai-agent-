# To-Do Agent

Local AI work agent powered by **Ollama**. Write what you want in plain language — common commands answer instantly on your PC, everything else runs through one fast streaming agent that uses real PC/phone tools (with approval), remembers your preferences and follows up on earlier work.

## What it does

1. **Instant commands (no LLM, under a second)** — handled directly in code:
   - `remember mera naam Vipul hai` — saved to memory, shown in chat
   - `list files on my desktop` / `read desktop/notes.txt`
   - `open notepad` / `open example.com`
   - `check my system` / `system status` / `mera pc slow kyu hai` — live PC report (CPU load, RAM, disks, battery, top memory processes, startup apps)
   - `clean temp files` / `kill process 1234` — real actions that always show an approval card first (temp = `%TEMP%` files older than 2 days; in-use files are skipped)
   - schedules and reminders (see below)

2. **One fast agent** — for open-ended work (writing, plans, files, research, code, system health) a single agent call returns the reply, a short plan and any file contents. Read-only tools (`list_files`, `read_file`, `system_report`) run right away; mutating tools (write/delete/run command/phone, `kill_process`, `clean_temp`) wait for your approval and then the agent finishes the job. Files are verified in code, retries are capped at 2 attempts.

3. **Chat-style thread** — streaming reply with a live step timeline; follow-ups ("isko theek karo", "send it") get your memory and the last few jobs as context.

4. **Memory & Schedules drawers** — header buttons open slide-over panels; memories are saved in `data/memory.json`, schedules in `data/schedules.json`, and both are used in later prompts.

5. **Scheduled jobs / reminders** — type in the composer, e.g.:
   - `every day at 9am make my daily plan`
   - `every monday at 10:00 send weekly report`
   - `every 30 minutes check email`
   - `in 10 minutes remind me to stretch`
   - `remind me at 5pm call mom`
   The PC must be on at the scheduled time (timer runs inside the server).

6. **Approval modal** — nothing is sent and no mutating PC/phone action runs without your OK.

7. **Model choice** — auto-picks the best installed model: `qwen3:4b` → `qwen2.5:3b` → `llama3.2:latest` (override with `OLLAMA_MODEL`). Qwen3 runs with thinking off for speed and clean JSON.

8. **System health** (`check my system`) — instant PC report without calling the LLM: OS, uptime, CPU load, RAM used/free, disks C:/D:, battery %, top memory processes (with PIDs), startup apps. Powered by `lib/sysinfo.js` and Windows PowerShell.

9. **Safe system actions** — two mutating tools that always require approval first:
   - `clean temp files` → approval card "Clean old temp files?" → deletes only `%TEMP%` files older than 2 days; in-use files are skipped silently
   - `kill process 1234` → approval card "Stop this process on your PC?" → force-stops the process by PID; PID must be ≥ 8 and cannot be your own process

## Requirements

- Node.js 20+ (tested on v24)
- [Ollama](https://ollama.com) running locally with a model (`ollama pull qwen3:4b` recommended; `llama3.2` also works)

## Run

```bash
npm start
```

Open http://localhost:3000

Optional: copy `.env.example` to `.env` and adjust:

```bash
OLLAMA_URL=http://localhost:11434
# OLLAMA_MODEL=qwen3:4b        # optional; auto-detected when empty
PORT=3000
HOST=127.0.0.1                 # use 0.0.0.0 for phone access on same Wi-Fi (APP_PIN required)
# APP_PIN=123456
```

Email sending is disabled until SMTP details are added to `.env`; it sends **only** after you approve. Telegram bot, Android phone tools (ADB) and real-system tools are optional — see `.env.example`.

## Test

```bash
npm test
```

Runs the `node:test` suite with a fake LLM (no Ollama needed): instant commands, system report + temp-clean/kill-process approval actions, single-agent replies/plans/streaming, tool approvals, email approvals, retries, file sandbox, mailer (real SMTP path), memory, schedule parser + scheduler, model preference, PIN auth + login guard, system tools sandbox, phone ADB, Telegram approvals.

51 tests pass.

## Project layout

```
server.js            HTTP server + API (auth, jobs, memory, schedules) + static UI
lib/ollama.js        Ollama chat client (with streaming) + model preference
lib/agents.js        Single agent prompt + JSON parsing helpers
lib/instant.js       Instant commands (list/read files, open app/URL, system report/clean/kill) without the LLM
lib/sysinfo.js       PC health report + safe system actions (clean %TEMP%, stop a process)
lib/pipeline.js      Job orchestration, instant path, tool loop, approvals, retries, file sandbox
lib/memory.js        User memory store + "remember ..." parser
lib/schedules.js     Natural-language schedule parser + timer scheduler
lib/store.js         JSON storage (data/jobs.json)
lib/auth.js          PIN auth, sessions, login rate limit
lib/system.js        Allowed-folder file ops, commands, apps, URLs
lib/tools.js         System/phone tool definitions for the worker
lib/phone.js         Android control via ADB
lib/telegram.js      Telegram bot notifications + approvals
lib/mailer.js        Email / message sending (env-based)
lib/cleanup.js       Workspace cleanup (removes old job folders and orphaned task directories)
public/              Premium single-page UI + PWA (manifest, service worker, icons)
tests/               node:test suite
workspace/           Files created by worker (per job/task)
data/                Saved jobs, memory, schedules
```

## API

- `GET /api/health` — server + Ollama status
- `GET /api/auth` / `POST /api/auth` / `POST /api/auth/logout` — PIN login (remote only)
- `GET /api/jobs` — all jobs
- `POST /api/jobs` — `{ "text": "..." }` → job (instant commands also return a job), or `{ scheduled: true, schedule }`
- `GET /api/jobs/:id` — one job (tasks + approvals + plan)
- `DELETE /api/jobs/:id` — delete job + its workspace files
- `POST /api/jobs/:id/approvals/:aprId` — `{ "decision": "approve" | "reject" }`
- `GET /api/memory` / `POST /api/memory` `{ "text": "..." }` / `DELETE /api/memory/:id`
- `GET /api/schedules` / `DELETE /api/schedules/:id`

## Safety

- Emails/messages are **never** sent without explicit approval.
- Agent-created files are sandboxed inside `workspace/<job>/<task>/`; path traversal is rejected.
- Real-system tools are limited to allowed folders (`ALLOWED_DIRS`), `.env` is blocked, and mutating tools wait for approval.
- System actions: `system_report` is read-only; `kill_process` (PID >= 8, never the app's own process) and `clean_temp` (only `%TEMP%` files older than 2 days) always need approval.
- Secrets stay in `.env` (never hardcoded). Remote access requires `APP_PIN`.

## Files added in this redesign

| File | Purpose |
|---|---|
| `lib/instant.js` | Instant commands without the LLM (list/read/open/system-report/clean/kill) |
| `lib/sysinfo.js` | PC health report + safe system actions (Windows PowerShell) |
| `lib/pipeline.js` | Job orchestration, instant path, tool loop, approvals, retries, file sandbox |
| `lib/tools.js` | System/phone tool definitions with approval guards |
| `public/index.html` | Chat-first UI with pill drawers (Memory/Schedules), composer, hint chips, PIN login, approval modal |
| `public/app.js` | Thread render, drawer tabs, instant badge, streaming text, approval modal auto-show |
| `public/styles.css` | Dark premium theme, drawers, streaming cursor, mobile rules (1280/390/360/320) |
| `public/sw.js` | Service worker (cache `todo-agent-v3`) |
| `lib/cleanup.js` | Workspace cleanup (removes old job folders >30 days, orphaned task directories) |
| `.env.example` | Configuration guide — what to set in `.env` for email/Telegram/PIN |
| `.env` | Sample env file (OLLAMA_MODEL=qwen3:4b, PORT=3000, APP_PIN optional) |
| `Dockerfile` | Multi-stage Docker build for easy deployment |

## Quick start checklist

- [ ] Run `npm start` → opens `http://localhost:3000`
- [ ] Type `check my system` → instant PC report (2.5s)
- [ ] Type `clean temp files` → approval card appears; Approve to delete, Reject to cancel
- [ ] Type `kill process 4321` → approval card appears; Approve to stop, Reject to cancel
- [ ] Type `remember mera naam Vipul hai` → memory saved, shown in chat drawer
- [ ] Type `list files on my desktop` → instant file listing (0 LLM)
- [ ] Open Memory/Schedules drawers → add/view entries
- [ ] Check `data/jobs.json`, `data/memory.json`, `data/schedules.json` — all start `[]`

## Recommendations (for production use)

| Item | Effort | Impact |
|---|---|---|
| Add `.env` file | Low | ✅ Enables email/Telegram/PIN |
| Add Dockerfile | Medium | ✅ Isolated deployment |
| Add workspace cleanup script | Low | ✅ Prevents disk accumulation |
| Add SSE endpoint | Medium | ✅ Real-time streaming (replaces polling) |
| Cross-platform sysinfo | Medium | ✅ macOS/Linux support |

## Notes

- **CPU model speed**: `qwen3:4b` on CPU-only runs at ~6.7 tokens/sec. Open-ended jobs take 55–70s. Instant commands (<1s) are unaffected.
- **No `.env`**: Server prints ".env not found" and continues without email/Telegram/PIN. Copy `.env.example` to enable.
- **Approval modal**: Every mutating action (`clean_temp`, `kill_process`) shows a card before executing. Reject = cancel, Approve = run.
- **Data**: `jobs.json`, `memory.json`, `schedules.json` are all `[]` at start. Old jobs can be deleted via `DELETE /api/jobs/:id`.
- **Safety**: `MAX_TOOL_ROUNDS=4` (retry on failure, never fake success) + `CLAIMS_ACTION` regex (rejects first-person PC-action claims without tool calls).

## Credits

Built with Node.js, Ollama, and a single-streaming-agent architecture. UI designed for premium dark theme, mobile-responsive (1280×390/360/320 tested, 0 console errors, 0 horizontal overflow).
