import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { classify, research, work, test } from './agents.js';

const MAX_ATTEMPTS = 3;
const MAX_TOOL_ROUNDS = 5;
const MAX_TOOL_CALLS = 10;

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
  constructor({ llm, store, mailer, workspaceDir = 'workspace', tools = null, onApproval = null, onFinished = null, getContext = null }) {
    this.llm = llm;
    this.store = store;
    this.mailer = mailer;
    this.workspaceDir = path.resolve(workspaceDir);
    this.tools = tools;
    this.onApproval = onApproval;
    this.onFinished = onFinished;
    this.getContext = getContext;
    this.tails = new Map();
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

  startJob(text) {
    const job = this.store.put({
      id: newId('job'),
      text,
      title: text.slice(0, 80),
      status: 'running',
      createdAt: Date.now(),
      finishedAt: null,
      error: null,
      tasks: [],
      approvals: [],
    });
    this._enqueue(job.id, () => this._run(job.id).catch((err) => this._fail(job.id, err)));
    return job;
  }

  // Instantly-done job with no LLM call (used for "remember ..." commands).
  recordNote(text, title, output) {
    const now = Date.now();
    return this.store.put({
      id: newId('job'),
      text,
      title: title.slice(0, 80),
      status: 'done',
      createdAt: now,
      finishedAt: now,
      error: null,
      tasks: [
        {
          id: newId('task'),
          title: title.slice(0, 200),
          bucket: 'self',
          estMinutes: 1,
          status: 'done',
          attempts: 1,
          agentMs: 0,
          research: '',
          output,
          files: [],
          feedback: '',
          error: '',
          toolLog: [],
          toolRound: 0,
          plan: [],
          stepsDone: [],
        },
      ],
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

  async _run(jobId) {
    const job = this.store.get(jobId);
    if (!job) return;
    let tasks = null;
    let lastErr = null;
    const context = this._context(job);
    for (let attempt = 1; attempt <= 3 && !tasks; attempt++) {
      try {
        tasks = await classify(this.llm, job.text, context);
      } catch (err) {
        lastErr = err;
      }
    }
    if (!tasks) {
      job.status = 'error';
      job.error = `Classifier: ${lastErr?.message || 'failed'}`;
      this.store.put(job);
      this._notifyFinished(job);
      return;
    }
    job.tasks = tasks.map((t) => ({
      id: newId('task'),
      ...t,
      status: 'pending',
      attempts: 0,
      agentMs: 0,
      research: '',
      output: '',
      files: [],
      feedback: '',
      error: '',
      toolLog: [],
      toolRound: 0,
      plan: [],
      stepsDone: [],
    }));
    this.store.put(job);
    for (const task of job.tasks) {
      try {
        await this._processTask(job, task);
      } catch (err) {
        task.status = 'failed';
        task.error = err.message;
        this.store.put(job);
      }
    }
    this._settle(job);
  }

  async _processTask(job, task) {
    if (task.bucket === 'yours') {
      task.status = 'waiting_approval';
      this._pushApproval(job, {
        id: newId('apr'),
        taskId: task.id,
        kind: 'decision',
        status: 'pending',
        question: `Approve to start: "${task.title}"?`,
        createdAt: Date.now(),
      });
      return;
    }
    await this._workFlow(job, task);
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

  async _workFlow(job, task, { resumed = false } = {}) {
    const startedAt = Date.now();
    try {
      job.status = 'running';
      job.finishedAt = null;
      job.notifiedDone = false;
      if (!resumed) {
        task.status = 'researching';
        this.store.put(job);
        if (!task.research) {
          try {
            task.research = await research(this.llm, task);
          } catch (err) {
            task.research = '';
            console.error('Research failed:', err.message);
          }
          this.store.put(job);
        }
      }

      let result = { pass: false, feedback: resumed ? task.feedback || '' : '' };
      let attempt = resumed ? Math.max(1, task.attempts || 1) : 1;
      for (; attempt <= MAX_ATTEMPTS; attempt++) {
        task.status = 'working';
        task.attempts = attempt;
        task.error = '';
        this.store.put(job);

        let out = null;
        let rounds = 0;
        let workerFailed = false;
        const context = this._context(job);
        for (;;) {
          try {
            out = await work(this.llm, task, task.research, result.feedback, this._toolInfo(task), context);
          } catch (err) {
            result = { pass: false, feedback: `Worker error: ${err.message}` };
            task.feedback = result.feedback;
            this.store.put(job);
            workerFailed = true;
            break;
          }
          // Only outside tasks may send something; small models sometimes invent actions on internal tasks.
          if (task.bucket !== 'outside') out.actions = [];
          if (out.plan.length) {
            task.plan = out.plan;
            task.stepsDone = out.done;
            this.store.put(job);
          }

          const calls = this._normalizeToolCalls(out.tools);
          const mutating = calls.filter((c) => !c.invalid && c.mutating);
          const immediate = calls.filter((c) => c.invalid || !c.mutating);

          if (immediate.length) {
            await this._runImmediateTools(task, immediate);
            this.store.put(job);
          }

          if (mutating.length) {
            task.toolRound = (task.toolRound || 0) + 1;
            task.status = 'waiting_approval';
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

          rounds++;
          if (!immediate.length || rounds > MAX_TOOL_ROUNDS) break;
        }
        if (workerFailed) continue;

        task.output = out.content;
        let written;
        try {
          written = this._writeFiles(job.id, task.id, out.files);
        } catch (err) {
          result = { pass: false, feedback: `File write rejected: ${err.message}` };
          task.feedback = result.feedback;
          this.store.put(job);
          continue;
        }
        task.files = written;

        const missing = this._missingFiles(job.id, task.id, written);
        task.status = 'testing';
        this.store.put(job);
        if (missing.length) {
          result = { pass: false, feedback: `Files missing or empty: ${missing.join(', ')}` };
        } else {
          try {
            result = await test(this.llm, task, task.research, out, written);
          } catch (err) {
            result = { pass: false, feedback: `Tester error: ${err.message}` };
          }
        }
        task.feedback = result.feedback;
        this.store.put(job);

        if (result.pass) {
          if (out.actions.length) {
            task.status = 'waiting_approval';
            this._requestSendApprovals(job, task, out.actions);
          } else {
            task.status = 'done';
            this.store.put(job);
          }
          return;
        }
      }

      task.status = 'failed';
      task.error = result.feedback || 'Failed verification after retries';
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
      await this._workFlow(job, task, { resumed: true });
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

      if (approval.kind === 'decision') {
        if (decision === 'reject') {
          approval.status = 'rejected';
          task.status = 'cancelled';
          this.store.put(job);
          this._settle(job);
          return this.store.get(jobId);
        }
        // Return at once; run the work on the queue so the approval popup never hangs.
        approval.status = 'approved';
        task.status = 'pending';
        job.status = 'running';
        job.finishedAt = null;
        job.notifiedDone = false;
        this.store.put(job);
        const taskId = task.id;
        this._enqueue(jobId, async () => {
          const j = this.store.get(jobId);
          if (!j) return;
          const t = j.tasks.find((x) => x.id === taskId);
          if (!t) return;
          try {
            await this._workFlow(j, t);
          } catch (err) {
            t.status = 'failed';
            t.error = err.message;
          }
          this._settle(j);
        });
        return this.store.get(jobId);
      }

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

      // Send approvals (email / message)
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
