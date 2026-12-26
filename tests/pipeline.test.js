import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pipeline } from '../lib/pipeline.js';
import { Store } from '../lib/store.js';

const DEFAULT_TASKS = [
  { title: 'Write launch plan', bucket: 'self' },
  { title: 'Email client the plan', bucket: 'outside' },
  { title: 'Confirm budget', bucket: 'yours' },
];

function makeSetup({ tasks, workerFor, classifierFor, testerPass = () => true, sendFails = false } = {}) {
  const calls = { classifier: 0, researcher: 0, worker: [], tester: [], sent: [] };
  const llm = async (messages) => {
    const sys = messages[0].content;
    const user = messages[1]?.content || '';
    if (sys.startsWith('[CLASSIFIER]')) {
      calls.classifier++;
      if (classifierFor) {
        const out = classifierFor(calls.classifier);
        if (out !== undefined) return out;
      }
      return JSON.stringify({ tasks: tasks || DEFAULT_TASKS });
    }
    if (sys.startsWith('[RESEARCHER]')) {
      calls.researcher++;
      return 'Notes: keep it short.';
    }
    if (sys.startsWith('[WORKER]')) {
      calls.worker.push(user);
      if (workerFor) return workerFor(user, calls.worker.length);
      if (user.includes('Email client the plan')) {
        return JSON.stringify({
          content: 'Draft ready',
          files: [],
          actions: [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi, here is the plan.' }],
        });
      }
      if (user.includes('Write launch plan')) {
        return JSON.stringify({
          content: 'Plan done',
          files: [{ path: 'plans/launch.md', content: '# Launch\n- step 1' }],
          actions: [],
        });
      }
      return JSON.stringify({ content: 'Done', files: [], actions: [] });
    }
    if (sys.startsWith('[TESTER]')) {
      const n = calls.tester.push(user);
      const result = testerPass(n, user);
      return JSON.stringify(typeof result === 'boolean' ? { pass: result, feedback: result ? '' : 'Not good enough' } : result);
    }
    throw new Error('Unexpected prompt');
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
  const store = new Store(null);
  const pipeline = new Pipeline({ llm, store, mailer, workspaceDir: tmp });
  return { pipeline, store, calls, tmp };
}

test('classifies work into self / outside / yours and completes internal task with verified files', async () => {
  const { pipeline, store, tmp } = makeSetup();
  const started = pipeline.startJob('Write launch plan, email client, confirm budget');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.deepEqual(job.tasks.map((t) => t.bucket), ['self', 'outside', 'yours']);
  const self = job.tasks[0];
  assert.equal(self.status, 'done');
  assert.equal(self.files[0].path, 'plans/launch.md');
  assert.ok(fs.existsSync(path.join(tmp, started.id, self.id, 'plans', 'launch.md')));
  assert.equal(job.status, 'waiting_approval');
});

test('email waits for approval and sends only after approve', async () => {
  const { pipeline, store, calls } = makeSetup();
  const started = pipeline.startJob('work');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

  const task = job.tasks.find((t) => t.bucket === 'outside');
  assert.equal(task.status, 'waiting_approval');
  const apr = job.approvals.find((a) => a.taskId === task.id);
  assert.equal(apr.kind, 'send');
  assert.equal(calls.sent.length, 0);

  await pipeline.resolveApproval(job.id, apr.id, 'approve');
  job = store.get(job.id);
  assert.equal(job.approvals.find((a) => a.id === apr.id).status, 'sent');
  assert.deepEqual(calls.sent, [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi, here is the plan.' }]);
  assert.equal(job.tasks.find((t) => t.id === task.id).status, 'done');
});

test('reject cancels the email without sending', async () => {
  const { pipeline, store, calls } = makeSetup();
  const started = pipeline.startJob('work');
  await pipeline.wait(started.id);
  let job = store.get(started.id);
  const task = job.tasks.find((t) => t.bucket === 'outside');
  const apr = job.approvals.find((a) => a.taskId === task.id);

  await pipeline.resolveApproval(job.id, apr.id, 'reject');
  job = store.get(job.id);
  assert.equal(calls.sent.length, 0);
  assert.equal(job.approvals.find((a) => a.id === apr.id).status, 'rejected');
  assert.equal(job.tasks.find((t) => t.id === task.id).status, 'cancelled');
});

test('failed send is reported and nothing is marked sent', async () => {
  const { pipeline, store, calls } = makeSetup({ tasks: [{ title: 'Email client the plan', bucket: 'outside' }], sendFails: true });
  const started = pipeline.startJob('work');
  await pipeline.wait(started.id);
  let job = store.get(started.id);
  const apr = job.approvals[0];

  await pipeline.resolveApproval(job.id, apr.id, 'approve');
  job = store.get(job.id);
  assert.equal(calls.sent.length, 0);
  assert.equal(job.approvals[0].status, 'error');
  assert.match(job.approvals[0].error, /SMTP not configured/);
  assert.equal(job.tasks[0].status, 'failed');
});

test('yours task asks approval before any work starts, then runs on approve', async () => {
  const { pipeline, store, calls } = makeSetup({ tasks: [{ title: 'Confirm budget', bucket: 'yours' }] });
  const started = pipeline.startJob('Confirm budget');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'waiting_approval');
  assert.equal(job.approvals[0].kind, 'decision');
  assert.equal(calls.researcher, 0);
  assert.equal(calls.worker.length, 0);

  const returned = await pipeline.resolveApproval(job.id, job.approvals[0].id, 'approve');
  assert.equal(returned.status, 'running');
  await pipeline.wait(job.id);
  job = store.get(job.id);
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.status, 'done');
  assert.equal(calls.researcher, 1);
  assert.equal(calls.worker.length, 1);
});

test('classifier retries a bad response and normalizes bucket case', async () => {
  const { pipeline, store, calls } = makeSetup({
    classifierFor: (call) =>
      call === 1 ? '{"tasks":[]}' : '{"tasks":[{"title":"Send report","bucket":"Outside"}]}',
    workerFor: () =>
      JSON.stringify({ content: 'Draft', files: [], actions: [{ type: 'message', to: 'bob', body: 'hi' }] }),
  });
  const started = pipeline.startJob('send report to bob');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(calls.classifier, 2);
  assert.equal(job.tasks.length, 1);
  assert.equal(job.tasks[0].bucket, 'outside');
  assert.equal(job.tasks[0].status, 'waiting_approval');
  assert.equal(job.approvals[0].kind, 'send');
  assert.equal(calls.sent.length, 0);
});

test('actions invented on an internal task are ignored and create no approval', async () => {
  const { pipeline, store, calls } = makeSetup({
    tasks: [{ title: 'Write launch plan', bucket: 'self' }],
    workerFor: () =>
      JSON.stringify({
        content: 'Plan done',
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
});

test('rejecting a yours task cancels it without running work', async () => {
  const { pipeline, store, calls } = makeSetup({ tasks: [{ title: 'Confirm budget', bucket: 'yours' }] });
  const started = pipeline.startJob('Confirm budget');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

  await pipeline.resolveApproval(job.id, job.approvals[0].id, 'reject');
  job = store.get(job.id);
  assert.equal(job.tasks[0].status, 'cancelled');
  assert.equal(job.status, 'done');
  assert.equal(calls.worker.length, 0);
});

test('tester failure retries the worker and passes feedback', async () => {
  const { pipeline, store, calls } = makeSetup({
    tasks: [{ title: 'Write launch plan', bucket: 'self' }],
    testerPass: (n) => n >= 2,
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.tasks[0].attempts, 2);
  assert.equal(calls.worker.length, 2);
  assert.match(calls.worker[1], /Not good enough/);
});

test('task fails after 3 failed verifications', async () => {
  const { pipeline, store } = makeSetup({
    tasks: [{ title: 'Write launch plan', bucket: 'self' }],
    testerPass: () => false,
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'failed');
  assert.equal(job.tasks[0].attempts, 3);
  assert.equal(job.status, 'done');
});

test('classifier minutes are normalized and agent active time is tracked', async () => {
  const { pipeline, store } = makeSetup({
    classifierFor: () =>
      JSON.stringify({
        tasks: [
          { title: 'Write launch plan', bucket: 'self', minutes: '45' },
          { title: 'Email client the plan', bucket: 'outside', minutes: 9999 },
          { title: 'Confirm budget', bucket: 'yours', minutes: 'abc' },
        ],
      }),
    workerFor: (user) =>
      JSON.stringify({
        content: 'Done',
        files: [],
        actions: user.includes('Email client')
          ? [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi' }]
          : [],
      }),
  });
  const started = pipeline.startJob('work');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.deepEqual(job.tasks.map((t) => t.estMinutes), [45, 480, 15]);
  for (const t of job.tasks) assert.equal(typeof t.agentMs, 'number');
  assert.ok(job.tasks[0].agentMs >= 0);
});

test('classifier keeps non-send tasks out of the outside bucket', async () => {
  const { pipeline, store } = makeSetup({
    classifierFor: () => JSON.stringify({ tasks: [{ title: 'Save note', bucket: 'outside', minutes: 20 }] }),
    workerFor: () =>
      JSON.stringify({ content: 'Note', files: [{ path: 'note.md', content: '# Note\nReal content' }], actions: [] }),
  });
  const started = pipeline.startJob('save a note');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].bucket, 'self');
  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.approvals.length, 0);
});

test('invalid worker JSON is retried instead of failing the task', async () => {
  const { pipeline, store, calls } = makeSetup({
    tasks: [{ title: 'Write launch plan', bucket: 'self' }],
    workerFor: (user, n) =>
      n === 1 ? 'this is not json' : JSON.stringify({ content: 'Plan done', files: [], actions: [] }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'done');
  assert.equal(job.tasks[0].attempts, 2);
  assert.equal(calls.worker.length, 2);
});

test('a broken task does not stop the other tasks from finishing', async () => {
  const { pipeline, store } = makeSetup({
    tasks: [
      { title: 'Write launch plan', bucket: 'self' },
      { title: 'Email client the plan', bucket: 'outside' },
    ],
    workerFor: (user) => {
      if (user.includes('Write launch plan')) return 'not json';
      return JSON.stringify({
        content: 'Draft ready',
        files: [],
        actions: [{ type: 'email', to: 'client@example.com', subject: 'Plan', body: 'Hi' }],
      });
    },
  });
  const started = pipeline.startJob('work');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'failed');
  assert.match(job.tasks[0].error, /Worker error/);
  assert.equal(job.tasks[1].status, 'waiting_approval');
});

test('deleteJob removes the job and its workspace files', async () => {
  const { pipeline, store, tmp } = makeSetup({ tasks: [{ title: 'Write launch plan', bucket: 'self' }] });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const dir = path.join(tmp, started.id);
  assert.ok(fs.existsSync(dir));

  assert.deepEqual(pipeline.deleteJob(started.id), { ok: true });
  assert.equal(store.get(started.id), undefined);
  assert.equal(fs.existsSync(dir), false);
  assert.throws(() => pipeline.deleteJob(started.id), /Job not found/);
});

test('unsafe file paths are rejected and nothing is written outside the task workspace', async () => {
  const { pipeline, store, tmp } = makeSetup({
    tasks: [{ title: 'Write launch plan', bucket: 'self' }],
    workerFor: () => JSON.stringify({ content: 'bad', files: [{ path: '../evil.txt', content: 'x' }], actions: [] }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'failed');
  assert.match(job.tasks[0].error, /Unsafe path/);
  assert.equal(fs.existsSync(path.join(tmp, started.id, 'evil.txt')), false);
});
