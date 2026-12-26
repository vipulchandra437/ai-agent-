import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { solve } from './agents.js';

const MAX_ATTEMPTS = 2;
const MAX_TOOL_ROUNDS = 4;
const MAX_TOOL_CALLS = 8;
const STREAM_FLUSH_MS = 400;
// Claims that a real PC/phone action happened, when no tool actually ran.
const CLAIMS_ACTION =
  /\b(?:I(?:'ve| have)? (?:ran|executed|opened|deleted|moved|sent|dialed|dialled)|successfully (?:ran|executed|opened|deleted|sent)|command (?:ran|executed) successfully)|(?:main[e]? ne .{0,40}(?:kar diya|kar di|clean kar|band kar|chala diya|bhej diya|hata diya|khol diya)|(?:clean|delete|kill|band|hata|chala|bhej|khol)[a-z]*\s+kar diya|(?:kar|de)\s+diya\s+(?:hai|h[uo])|ho gaya,?\s+(?:RAM|file|command|process))/i;

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}\n… (truncated)` : t;
};

export class PipelineError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const newId = (prefix) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;

export class Pipeline {
  constructor({ llm, store, mailer, workspaceDir = 'workspace', tools = null, instant = null, onApproval = null, onFinished = null, getContext = null }) {
    this.llm = llm;
    this.store = store;
    this.mailer = mailer;
    this.workspaceDir = path.resolve(workspaceDir);
    this.tools = tools;
    this.instant = instant;
    this.onApproval = onApproval;
    this.onFinished = onFinished;
    this.getContext = getContext;
    this.tails = new Map();
    this._recoverStale();
  }

  // Jobs left "running" by a previous server process will never finish; close them so the UI is not stuck.
  _recoverStale() {
    for (const job of this.store.list()) {
      if (job.status !== 'running') continue;
      job.status = 'error';
      job.error = job.error || 'Server restarted before this work finished.';
      job.finishedAt = job.finishedAt || Date.now();
      for (const a of job.approvals || []) if (a.status === 'pending') a.status = 'expired';
      this.store.put(job);
    }
  }

  _context(job) {
    if (!this.getContext) return '';
    try {
      return String(this.getContext(job) || '').slice(0, 2500);
    } catch {
      return '';
    }
  }

  _enqueue(jobId, fn) {
    const prev = this.tails.get(jobId) || Promise.resolve();
    const run = prev.then(fn);
    this.tails.set(jobId, run.then(() => {}, () => {}));
    return run;
  }

  wait(jobId) {
    return (this.tails.get(jobId) || Promise.resolve()).catch(() => {});
  }

  _notifyApproval(job, apr) {
    if (!this.onApproval) return;
    try {
      const r = this.onApproval(job, apr);
      if (r?.catch) r.catch((err) => console.error('onApproval failed:', err.message));
    } catch (err) {
      console.error('onApproval failed:', err.message);
    }
  }

  _notifyFinished(job) {
    if (!this.onFinished) return;
    try {
      const r = this.onFinished(job);
      if (r?.catch) r.catch((err) => console.error('onFinished failed:', err.message));
    } catch (err) {
      console.error('onFinished failed:', err.message);
    }
  }

  _pushApproval(job, apr) {
    job.approvals.push(apr);
    this.store.put(job);
    this._notifyApproval(job, apr);
    return apr;
  }

  _newTask(title) {
    return {
      id: newId('task'),
      title: String(title || '').slice(0, 200),
      status: 'pending',
      attempts: 0,
      agentMs: 0,
      output: '',
      files: [],
      feedback: '',
      error: '',
      toolLog: [],
      toolRound: 0,
      plan: [],
      stepsDone: [],
      instant: false,
    };
  }

  _createJob(text) {
    return this.store.put({
      id: newId('job'),
      text,
      title: String(text).slice(0, 80),
      status: 'running',
      createdAt: Date.now(),
      finishedAt: null,
      error: null,
      tasks: [],
      approvals: [],
    });
  }

  startJob(text) {
    const job = this._createJob(text);
    this._enqueue(job.id, () => this._run(job.id).catch((err) => this._fail(job.id, err)));
    return job;
  }

  // Tries the instant handler before replying, so simple commands come back already finished.
  async submit(text) {
    if (!this.instant) return this.startJob(text);
    const job = this._createJob(text);
    let result = null;
    try {
      result = await this.instant(text);
    } catch (err) {
      result = { failed: true, output: err.message };
    }
    if (!result) {
      this._enqueue(job.id, () => this._run(job.id, { skipInstant: true }).catch((err) => this._fail(job.id, err)));
      return job;
    }
    const task = this._newTask(text);
    job.tasks = [task];
    task.instant = true;
    task.attempts = 1;
    task.toolLog = result.toolLog || [];
    if (result.action) {
      // Deterministic real action (e.g. clean temp / kill process): always goes through an approval card.
      const call = this._normalizeToolCalls([result.action])[0];
      if (call.invalid) {
        task.status = 'failed';
        task.error = call.invalid;
      } else {
        task.status = 'waiting_approval';
        task.toolRound = 1;
        this._pushApproval(job, {
          id: newId('apr'),
          taskId: task.id,
          kind: 'tool',
          tool: call.tool,
          args: call.args,
          preview: this.tools.preview(call),
          status: 'pending',
          round: 1,
          createdAt: Date.now(),
        });
      }
    } else if (result.failed) {
      task.status = 'failed';
      task.error = result.output || 'Failed';
    } else {
      task.status = 'done';
      task.output = result.output || '';
    }
    this._settle(job);
    return this.store.get(job.id);
  }

  // Instantly-done job with no LLM call (used for "remember ..." commands).
  recordNote(text, title, output) {
    const now = Date.now();
    const task = { ...this._newTask(title), status: 'done', attempts: 1, output };
    return this.store.put({
      id: newId('job'),
      text,
      title: title.slice(0, 80),
      status: 'done',
      createdAt: now,
      finishedAt: now,
      error: null,
      tasks: [task],
      approvals: [],
      notifiedDone: true,
    });
  }

  _fail(jobId, err) {
    const job = this.store.get(jobId);
    if (!job) return;
    job.status = 'error';
    job.error = err.message;
    this.store.put(job);
    this._notifyFinished(job);
  }

  async _run(jobId, { skipInstant = false } = {}) {
    const job = this.store.get(jobId);
    if (!job) return;
    const task = this._newTask(job.text);
    job.tasks = [task];
    this.store.put(job);

    if (this.instant && !skipInstant) {
      let result = null;
      const startedAt = Date.now();
      try {
        result = await this.instant(job.text);
      } catch (err) {
        result = { failed: true, output: err.message };
      }
      if (result) {
        task.instant = true;
        task.attempts = 1;
        task.agentMs = Date.now() - startedAt;
        task.toolLog = result.toolLog || [];
        if (result.failed) {
          task.status = 'failed';
          task.error = result.output || 'Failed';
        } else {
          task.status = 'done';
          task.output = result.output || '';
        }
        this._settle(job);
        return;
      }
    }

    await this._agentFlow(job, task);
    this._settle(job);
  }

  _toolInfo(task) {
    if (!this.tools || !this.tools.names().length) return null;
    const log = (task.toolLog || [])
      .slice(-5)
      .map((e, i) => `${i + 1}. ${e.tool}(${clip(JSON.stringify(e.args), 300)}) -> ${e.ok ? 'OK' : 'FAILED'}: ${clip(e.output, 1800)}`)
      .join('\n');
    return { guide: this.tools.guide(), log };
  }

  _normalizeToolCalls(calls) {
    const out = [];
    for (const raw of Array.isArray(calls) ? calls.slice(0, MAX_TOOL_CALLS) : []) {
      if (!this.tools || !this.tools.names().length) {
        out.push({ tool: String(raw?.tool ?? raw?.name ?? 'tool'), args: {}, invalid: 'No real-system tools are available.' });
        continue;
      }
      try {
        const call = this.tools.normalize(raw);
        out.push({ ...call, mutating: this.tools.isMutating(call.tool) });
      } catch (err) {
        out.push({ tool: String(raw?.tool ?? raw?.name ?? 'tool'), args: {}, invalid: err.message });
      }
    }
    return out;
  }

  async _runImmediateTools(task, calls) {
    for (const call of calls) {
      if (call.invalid) {
        task.toolLog.push({ tool: call.tool, args: {}, ok: false, output: call.invalid, at: Date.now() });
        continue;
      }
      try {
        const output = await this.tools.execute(call.tool, call.args);
        task.toolLog.push({ tool: call.tool, args: call.args, ok: true, output: clip(output, 4000), at: Date.now() });
      } catch (err) {
        task.toolLog.push({ tool: call.tool, args: call.args, ok: false, output: err.message, at: Date.now() });
      }
    }
  }

  async _agentFlow(job, task, { resumed = false } = {}) {
    const startedAt = Date.now();
    try {
      job.status = 'running';
      job.finishedAt = null;
      job.notifiedDone = false;

      let feedback = resumed ? task.feedback || '' : '';
      let attempt = resumed ? Math.max(1, task.attempts || 1) : 1;
      for (; attempt <= MAX_ATTEMPTS; attempt++) {
        task.status = 'working';
        task.attempts = attempt;
        task.error = '';
        this.store.put(job);

        let out = null;
        let lastCalls = [];
        let rounds = 0;
        let lastFlush = 0;
        const context = this._context(job);
        let next = null;
        for (;;) {
          task.output = '';
          const onReply = (text) => {
            const now = Date.now();
            if (now - lastFlush < STREAM_FLUSH_MS) return;
            lastFlush = now;
            task.output = text;
            this.store.put(job);
          };
          try {
            out = await solve(this.llm, { text: job.text, context, toolInfo: this._toolInfo(task), feedback, onReply });
          } catch (err) {
            feedback = `The previous attempt failed (${err.message}). Return ONLY valid JSON in the exact shape.`;
            task.feedback = feedback;
            task.output = '';
            this.store.put(job);
            next = 'retry';
            break;
          }
          if (out.plan.length) {
            task.plan = out.plan;
            task.stepsDone = out.done;
            this.store.put(job);
          }

          const calls = this._normalizeToolCalls(out.tools);
          lastCalls = calls;
          const invalid = calls.filter((c) => c.invalid);
          const mutating = calls.filter((c) => !c.invalid && c.mutating);
          const immediate = calls.filter((c) => !c.invalid && !c.mutating);

          if (invalid.length || immediate.length) {
            await this._runImmediateTools(task, [...invalid, ...immediate]);
            this.store.put(job);
          }

          if (mutating.length) {
            task.toolRound = (task.toolRound || 0) + 1;
            task.status = 'waiting_approval';
            task.feedback = '';
            task.output = '';
            for (const call of mutating) {
              this._pushApproval(job, {
                id: newId('apr'),
                taskId: task.id,
                kind: 'tool',
                tool: call.tool,
                args: call.args,
                preview: this.tools.preview(call),
                status: 'pending',
                round: task.toolRound,
                createdAt: Date.now(),
              });
            }
            return;
          }

          if (!calls.length) break;
          rounds++;
          if (rounds > MAX_TOOL_ROUNDS) {
            // The model kept asking for tools (often with bad arguments); never trust its reply as the result.
            feedback = `Tool calls kept failing after ${MAX_TOOL_ROUNDS} rounds (last error: ${clip(task.toolLog.at(-1)?.output || 'invalid tool call', 300)}). Fix the tool arguments or answer without tools.`;
            task.feedback = feedback;
            task.output = '';
            this.store.put(job);
            next = 'retry';
            break;
          }
        }
        if (next === 'retry') continue;

        task.output = out.reply || '';
        let written;
        try {
          written = this._writeFiles(job.id, task.id, out.files);
        } catch (err) {
          feedback = `File write rejected: ${err.message}`;
          task.feedback = feedback;
          this.store.put(job);
          continue;
        }
        task.files = written;

        const missing = this._missingFiles(job.id, task.id, written);
        if (missing.length) {
          feedback = `Files missing or empty: ${missing.join(', ')}`;
          task.feedback = feedback;
          this.store.put(job);
          continue;
        }
        if (!task.output && !written.length && !out.actions.length) {
          feedback = 'The reply was empty. Answer the request completely in "reply".';
          task.feedback = feedback;
          this.store.put(job);
          continue;
        }
        if (this.tools && !lastCalls.length && !(task.toolLog || []).length && CLAIMS_ACTION.test(task.output)) {
          feedback = 'You said a PC action ran, but no tool ran yet. Put the real tool request in "tools" (never claim it ran yourself). If it cannot be done, say so honestly.';
          task.feedback = feedback;
          task.output = '';
          this.store.put(job);
          continue;
        }
        if (!task.output && written.length) task.output = `Saved: ${written.map((f) => f.path).join(', ')}`;

        if (out.actions.length) {
          task.status = 'waiting_approval';
          this._requestSendApprovals(job, task, out.actions);
        } else {
          task.status = 'done';
        }
        this.store.put(job);
        return;
      }

      task.status = 'failed';
      task.error = feedback || 'Failed after retries';
      this.store.put(job);
    } finally {
      task.agentMs = (task.agentMs || 0) + (Date.now() - startedAt);
      this.store.put(job);
    }
  }

  _writeFiles(jobId, taskId, files) {
    const base = path.join(this.workspaceDir, jobId, taskId);
    const out = [];
    for (const f of files) {
      const target = path.resolve(base, f.path);
      if (!target.startsWith(base + path.sep)) throw new Error(`Unsafe path: ${f.path}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.content, 'utf8');
      out.push({ path: path.relative(base, target).replace(/\\/g, '/'), bytes: Buffer.byteLength(f.content) });
    }
    return out;
  }

  _missingFiles(jobId, taskId, files) {
    const base = path.join(this.workspaceDir, jobId, taskId);
    return files
      .filter((f) => {
        const target = path.join(base, f.path);
        return !fs.existsSync(target) || fs.statSync(target).size === 0;
      })
      .map((f) => f.path);
  }

  _requestSendApprovals(job, task, actions) {
    for (const a of actions) {
      this._pushApproval(job, {
        id: newId('apr'),
        taskId: task.id,
        kind: 'send',
        type: a.type,
        to: a.to || '',
        subject: a.subject || '',
        body: a.body || '',
        status: 'pending',
        createdAt: Date.now(),
      });
    }
  }

  async _resumeToolRound(jobId, taskId, round) {
    const job = this.store.get(jobId);
    if (!job) return;
    const task = job.tasks.find((t) => t.id === taskId);
    if (!task) return;
    try {
      const aprs = job.approvals.filter((a) => a.kind === 'tool' && a.taskId === taskId && a.round === round);
      for (const a of aprs) {
        if (a.status === 'rejected') {
          task.toolLog.push({ tool: a.tool, args: a.args, ok: false, output: 'User rejected this action.', at: Date.now() });
          continue;
        }
        if (a.status !== 'approved') continue;
        try {
          const output = await this.tools.execute(a.tool, a.args);
          a.status = 'executed';
          a.result = clip(output, 2000);
          a.error = undefined;
          task.toolLog.push({ tool: a.tool, args: a.args, ok: true, output: clip(output, 4000), at: Date.now() });
        } catch (err) {
          a.status = 'error';
          a.error = err.message;
          task.toolLog.push({ tool: a.tool, args: a.args, ok: false, output: err.message, at: Date.now() });
        }
        this.store.put(job);
      }
      if (task.instant) {
        const done = aprs.filter((a) => a.status === 'executed');
        const failed = aprs.find((a) => a.status === 'error');
        if (done.length) {
          task.output = done.map((a) => a.result || '').filter(Boolean).join('\n');
          task.status = failed ? 'failed' : 'done';
          if (failed) task.error = failed.error;
        } else if (failed) {
          task.status = 'failed';
          task.error = failed.error;
        } else {
          task.status = 'cancelled';
          task.output = 'Theek hai, cancel kar diya — kuch change nahi kiya.';
        }
        this.store.put(job);
      } else {
        await this._agentFlow(job, task, { resumed: true });
      }
    } catch (err) {
      task.status = 'failed';
      task.error = err.message;
    }
    this._settle(job);
  }

  resolveApproval(jobId, approvalId, decision) {
    if (!['approve', 'reject'].includes(decision)) throw new PipelineError('decision must be approve or reject');
    return this._enqueue(jobId, async () => {
      const job = this.store.get(jobId);
      if (!job) throw new PipelineError('Job not found', 404);
      const approval = job.approvals.find((a) => a.id === approvalId);
      if (!approval) throw new PipelineError('Approval not found', 404);
      if (!['pending', 'error'].includes(approval.status)) throw new PipelineError(`Approval already ${approval.status}`, 409);

      const task = job.tasks.find((t) => t.id === approval.taskId);
      approval.resolvedAt = Date.now();

      if (approval.kind === 'tool') {
        approval.status = decision === 'approve' ? 'approved' : 'rejected';
        this.store.put(job);
        const round = approval.round || 0;
        const roundAprs = job.approvals.filter((a) => a.kind === 'tool' && a.taskId === task.id && a.round === round);
        if (roundAprs.every((a) => a.status !== 'pending')) {
          job.status = 'running';
          job.finishedAt = null;
          job.notifiedDone = false;
          task.status = 'working';
          this.store.put(job);
          const id = job.id;
          const taskId = task.id;
          this._enqueue(id, () => this._resumeToolRound(id, taskId, round));
        }
        return this.store.get(jobId);
      }

      if (approval.kind === 'send') {
        if (decision === 'approve') {
          try {
            if (approval.type === 'email') {
              await this.mailer.sendEmail({ to: approval.to, subject: approval.subject, body: approval.body });
            } else {
              await this.mailer.sendMessage({ to: approval.to, body: approval.body });
            }
            approval.status = 'sent';
            approval.error = undefined;
          } catch (err) {
            approval.status = 'error';
            approval.error = err.message;
          }
        } else {
          approval.status = 'rejected';
        }

        const mine = job.approvals.filter((a) => a.taskId === task.id && a.kind === 'send');
        if (mine.every((a) => a.status !== 'pending')) {
          const failed = mine.find((a) => a.status === 'error');
          if (failed) {
            task.status = 'failed';
            task.error = failed.error;
          } else if (mine.some((a) => a.status === 'sent')) {
            task.status = 'done';
          } else {
            task.status = 'cancelled';
          }
        }
        this.store.put(job);
        this._settle(job);
        return this.store.get(jobId);
      }

      throw new PipelineError('This approval is from an older version. Delete the job and send the request again.', 409);
    });
  }

  _settle(job) {
    const pending = job.approvals.some((a) => a.status === 'pending');
    job.status = pending ? 'waiting_approval' : 'done';
    if (!pending) job.finishedAt = Date.now();
    this.store.put(job);
    if (!pending && !job.notifiedDone) {
      job.notifiedDone = true;
      this.store.put(job);
      this._notifyFinished(job);
    }
    return job;
  }

  deleteJob(jobId) {
    const job = this.store.get(jobId);
    if (!job) throw new PipelineError('Job not found', 404);
    if (job.status === 'running') throw new PipelineError('Job is still running', 409);
    this.store.remove(jobId);
    fs.rmSync(path.join(this.workspaceDir, jobId), { recursive: true, force: true });
    return { ok: true };
  }
}
