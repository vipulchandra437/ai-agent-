import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chat, pickModel } from './lib/ollama.js';
import { Store } from './lib/store.js';
import { createMailer } from './lib/mailer.js';
import { Pipeline, PipelineError } from './lib/pipeline.js';
import { createSystem } from './lib/system.js';
import { createPhone } from './lib/phone.js';
import { createTools } from './lib/tools.js';
import { createTelegram } from './lib/telegram.js';
import { createAuth, createLoginGuard, isLoopback, parseCookies } from './lib/auth.js';
import { Memory, parseRemember } from './lib/memory.js';
import { Scheduler } from './lib/schedules.js';
import { createInstant } from './lib/instant.js';
import { createSysinfo } from './lib/sysinfo.js';
import SSE from './lib/sse.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const loopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(host);
const pin = process.env.APP_PIN || '';
if (!loopbackHost && !pin) {
  console.error(`Refusing to start on HOST=${host} without APP_PIN. Set APP_PIN in .env (or use HOST=127.0.0.1).`);
  process.exit(1);
}
const auth = createAuth(pin);
const loginGuard = createLoginGuard();

const store = new Store(path.join(root, 'data', 'jobs.json'));
const memory = new Memory(path.join(root, 'data', 'memory.json'));
const system = createSystem({ projectRoot: root });
const phone = createPhone({ projectRoot: root });
const sysinfo = createSysinfo();
const tools = createTools({ system, phone, sysinfo });

const clipText = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// Memory + the last few jobs give the agent follow-up context ("fix it", "send that").
function buildContext(currentJob) {
  const parts = [];
  const mem = memory.promptText();
  if (mem) parts.push(`Memory:\n${mem}`);
  const recent = store
    .list()
    .filter((j) => j.id !== currentJob?.id && j.text && !parseRemember(j.text))
    .slice(0, 3)
    .reverse();
  if (recent.length) {
    const lines = recent.map((j) => {
      const results = (j.tasks || [])
        .map((t) => clipText(t.output || t.error || '', 300))
        .filter(Boolean)
        .join(' ');
      return `- User asked: "${clipText(j.text, 220)}" (${j.status})${results ? ` → ${results}` : ''}`;
    });
    parts.push(`Recent work (oldest first):\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

const chatIds = (process.env.TELEGRAM_CHAT_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
let tg = null;
const pipeline = new Pipeline({
  llm: chat,
  store,
  mailer: createMailer(),
  workspaceDir: path.join(root, 'workspace'),
  tools,
  instant: createInstant({ system, sysinfo }),
  getContext: (job) => buildContext(job),
  onApproval: (job, apr) => tg?.notifyApproval(job, apr),
  onFinished: (job) => {
    tg?.notifyFinished(job);
    sse.completeJob(job.id, job.tasks[0]?.output || '');
  },
});

// SSE — server-sent events for live job streaming
const sse = new SSE({ interval: 400, maxBuffer: 2000 });
sse.setStore(store);
sse.startServer(server, io);

const scheduler = new Scheduler({
  file: path.join(root, 'data', 'schedules.json'),
  onDue: (schedule) => {
    const job = pipeline.startJob(schedule.text);
    console.log(`Scheduled: ${schedule.label} → ${schedule.text} (${job.id})`);
    return job.id;
  },
});

// Shared by the HTTP API and Telegram: remember commands and schedules are handled without the LLM.
async function submitText(text) {
  const clean = String(text ?? '').trim();
  if (!clean) throw new PipelineError('text is required');
  const remember = parseRemember(clean);
  if (remember) {
    const item = memory.add(remember);
    return pipeline.recordNote(clean, `Remember: ${item.text}`, `Yaad rakh liya: ${item.text}`);
  }
  const schedule = scheduler.create(clean);
  if (schedule) return { scheduled: true, schedule };
  const job = await pipeline.submit(clean);
  // Register job with SSE for live streaming
  sse.registerJob(job.id, '');
  // Job progress is pushed via pipeline.onFinished;
  // Initial state is already in the store; SSE will pick it up on connect.
  return job;
}

tg = createTelegram({
  token: process.env.TELEGRAM_BOT_TOKEN || '',
  chatIds,
  onMessage: async (text) => {
    const r = await submitText(text);
    return r.scheduled ? { id: r.schedule.id, title: `Scheduled: ${r.schedule.label} — ${r.schedule.text}` } : r;
  },
  onCallback: async (jobId, aprId, decision) => {
    const job = await pipeline.resolveApproval(jobId, aprId, decision);
    const apr = job.approvals.find((a) => a.id === aprId);
    if (decision === 'approve' && apr?.status === 'error') throw new Error(apr.error || 'Action failed');
    return job;
  },
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function send(res, status, data, extra = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new PipelineError('Body too large', 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new PipelineError('Invalid JSON', 400);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const remote = req.socket.remoteAddress || '';
    const local = isLoopback(remote);
    const token = parseCookies(req.headers.cookie).todo_session;
    const authed = local || !auth.required || auth.valid(token);

    if (p === '/api/health' && req.method === 'GET') {
      try {
        return send(res, 200, { ok: true, model: await pickModel() });
      } catch (err) {
        return send(res, 200, { ok: false, model: null, error: err.message });
      }
    }

    if (p === '/api/auth' && req.method === 'GET') {
      return send(res, 200, { required: auth.required, authed });
    }
    if (p === '/api/auth' && req.method === 'POST') {
      if (loginGuard.blocked(remote)) throw new PipelineError('Too many attempts — try again in 10 minutes', 429);
      const { pin: attempt } = await readBody(req);
      if (!auth.checkPin(attempt)) {
        loginGuard.fail(remote);
        throw new PipelineError('Wrong PIN', 401);
      }
      loginGuard.clear(remote);
      const session = auth.issue();
      return send(res, 200, { ok: true }, {
        'set-cookie': `todo_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 24 * 3600}`,
      });
    }
    if (p === '/api/auth/logout' && req.method === 'POST') {
      auth.revoke(token);
      return send(res, 200, { ok: true }, { 'set-cookie': 'todo_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }

    if (p.startsWith('/api/')) {
      if (!authed) throw new PipelineError('PIN required', 401);

      if (p === '/api/memory' && req.method === 'GET') {
        return send(res, 200, memory.list());
      }
      if (p === '/api/memory' && req.method === 'POST') {
        const { text } = await readBody(req);
        if (!text || !String(text).trim()) throw new PipelineError('text is required');
        return send(res, 201, memory.add(text));
      }
      let m = p.match(/^\/api\/memory\/([\w-]+)$/);
      if (m && req.method === 'DELETE') {
        if (!memory.remove(m[1])) throw new PipelineError('Memory not found', 404);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/schedules' && req.method === 'GET') {
        return send(res, 200, scheduler.list());
      }
      m = p.match(/^\/api\/schedules\/([\w-]+)$/);
      if (m && req.method === 'DELETE') {
        if (!scheduler.remove(m[1])) throw new PipelineError('Schedule not found', 404);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/jobs' && req.method === 'GET') {
        return send(res, 200, store.list());
      }
      if (p === '/api/jobs' && req.method === 'POST') {
        const { text } = await readBody(req);
        return send(res, 201, await submitText(text));
      }
      m = p.match(/^\/api\/jobs\/([\w-]+)$/);
      if (m && req.method === 'GET') {
        const job = store.get(m[1]);
        if (!job) throw new PipelineError('Job not found', 404);
        return send(res, 200, job);
      }
      if (m && req.method === 'DELETE') {
        return send(res, 200, pipeline.deleteJob(m[1]));
      }
      m = p.match(/^\/api\/jobs\/([\w-]+)\/approvals\/([\w-]+)$/);
      if (m && req.method === 'POST') {
        const { decision } = await readBody(req);
        const job = await pipeline.resolveApproval(m[1], m[2], decision);
        return send(res, 200, job);
      }
      throw new PipelineError('Not found', 404);
    }

    let file = path.resolve(publicDir, p === '/' ? 'index.html' : `.${p}`);
    if (!file.startsWith(publicDir + path.sep)) throw new PipelineError('Not found', 404);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(publicDir, 'index.html');
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(fs.readFileSync(file));
  } catch (err) {
    send(res, err.status || 500, { error: err.message });
  }
});

server.listen(port, host, () => {
  console.log(`To-Do Agent running → http://localhost:${port}`);
  if (!loopbackHost) console.log(`Phone on same Wi-Fi: http://<PC-IP>:${port} (PIN required)`);
  console.log(`Allowed folders: ${system.roots().map((r) => `${r.alias}=${r.dir}`).join(' | ')}`);
  scheduler.start();
  const pending = scheduler.list().length;
  if (pending) console.log(`Schedules: ${pending} active next=${new Date(scheduler.list()[0].nextRunAt).toLocaleString()}`);
  if (tg.polling) {
    tg.start();
    console.log(
      chatIds.length
        ? `Telegram bot: on (${chatIds.length} chat${chatIds.length > 1 ? 's' : ''})`
        : 'Telegram bot: polling — message your bot to get your chat ID, then add it to TELEGRAM_CHAT_IDS'
    );
  } else {
    console.log('Telegram bot: off (set TELEGRAM_BOT_TOKEN in .env)');
  }
});
