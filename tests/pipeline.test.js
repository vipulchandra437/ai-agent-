import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pipeline } from '../lib/pipeline.js';
import { Store } from '../lib/store.js';
import { createSystem } from '../lib/system.js';
import { createTools } from '../lib/tools.js';

const agentJson = (data) => JSON.stringify({ reply: '', plan: [], done: [], files: [], actions: [], tools: [], ...data });

function makeSetup({ solveFor, instant = null, sendFails = false, getContext = null, tools = null, store = null } = {}) {
  const calls = { solve: [], sent: [] };
  const llm = async (messages, opts = {}) => {
    const user = messages[1]?.content || '';
    calls.solve.push({ system: messages[0].content, user, opts });
    if (solveFor) return solveFor(user, calls.solve.length, opts);
    return agentJson({ reply: 'Ho gaya.' });
  };
  const mailer = {
    async sendEmail(m) {
      if (sendFails) throw new Error('SMTP not configured (.env)');
      calls.sent.push({ type: 'email', ...m });
    },
    async sendMessage(m) {
      if (sendFails) throw new Error('Message gateway not configured (.env)');
      calls.sent.push({ type: 'message', ...m });
    },
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-agent-'));
  const pipeline = new Pipeline({ llm, store: store || new Store(null), mailer, workspaceDir: tmp, instant, tools, getContext });
  return { pipeline, store: pipeline.store, calls, tmp };
}

test('one agent call answers and saves the requested file', async () => {
  const { pipeline, store, tmp, calls } = makeSetup({
    solveFor: () =>
      agentJson({
        reply: 'Plan ready.',
        plan: ['Draft plan', 'Save file'],
        done: ['Draft plan', 'Save file'],
        files: [{ path: 'plans/launch.md', content: '# Launch\n- step 1' }],
      }),
  });
  const started = pipeline.startJob('Write launch plan and save it as plans/launch.md');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(calls.solve.length, 1);
  assert.match(calls.solve[0].system, /^\[AGENT\]/);
  assert.equal(job.status, 'done');
  assert.equal(job.tasks.length, 1);
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.tasks[0].output, 'Plan ready.');
  assert.deepEqual(job.tasks[0].plan, ['Draft plan', 'Save file']);
  assert.deepEqual(job.tasks[0].stepsDone, ['Draft plan', 'Save file']);
  assert.equal(job.tasks[0].files[0].path, 'plans/launch.md');
  assert.ok(fs.existsSync(path.join(tmp, started.id, job.tasks[0].id, 'plans', 'launch.md')));
});

test('memory and recent work reach the agent prompt', async () => {
  const { pipeline, store, calls } = makeSetup({
    getContext: () => 'Memory:\n- My name is Vipul',
    solveFor: () => agentJson({ reply: 'Theek hai Vipul.' }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.match(calls.solve[0].user, /My name is Vipul/);
  assert.match(calls.solve[0].system, /"plan"/);
  assert.equal(job.tasks[0].status, 'done');
});

test('email waits for approval and sends only after approve', async () => {
  const { pipeline, store, calls } = makeSetup({
    solveFor: () =>
      agentJson({
        reply: 'Draft ready.',
        actions: [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi, here is the plan.' }],
      }),
  });
  const started = pipeline.startJob('Email the launch plan to client@example.com');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

  assert.equal(job.status, 'waiting_approval');
  assert.equal(job.tasks[0].status, 'waiting_approval');
  const apr = job.approvals[0];
  assert.equal(apr.kind, 'send');
  assert.equal(apr.type, 'email');
  assert.equal(calls.sent.length, 0);
  assert.match(calls.solve[0].system, /"actions"/);

  await pipeline.resolveApproval(job.id, apr.id, 'approve');
  job = store.get(job.id);
  assert.equal(job.approvals.find((a) => a.id === apr.id).status, 'sent');
  assert.deepEqual(calls.sent, [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi, here is the plan.' }]);
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.status, 'done');
});

test('reject cancels the email without sending', async () => {
  const { pipeline, store, calls } = makeSetup({
    solveFor: () =>
      agentJson({
        reply: 'Draft ready.',
        actions: [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi' }],
      }),
  });
  const started = pipeline.startJob('Email the plan to client@example.com');
  await pipeline.wait(started.id);
  let job = store.get(started.id);
  const apr = job.approvals[0];

  await pipeline.resolveApproval(job.id, apr.id, 'reject');
  job = store.get(job.id);
  assert.equal(calls.sent.length, 0);
  assert.equal(job.approvals.find((a) => a.id === apr.id).status, 'rejected');
  assert.equal(job.tasks[0].status, 'cancelled');
  assert.equal(job.status, 'done');
});

test('failed send is reported and nothing is marked sent', async () => {
  const { pipeline, store, calls } = makeSetup({
    sendFails: true,
    solveFor: () =>
      agentJson({
        reply: 'Draft ready.',
        actions: [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi' }],
      }),
  });
  const started = pipeline.startJob('Email the plan to client@example.com');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

  await pipeline.resolveApproval(job.id, job.approvals[0].id, 'approve');
  job = store.get(job.id);
  assert.equal(calls.sent.length, 0);
  assert.equal(job.approvals[0].status, 'error');
  assert.match(job.approvals[0].error, /SMTP not configured/);
  assert.equal(job.tasks[0].status, 'failed');
  assert.match(job.tasks[0].error, /SMTP not configured/);
});

test('send actions invented on a normal request are dropped', async () => {
  const { pipeline, store, calls } = makeSetup({
    solveFor: () =>
      agentJson({
        reply: 'Plan done.',
        files: [{ path: 'plan.md', content: '# Plan' }],
        actions: [{ type: 'email', to: 'boss@example.com', subject: 'Plan', body: 'Done' }],
      }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.approvals.length, 0);
  assert.equal(calls.sent.length, 0);
  assert.doesNotMatch(calls.solve[0].system, /"actions"/);
});

test('read-only tool runs immediately and its result comes back to the agent', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-read-'));
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'in.txt'), 'file body');
  const tools = createTools({ system: createSystem({ roots: [{ alias: 'work', dir: work }] }) });
  const { pipeline, store, calls } = makeSetup({
    tools,
    solveFor: (user, n) => {
      if (n === 1) return agentJson({ reply: '', plan: ['List work folder'], tools: [{ tool: 'list_files', path: 'work' }] });
      return agentJson({ reply: 'Work folder mein in.txt hai.', done: ['List work folder'] });
    },
  });
  const started = pipeline.startJob('List files in work folder');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(calls.solve.length, 2);
  assert.equal(job.approvals.length, 0);
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.tasks[0].toolLog[0].tool, 'list_files');
  assert.equal(job.tasks[0].toolLog[0].ok, true);
  assert.match(job.tasks[0].toolLog[0].output, /in\.txt/);
  assert.match(calls.solve[1].user, /System tool results so far/);
  assert.match(calls.solve[1].user, /in\.txt/);
  assert.equal(job.tasks[0].output, 'Work folder mein in.txt hai.');
});

test('mutating tool waits for approval, then runs and finishes the task', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-tools-'));
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const tools = createTools({ system: createSystem({ roots: [{ alias: 'work', dir: work }] }) });
  const { pipeline, store, calls } = makeSetup({
    tools,
    solveFor: (user, n) => {
      if (n === 1) {
        return agentJson({
          reply: '',
          plan: ['Write file'],
          tools: [{ tool: 'write_file', path: 'work/out.txt', content: 'saved by tool' }],
        });
      }
      return agentJson({ reply: 'File saved on your PC.', plan: ['Write file'], done: ['Write file'] });
    },
  });
  const started = pipeline.startJob('Save note on PC');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

  assert.equal(job.status, 'waiting_approval');
  assert.equal(job.tasks[0].status, 'waiting_approval');
  assert.equal(job.approvals.length, 1);
  const apr = job.approvals[0];
  assert.equal(apr.kind, 'tool');
  assert.equal(apr.tool, 'write_file');
  assert.equal(fs.existsSync(path.join(work, 'out.txt')), false);

  await pipeline.resolveApproval(job.id, apr.id, 'approve');
  await pipeline.wait(job.id);
  job = store.get(job.id);

  assert.equal(fs.readFileSync(path.join(work, 'out.txt'), 'utf8'), 'saved by tool');
  assert.equal(job.approvals[0].status, 'executed');
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.status, 'done');
  assert.equal(job.tasks[0].output, 'File saved on your PC.');
  assert.match(job.tasks[0].toolLog[0].output, /Wrote 13 bytes/);
  assert.equal(calls.solve.length, 2);
});

test('rejecting a mutating tool logs it and lets the agent reply without running it', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-reject-'));
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const tools = createTools({ system: createSystem({ roots: [{ alias: 'work', dir: work }] }) });
  const { pipeline, store } = makeSetup({
    tools,
    solveFor: (user, n) => {
      if (n === 1) return agentJson({ reply: '', tools: [{ tool: 'delete_path', path: 'work/a.txt' }] });
      return agentJson({ reply: 'Theek hai, delete nahi kiya.' });
    },
  });
  const started = pipeline.startJob('Delete work/a.txt?');
  await pipeline.wait(started.id);
  const job = store.get(started.id);
  const apr = job.approvals[0];

  await pipeline.resolveApproval(job.id, apr.id, 'reject');
  await pipeline.wait(job.id);
  const after = store.get(job.id);
  assert.equal(after.approvals[0].status, 'rejected');
  assert.equal(after.tasks[0].toolLog[0].ok, false);
  assert.match(after.tasks[0].toolLog[0].output, /rejected/);
  assert.equal(after.tasks[0].output, 'Theek hai, delete nahi kiya.');
  assert.equal(after.tasks[0].status, 'done');
});

test('invalid agent JSON is retried, then the task fails cleanly', async () => {
  const { pipeline, store, calls } = makeSetup({
    solveFor: (user, n) => (n === 1 ? 'this is not json' : agentJson({ reply: 'Second try worked.' })),
  });
  const first = pipeline.startJob('Write launch plan');
  await pipeline.wait(first.id);
  assert.equal(store.get(first.id).tasks[0].status, 'done');
  assert.equal(store.get(first.id).tasks[0].attempts, 2);
  assert.equal(calls.solve.length, 2);
  assert.match(calls.solve[1].user, /previous attempt failed/i);

  const broken = makeSetup({ solveFor: () => 'always broken' });
  const second = broken.pipeline.startJob('Write launch plan');
  await broken.pipeline.wait(second.id);
  const job = broken.store.get(second.id);
  assert.equal(job.tasks[0].status, 'failed');
  assert.equal(job.tasks[0].attempts, 2);
  assert.match(job.tasks[0].error, /previous attempt failed/i);
  assert.equal(job.status, 'done');
});

test('empty reply is retried and then fails if still empty', async () => {
  const { pipeline, store, calls } = makeSetup({
    solveFor: (user, n) => (n === 1 ? agentJson({ reply: '' }) : agentJson({ reply: 'Ab jawab hai.' })),
  });
  const started = pipeline.startJob('Say something');
  await pipeline.wait(started.id);
  const job = store.get(started.id);
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.tasks[0].attempts, 2);
  assert.equal(job.tasks[0].output, 'Ab jawab hai.');
  assert.match(calls.solve[1].user, /reply was empty/);

  const empty = makeSetup({ solveFor: () => agentJson({ reply: '' }) });
  const second = empty.pipeline.startJob('Say something');
  await empty.pipeline.wait(second.id);
  assert.equal(empty.store.get(second.id).tasks[0].status, 'failed');
});

test('streamed reply is saved while the job is still working', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-stream-'));
  const st = new Store(null);
  let jobId = '';
  let midOutput = null;
  const llm = async (messages, opts) => {
    opts.onDelta('{"reply":"Half');
    await new Promise((r) => setTimeout(r, 60));
    midOutput = st.get(jobId).tasks[0].output;
    return agentJson({ reply: 'Halfway done' });
  };
  const pipeline = new Pipeline({ llm, store: st, mailer: {}, workspaceDir: tmp });
  const job = pipeline.startJob('Say hello');
  jobId = job.id;
  await pipeline.wait(job.id);
  assert.equal(midOutput, 'Half');
  assert.equal(st.get(job.id).tasks[0].output, 'Halfway done');
});

test('unsafe file paths are rejected and nothing is written outside the task workspace', async () => {
  const { pipeline, store, tmp, calls } = makeSetup({
    solveFor: () =>
      agentJson({ reply: 'bad', files: [{ path: '../evil.txt', content: 'x' }] }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'failed');
  assert.match(job.tasks[0].error, /Unsafe path/);
  assert.equal(fs.existsSync(path.join(tmp, started.id, 'evil.txt')), false);
  assert.equal(calls.solve.length, 2);
});

test('instant handler answers without the LLM, and failures are reported cleanly', async () => {
  const calls = { solve: 0 };
  const instant = async (text) => {
    if (text === 'list desktop') return { output: 'Folder C:\\Desktop:\n      a.txt', toolLog: [{ tool: 'list_files', args: { path: 'desktop' }, ok: true, output: 'x' }] };
    if (text === 'break') return { failed: true, output: 'Folder not found: C:\\Nope' };
    return null;
  };
  const { pipeline, store } = makeSetup({
    instant,
    solveFor: () => {
      calls.solve++;
      return agentJson({ reply: 'Agent answer.' });
    },
  });

  const fast = pipeline.startJob('list desktop');
  await pipeline.wait(fast.id);
  const fastJob = store.get(fast.id);
  assert.equal(fastJob.status, 'done');
  assert.equal(fastJob.tasks[0].instant, true);
  assert.equal(fastJob.tasks[0].output, 'Folder C:\\Desktop:\n      a.txt');
  assert.equal(fastJob.tasks[0].toolLog[0].tool, 'list_files');
  assert.equal(calls.solve, 0);

  const broken = pipeline.startJob('break');
  await pipeline.wait(broken.id);
  const brokenJob = store.get(broken.id);
  assert.equal(brokenJob.tasks[0].status, 'failed');
  assert.match(brokenJob.tasks[0].error, /Folder not found/);
  assert.equal(calls.solve, 0);

  const normal = pipeline.startJob('plan my week');
  await pipeline.wait(normal.id);
  assert.equal(store.get(normal.id).tasks[0].output, 'Agent answer.');
  assert.equal(calls.solve, 1);
});

test('a reply claiming a PC action with no tool call is retried instead of trusted', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-claim-'));
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const tools = createTools({ system: createSystem({ roots: [{ alias: 'work', dir: work }] }) });
  const { pipeline, store, calls } = makeSetup({
    tools,
    solveFor: (user, n) => {
      if (n === 1) return agentJson({ reply: 'I ran the command successfully. Output: hi' });
      return agentJson({ reply: 'Main command nahi chala sakta bina tool ke — batao kaunsa command?' });
    },
  });
  const started = pipeline.startJob('run echo hi on my PC');
  await pipeline.wait(started.id);
  const task = store.get(started.id).tasks[0];
  assert.equal(calls.solve.length, 2);
  assert.equal(task.status, 'done');
  assert.equal(task.attempts, 2);
  assert.equal(task.toolLog.length, 0);
  assert.match(calls.solve[1].user, /no tool ran yet/);
  assert.match(task.output, /command nahi chala/);

  const liar = makeSetup({
    tools,
    solveFor: () => agentJson({ reply: 'I ran the command successfully.' }),
  });
  const bad = liar.pipeline.startJob('run echo hi on my PC');
  await liar.pipeline.wait(bad.id);
  const badTask = liar.store.get(bad.id).tasks[0];
  assert.equal(badTask.status, 'failed');
  assert.match(badTask.error, /no tool ran yet/);

  const hinglish = makeSetup({
    tools,
    solveFor: (user, n) => {
      if (n === 1) return agentJson({ reply: 'Maine temp files clean kar diya, RAM free ho gaya.' });
      return agentJson({ reply: 'Temp files main clean nahi kar sakta tool ke bina.' });
    },
  });
  const h = hinglish.pipeline.startJob('clean temp files');
  await hinglish.pipeline.wait(h.id);
  assert.equal(hinglish.calls.solve.length, 2);
  assert.match(hinglish.calls.solve[1].user, /no tool ran yet/);
  assert.equal(hinglish.store.get(h.id).tasks[0].status, 'done');
});

test('repeated invalid tool calls are retried, not reported as success', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-invalid-'));
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const tools = createTools({ system: createSystem({ roots: [{ alias: 'work', dir: work }] }) });
  const { pipeline, store, calls } = makeSetup({
    tools,
    solveFor: (user, n) => {
      if (n <= 5) return agentJson({ reply: 'I ran it.', tools: [{ tool: 'run_command', command: 'echo hi', cwd: 'cmd' }] });
      return agentJson({ reply: 'Command nahi chala — galat folder tha. Batao kahan chalana hai?' });
    },
  });
  const started = pipeline.startJob('run echo hi in cmd');
  await pipeline.wait(started.id);
  const job = store.get(started.id);
  const task = job.tasks[0];

  assert.equal(calls.solve.length, 6);
  assert.equal(task.status, 'done');
  assert.equal(task.attempts, 2);
  assert.equal(task.toolLog.every((e) => e.ok === false), true);
  assert.equal(task.output, 'Command nahi chala — galat folder tha. Batao kahan chalana hai?');
  assert.match(calls.solve[5].user, /Feedback from last attempt/);
  assert.match(calls.solve[5].user, /Tool calls kept failing/);

  const stuck = makeSetup({
    tools,
    solveFor: () => agentJson({ reply: 'I ran it.', tools: [{ tool: 'run_command', command: 'echo hi', cwd: 'cmd' }] }),
  });
  const bad = stuck.pipeline.startJob('run echo hi in cmd');
  await stuck.pipeline.wait(bad.id);
  const badTask = stuck.store.get(bad.id).tasks[0];
  assert.equal(badTask.status, 'failed');
  assert.match(badTask.error, /Tool calls kept failing/);
});

test('submit finishes instant commands before replying, and queues normal work for the agent', async () => {
  let solved = 0;
  const { pipeline, store } = makeSetup({
    instant: async (text) => (text === 'open notepad' ? { output: 'Opened notepad.' } : null),
    solveFor: () => {
      solved++;
      return agentJson({ reply: 'Agent answer.' });
    },
  });

  const fast = await pipeline.submit('open notepad');
  assert.equal(fast.status, 'done');
  assert.equal(fast.tasks[0].instant, true);
  assert.equal(fast.tasks[0].output, 'Opened notepad.');
  assert.equal(solved, 0);

  const slow = await pipeline.submit('plan my week');
  await pipeline.wait(slow.id);
  assert.equal(store.get(slow.id).status, 'done');
  assert.equal(store.get(slow.id).tasks[0].output, 'Agent answer.');
  assert.equal(solved, 1);
  assert.equal(store.get(slow.id).tasks.length, 1);
});

test('jobs left running by a previous server process are closed on startup', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-recover-')), 'jobs.json');
  const stale = {
    id: 'job_old',
    text: 'old work',
    title: 'old work',
    status: 'running',
    createdAt: 1,
    finishedAt: null,
    error: null,
    tasks: [],
    approvals: [{ id: 'apr_old', status: 'pending' }],
  };
  fs.writeFileSync(file, JSON.stringify([stale]));
  const store = new Store(file);
  const pipeline = new Pipeline({ llm: async () => '', store, mailer: {}, workspaceDir: path.join(path.dirname(file), 'ws') });
  const job = store.get('job_old');
  assert.equal(job.status, 'error');
  assert.match(job.error, /Server restarted/);
  assert.equal(job.approvals[0].status, 'expired');
  assert.equal(pipeline.wait('job_old') instanceof Promise, true);
});

test('deleteJob removes the job and its workspace files', async () => {
  const { pipeline, store, tmp } = makeSetup({
    solveFor: () => agentJson({ reply: 'Done.', files: [{ path: 'note.md', content: '# Note' }] }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const dir = path.join(tmp, started.id);
  assert.ok(fs.existsSync(dir));

  assert.deepEqual(pipeline.deleteJob(started.id), { ok: true });
  assert.equal(store.get(started.id), undefined);
  assert.equal(fs.existsSync(dir), false);
  assert.throws(() => pipeline.deleteJob(started.id), /Job not found/);
});
