# To-Do Agent

Local AI work agent powered by **Ollama**. You write what you want done in plain language — it splits the work into 3 buckets, runs each task through Researcher → Worker → Tester, uses real PC/phone tools (with approval), remembers your preferences and follows up on earlier work.

## What it does

1. **Classifier** breaks your request into:
   - ⚡ **Self** — the agent does it internally (research, writing, planning, coding, files)
   - 🌐 **Outside** — email/message that must go out; waits for your approval before sending
   - 🙋 **Yours** — needs your approval/decision before work starts
2. Each task runs through:
   - 🔍 **Researcher** — short, concrete notes
   - 🛠️ **Worker** — plans steps, does the work (text, files, drafts), can call system/phone tools one round at a time
   - ✅ **Tester** — verifies the result; on fail the Worker retries (max 3 attempts)
3. **Chat-style thread** — every request is shown as a user bubble + agent reply; follow-ups ("isko theek karo", "send it") get the last few jobs as context.
4. **Memory** — add facts in the Memory panel or type `remember mera naam Vipul hai`; saved in `data/memory.json` and used in later prompts.
5. **Scheduled jobs / reminders** — type in the composer, e.g.:
   - `every day at 9am make my daily plan`
   - `every monday at 10:00 send weekly report`
   - `every 30 minutes check email`
   - `in 10 minutes remind me to stretch`
   - `remind me at 5pm call mom`
   The PC must be on at the scheduled time (timer runs inside the server).
6. **Approval popup** — nothing is sent and no "Yours"/mutating tool action runs without your OK.
7. **Model choice** — auto-picks the best installed model: `qwen3:4b` → `qwen2.5:3b` → `llama3.2:latest` (override with `OLLAMA_MODEL`). Qwen3 runs with thinking off for speed and clean JSON.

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

Runs the `node:test` suite with a fake LLM (no Ollama needed): pipeline classification/approvals/retries/file sandbox/tool approvals, mailer (real SMTP path), memory, schedule parser + scheduler, model preference, planner steps + follow-up context, PIN auth + login guard, system tools sandbox, phone ADB, Telegram approvals.

## Project layout

```
server.js            HTTP server + API (auth, jobs, memory, schedules) + static UI
lib/ollama.js        Ollama chat client + model preference
lib/agents.js        Classifier / Researcher / Worker / Tester prompts
lib/pipeline.js      Job orchestration, plans, approvals, retries, file sandbox
lib/memory.js        User memory store + "remember ..." parser
lib/schedules.js     Natural-language schedule parser + timer scheduler
lib/store.js         JSON storage (data/jobs.json)
lib/auth.js          PIN auth, sessions, login rate limit
lib/system.js        Allowed-folder file ops, commands, apps, URLs
lib/tools.js         System/phone tool definitions for the worker
lib/phone.js         Android control via ADB
lib/telegram.js      Telegram bot notifications + approvals
lib/mailer.js        Email / message sending (env-based)
public/              Premium single-page UI + PWA (manifest, service worker, icons)
tests/               node:test suite
workspace/           Files created by worker (per job/task)
data/                Saved jobs, memory, schedules
```

## API

- `GET /api/health` — server + Ollama status
- `GET /api/auth` / `POST /api/auth` / `POST /api/auth/logout` — PIN login (remote only)
- `GET /api/jobs` — all jobs
- `POST /api/jobs` — `{ "text": "..." }` → job, `{ scheduled: true, schedule }`, or instant remember job
- `GET /api/jobs/:id` — one job (tasks + approvals + plan)
- `DELETE /api/jobs/:id` — delete job + its workspace files
- `POST /api/jobs/:id/approvals/:aprId` — `{ "decision": "approve" | "reject" }`
- `GET /api/memory` / `POST /api/memory` `{ "text": "..." }` / `DELETE /api/memory/:id`
- `GET /api/schedules` / `DELETE /api/schedules/:id`

## Safety

- Emails/messages are **never** sent without explicit approval.
- Worker files are sandboxed inside `workspace/<job>/<task>/`; path traversal is rejected.
- Real-system tools are limited to allowed folders (`ALLOWED_DIRS`), `.env` is blocked, and mutating tools wait for approval.
- Secrets stay in `.env` (never hardcoded). Remote access requires `APP_PIN`.
