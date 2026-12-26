import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory, parseRemember } from '../lib/memory.js';
import { Scheduler, parseSchedule } from '../lib/schedules.js';
import { pickFromModels } from '../lib/ollama.js';
import { Pipeline } from '../lib/pipeline.js';
import { Store } from '../lib/store.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'todo-phase1-'));

test('parseRemember captures explicit remember commands only', () => {
  assert.equal(parseRemember('remember my name is Vipul'), 'my name is Vipul');
  assert.equal(parseRemember('Yaad rakho: I prefer short replies'), 'I prefer short replies');
  assert.equal(parseRemember('note this - client likes morning calls'), 'client likes morning calls');
  assert.equal(parseRemember('remind me at 5pm to call mom'), null);
  assert.equal(parseRemember('remember'), null);
});

test('Memory adds, dedupes, removes and persists items', () => {
  const file = path.join(tmpDir(), 'memory.json');
  const mem = new Memory(file);
  const a = mem.add('  My name is Vipul  ');
  assert.equal(a.text, 'My name is Vipul');
  assert.equal(mem.add('my name is vipul').id, a.id);
  mem.add('Prefers Hindi replies');
  assert.equal(mem.list().length, 2);

  const reloaded = new Memory(file);
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.remove(a.id), true);
  assert.equal(reloaded.remove('missing'), false);
  assert.equal(new Memory(file).list().length, 1);
  assert.throws(() => mem.add('   '), /required/);
});

test('parseSchedule handles daily, weekly, interval, once and remind-at phrasing', () => {
  const now = new Date(2026, 11, 26, 10, 0, 0).getTime(); // Saturday 10:00 local

  const daily = parseSchedule('every day at 9am make my daily plan', now);
  assert.equal(daily.kind, 'daily');
  assert.equal(daily.text, 'make my daily plan');
  assert.equal(daily.label, 'Every day at 09:00');
  assert.equal(daily.nextRunAt, new Date(2026, 11, 27, 9, 0, 0).getTime());

  const earlier = parseSchedule('daily at 09:30 review inbox', new Date(2026, 11, 26, 8, 0, 0).getTime());
  assert.equal(earlier.nextRunAt, new Date(2026, 11, 26, 9, 30, 0).getTime());

  const weekly = parseSchedule('every monday at 10:00 send weekly report', now);
  assert.equal(weekly.kind, 'weekly');
  assert.equal(weekly.weekday, 1);
  assert.equal(weekly.text, 'send weekly report');
  assert.equal(weekly.nextRunAt, new Date(2026, 11, 28, 10, 0, 0).getTime());

  const interval = parseSchedule('every 30 minutes check email', now);
  assert.equal(interval.kind, 'interval');
  assert.equal(interval.everyMinutes, 30);
  assert.equal(interval.text, 'check email');
  assert.equal(interval.nextRunAt, now + 30 * 60000);

  const once = parseSchedule('in 10 minutes remind me to stretch', now);
  assert.equal(once.kind, 'once');
  assert.equal(once.text, 'remind me to stretch');
  assert.equal(once.nextRunAt, now + 10 * 60000);

  const at = parseSchedule('remind me at 5pm call mom', now);
  assert.equal(at.kind, 'daily');
  assert.equal(at.hour, 17);
  assert.equal(at.text, 'call mom');
  assert.equal(at.nextRunAt, new Date(2026, 11, 26, 17, 0, 0).getTime());

  assert.equal(parseSchedule('plan my day', now), null);
  assert.equal(parseSchedule('every day at 9am', now), null);
  assert.equal(parseSchedule('every day at 25:00 x', now), null);
});

test('Scheduler fires due jobs, advances repeats and persists', () => {
  const file = path.join(tmpDir(), 'schedules.json');
  let now = new Date(2026, 11, 26, 10, 0, 0).getTime();
  const fired = [];
  const scheduler = new Scheduler({ file, now: () => now, onDue: (s) => (fired.push(s.text), 'job_1') });

  const once = scheduler.create('in 10 minutes remind me to stretch');
  const every = scheduler.create('every 30 minutes check email');
  const daily = scheduler.create('every day at 9am make my daily plan');
  assert.ok(once && every && daily);
  assert.equal(scheduler.list().length, 3);

  assert.equal(scheduler.tick(), 0);
  assert.equal(fired.length, 0);

  now += 10 * 60000;
  assert.equal(scheduler.tick(), 1);
  assert.deepEqual(fired, ['remind me to stretch']);
  assert.equal(scheduler.list().length, 2);

  now += 30 * 60000;
  assert.equal(scheduler.tick(), 1);
  assert.deepEqual(fired, ['remind me to stretch', 'check email']);
  const everyAfter = scheduler.list().find((s) => s.id === every.id);
  assert.equal(everyAfter.lastJobId, 'job_1');
  assert.equal(everyAfter.nextRunAt, now + 30 * 60000);

  const reloaded = new Scheduler({ file });
  assert.equal(reloaded.list().length, 2);
  assert.ok(reloaded.remove(every.id));
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.remove('sch_missing'), false);
});

function makePipeline({ context = '', worker } = {}) {
  const prompts = [];
  const llm = async (messages) => {
    prompts.push(messages);
    const sys = messages[0].content;
    if (sys.startsWith('[CLASSIFIER]')) {
      return JSON.stringify({ tasks: [{ title: 'Write launch plan', bucket: 'self', minutes: 20 }] });
    }
    if (sys.startsWith('[RESEARCHER]')) return 'Notes';
    if (sys.startsWith('[WORKER]')) {
      return worker ? worker(prompts.length) : JSON.stringify({ content: 'Plan done', files: [], actions: [] });
    }
    if (sys.startsWith('[TESTER]')) return JSON.stringify({ pass: true, feedback: '' });
    throw new Error('Unexpected prompt');
  };
  const tmp = tmpDir();
  const store = new Store(null);
  const pipeline = new Pipeline({
    llm,
    store,
    mailer: { sendEmail: async () => {}, sendMessage: async () => {} },
    workspaceDir: tmp,
    getContext: context ? () => context : null,
  });
  return { pipeline, store, prompts };
}

test('planner steps are saved on the task and follow-up context reaches classifier and worker', async () => {
  const { pipeline, store, prompts } = makePipeline({
    context: 'Memory:\n- My name is Vipul',
    worker: () =>
      JSON.stringify({
        plan: ['Draft outline', 'Write final plan', 'Save file'],
        done: ['Draft outline', 'Write final plan', 'Save file'],
        content: 'Plan done',
        files: [{ path: 'plan.md', content: '# Plan\nStep 1' }],
        actions: [],
      }),
  });
  const started = pipeline.startJob('Write launch plan');
  await pipeline.wait(started.id);
  const job = store.get(started.id);

  assert.equal(job.tasks[0].status, 'done');
  assert.deepEqual(job.tasks[0].plan, ['Draft outline', 'Write final plan', 'Save file']);
  assert.deepEqual(job.tasks[0].stepsDone, ['Draft outline', 'Write final plan', 'Save file']);

  const classifier = prompts.find((m) => m[0].content.startsWith('[CLASSIFIER]'));
  assert.match(classifier[0].content, /My name is Vipul/);
  const worker = prompts.find((m) => m[0].content.startsWith('[WORKER]'));
  assert.match(worker[1].content, /My name is Vipul/);
  assert.match(worker[0].content, /"plan"/);
});

test('recordNote stores a done job without calling the LLM', () => {
  const { pipeline, store, prompts } = makePipeline();
  const job = pipeline.recordNote('remember my name is Vipul', 'Remember: my name is Vipul', 'Yaad rakh liya: my name is Vipul');
  assert.equal(prompts.length, 0);
  assert.equal(job.status, 'done');
  assert.equal(job.tasks[0].status, 'done');
  assert.match(job.tasks[0].output, /Yaad rakh liya/);
  assert.equal(store.get(job.id).id, job.id);
});

test('pickFromModels prefers qwen3:4b, then qwen2.5:3b, then llama3.2', () => {
  assert.equal(pickFromModels([{ name: 'llama3.2:latest' }, { name: 'qwen3:4b' }]), 'qwen3:4b');
  assert.equal(pickFromModels([{ name: 'llama3.2:latest' }, { name: 'qwen2.5:3b' }]), 'qwen2.5:3b');
  assert.equal(pickFromModels([{ name: 'llama3.2:latest' }]), 'llama3.2:latest');
  assert.equal(pickFromModels([{ name: 'mistral:7b' }]), 'mistral:7b');
  assert.equal(pickFromModels([]), '');
});
