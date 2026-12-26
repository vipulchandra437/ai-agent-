# To-Do Agent

Local AI to-do agent powered by **Ollama**. You give a work list — it splits the work into 3 buckets and runs it through 3 sub-agents, always testing the result.

## What it does

1. **Classifier** breaks your work list into:
   - ⚡ **Self** — the agent does it internally (research, writing, planning, coding, files)
   - 🌐 **Outside** — email/message that must go out; waits for your approval before sending
   - 🙋 **Yours** — needs your approval/decision before work starts
2. Each task runs through:
   - 🔍 **Researcher** — plans how to do it
   - 🛠️ **Worker** — does the work (returns text, files, or email/message drafts)
   - ✅ **Tester** — verifies the result; on fail the Worker retries (max 3 attempts)
3. **Approval popup** — nothing is sent and no "Yours" task starts without your OK.
4. **Big "Work is done" popup** when everything is finished.

## Requirements

- Node.js 20+ (tested on v24)
- [Ollama](https://ollama.com) running locally with a model, e.g. `ollama pull llama3.2`

## Run

```bash
npm start
```

Open http://localhost:3000

Optional: copy `.env.example` to `.env` and adjust:

```bash
OLLAMA_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2:latest
PORT=3000
```

Email sending is disabled until SMTP details are added to `.env` **and** `nodemailer` is installed (`npm install nodemailer`). Even then, it sends **only** after you approve.

## Test

```bash
npm test
```

Runs 9 tests on the pipeline: classification, approval gate, retries, file sandbox, failure handling — using a fake LLM (no Ollama needed).

## Project layout

```
server.js            HTTP server + API + static UI
lib/ollama.js        Ollama chat API client
lib/agents.js        Classifier / Researcher / Worker / Tester prompts
lib/pipeline.js      Job orchestration, approvals, retries, file sandbox
lib/store.js         JSON storage (data/jobs.json)
lib/mailer.js        Email / message sending (env-based)
public/              Premium single-page UI
tests/               node:test suite
workspace/           Files created by worker (per job/task)
data/                Saved jobs (data/jobs.json)
```

## API

- `GET /api/health` — server + Ollama status
- `GET /api/jobs` — all jobs
- `POST /api/jobs` — `{ "text": "your work list" }`
- `GET /api/jobs/:id` — one job (tasks + approvals)
- `POST /api/jobs/:id/approvals/:aprId` — `{ "decision": "approve" | "reject" }`

## Safety

- Emails/messages are **never** sent without explicit approval.
- Worker files are sandboxed inside `workspace/<job>/<task>/`; path traversal is rejected.
- Secrets stay in `.env` (never hardcoded).
