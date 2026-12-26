import test from 'node:test';
import assert from 'node:assert/strict';
import { createSysinfo } from '../lib/sysinfo.js';
import { createInstant } from '../lib/instant.js';
import { createTools } from '../lib/tools.js';
import { Pipeline } from '../lib/pipeline.js';
import { Store } from '../lib/store.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const reportJson = JSON.stringify({
  cpu: 37.6,
  disks: { name: 'C:', size: 256 * 1024 ** 3, free: 128 * 1024 ** 3 },
  battery: 82,
  procs: [{ name: 'chrome', id: 1234, mb: 890 }, { name: 'node', id: 5678, mb: 320 }],
  startup: ['OneDrive', 'Teams'],
});

test('sysinfo report formats CPU, RAM, disks, battery, processes and startup apps', async () => {
  const calls = [];
  const sysinfo = createSysinfo({
    platform: 'win32',
    exec: async (file, args, opts) => {
      calls.push({ file, args, opts });
      return { stdout: `\uFEFF${reportJson}\r\n`, stderr: '' };
    },
  });
  const out = await sysinfo.report();
  assert.match(out, /^System report — /);
  assert.match(out, /OS: .*up /);
  assert.match(out, /CPU: .* cores/);
  assert.match(out, /RAM: .* used of .*\(\d+%\), .* free/);
  assert.match(out, /CPU load: 38%/);
  assert.match(out, /Disk C:: 128\.0 GB free of 256\.0 GB \(50% used\)/);
  assert.match(out, /Battery: 82%/);
  assert.match(out, /chrome \(pid 1234\) 890 MB/);
  assert.match(out, /Startup apps \(2\): OneDrive, Teams/);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.equal(calls[0].args[0], '-NoProfile');
});

test('sysinfo report still returns basic info when PowerShell fails', async () => {
  const sysinfo = createSysinfo({
    platform: 'win32',
    exec: async () => {
      throw new Error('powershell blocked');
    },
  });
  const out = await sysinfo.report();
  assert.match(out, /System report/);
  assert.match(out, /RAM:/);
  assert.match(out, /Windows details unavailable: powershell blocked/);
});

test('killProcess refuses bad or own pid, stops real pid and reports missing process', async () => {
  const scripts = [];
  const sysinfo = createSysinfo({
    platform: 'win32',
    exec: async (file, args) => {
      scripts.push(args[3]);
      if (scripts.length === 1) return { stdout: JSON.stringify({ ok: true, name: 'notepad' }) };
      return { stdout: JSON.stringify({ ok: false, error: 'No process with pid 4242' }) };
    },
  });
  assert.throws(() => sysinfo.normalizePid({ pid: 4 }), />= 8/);
  assert.throws(() => sysinfo.normalizePid({ pid: process.pid }), /own process/);
  assert.throws(() => sysinfo.normalizePid({ pid: 'abc' }), />= 8/);

  assert.equal(await sysinfo.killProcess({ pid: 4321 }), 'Stopped notepad (pid 4321).');
  assert.match(scripts[0], /Get-Process -Id 4321/);
  assert.match(scripts[0], /Stop-Process -Id 4321 -Force/);

  await assert.rejects(() => sysinfo.killProcess({ pid: 4242 }), /No process with pid 4242/);
});

test('cleanTemp reports deleted count or nothing to clean', async () => {
  const replies = [{ deleted: 12, mb: 34.5 }, { deleted: 0, mb: 0 }];
  const sysinfo = createSysinfo({
    platform: 'win32',
    exec: async () => ({ stdout: JSON.stringify(replies.shift()) }),
  });
  assert.match(await sysinfo.cleanTemp(), /12 files.*34\.5 MB/);
  assert.match(await sysinfo.cleanTemp(), /koi file nahi mili/);
});

test('instant "check my system" runs the report without the LLM', async () => {
  let reports = 0;
  const sysinfo = { report: async () => (reports++, 'System report — TEST') };
  const instant = createInstant({ sysinfo });
  for (const text of ['check my system', 'system status', 'analyze my PC', 'system check karo', 'how is my pc?', 'mera pc slow kyu hai?']) {
    const res = await instant(text);
    assert.equal(res.output, 'System report — TEST', text);
    assert.equal(res.toolLog[0].tool, 'system_report');
  }
  assert.equal(reports, 6);
  assert.equal(await instant('write a system design doc'), null);
});

test('instant temp-clean and kill-process intents become approval actions, not LLM work', async () => {
  const sysinfo = { report: async () => 'x' };
  const instant = createInstant({ sysinfo });
  for (const text of ['clean temp files', 'temp clean karo', 'clean my temp', 'clear temporary files']) {
    assert.deepEqual(await instant(text), { action: { tool: 'clean_temp', args: {} } }, text);
  }
  assert.deepEqual(await instant('kill process 1234'), { action: { tool: 'kill_process', args: { pid: 1234 } } });
  assert.deepEqual(await instant('band karo process 4321'), { action: { tool: 'kill_process', args: { pid: 4321 } } });
  assert.deepEqual(await instant('process 99 band karo'), { action: { tool: 'kill_process', args: { pid: 99 } } });
  assert.equal(await instant('delete downloads/old.zip'), null);
  assert.equal(await createInstant({})('clean temp files'), null);
});

test('instant temp-clean waits for approval, then runs without calling the LLM', async () => {
  let cleaned = 0;
  let solved = 0;
  const sysinfo = {
    report: async () => 'System report — TEST',
    normalizePid: (c) => Number(c.pid),
    killProcess: async ({ pid }) => `Stopped dummy (pid ${pid}).`,
    cleanTemp: async () => {
      cleaned++;
      return 'Temp clean ho gaya: 4 files hataye (~9 MB).';
    },
  };
  const instant = createInstant({ sysinfo });
  const tools = createTools({ sysinfo });
  const store = new Store(null);
  const llm = async () => {
    solved++;
    return JSON.stringify({ reply: 'unused', plan: [], done: [], files: [], actions: [], tools: [] });
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sys-clean-'));
  const pipeline = new Pipeline({ llm, store, mailer: {}, workspaceDir: dir, tools, instant });

  const job = await pipeline.submit('clean temp files');
  assert.equal(job.status, 'waiting_approval');
  assert.equal(job.approvals.length, 1);
  assert.equal(job.approvals[0].tool, 'clean_temp');
  assert.equal(job.approvals[0].preview.verb, 'Approve & Clean');
  assert.equal(cleaned, 0);

  const rejected = await pipeline.submit('kill process 4321');
  assert.equal(rejected.status, 'waiting_approval');
  await pipeline.resolveApproval(rejected.id, rejected.approvals[0].id, 'reject');
  await pipeline.wait(rejected.id);
  const rj = store.get(rejected.id);
  assert.equal(rj.status, 'done');
  assert.equal(rj.tasks[0].status, 'cancelled');
  assert.match(rj.tasks[0].output, /cancel kar diya/);
  assert.equal(rj.tasks[0].toolLog[0].ok, false);

  await pipeline.resolveApproval(job.id, job.approvals[0].id, 'approve');
  await pipeline.wait(job.id);
  const done = store.get(job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.tasks[0].status, 'done');
  assert.equal(cleaned, 1);
  assert.match(done.tasks[0].output, /4 files hataye/);
  assert.equal(done.approvals[0].status, 'executed');
  assert.equal(solved, 0);
});

test('system tools: report runs free, kill_process and clean_temp need approval', async () => {
  const sysinfo = createSysinfo({
    platform: 'win32',
    exec: async (file, args) => {
      if (args[3].includes('Stop-Process')) return { stdout: JSON.stringify({ ok: true, name: 'notepad' }) };
      if (args[3].includes('LastWriteTime')) return { stdout: JSON.stringify({ deleted: 3, mb: 1.2 }) };
      return { stdout: reportJson };
    },
  });
  const tools = createTools({ sysinfo });
  assert.equal(tools.isMutating('system_report'), false);
  assert.equal(tools.isMutating('kill_process'), true);
  assert.equal(tools.isMutating('clean_temp'), true);
  assert.match(tools.guide(), /system_report/);

  assert.match(await tools.execute('system_report', {}), /System report/);
  assert.match(await tools.execute('kill_process', { pid: 4321 }), /Stopped notepad/);
  assert.match(await tools.execute('clean_temp', {}), /3 files/);
  assert.throws(() => tools.normalize({ tool: 'kill_process', pid: 1 }), />= 8/);

  const kill = tools.normalize({ tool: 'kill_process', pid: 4321 });
  const preview = tools.preview(kill);
  assert.equal(preview.title, 'Stop this process on your PC?');
  assert.equal(preview.danger, true);
  assert.equal(tools.preview(tools.normalize({ tool: 'clean_temp' })).verb, 'Approve & Clean');
});

test('agent can request system_report once, then answer; kill_process waits for approval', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sys-pipe-'));
  let executed = 0;
  const sysinfo = {
    report: async () => 'System report — TEST (RAM 60% used)',
    normalizePid: (c) => Number(c.pid),
    killProcess: async ({ pid }) => {
      executed++;
      return `Stopped dummy (pid ${pid}).`;
    },
    cleanTemp: async () => 'Temp clean ho gaya: 1 files hataye (~1 MB).',
  };
  const tools = createTools({ sysinfo });
  const agentJson = (d) => JSON.stringify({ reply: '', plan: [], done: [], files: [], actions: [], tools: [], ...d });
  const prompts = [];
  const llm = async (messages) => {
    prompts.push(messages[1].content);
    const n = prompts.length;
    if (n === 1) return agentJson({ tools: [{ tool: 'system_report' }] });
    if (n === 2) return agentJson({ reply: 'RAM 60% used hai, sab theek hai.' });
    if (n === 3) return agentJson({ reply: '', tools: [{ tool: 'kill_process', pid: 4321 }] });
    return agentJson({ reply: 'Process band kar diya.' });
  };
  const store = new Store(null);
  const pipeline = new Pipeline({ llm, store, mailer: {}, workspaceDir: dir, tools });
  const started = pipeline.startJob('analyze my PC and tell me if RAM is full');
  await pipeline.wait(started.id);
  let job = store.get(started.id);
  assert.equal(job.status, 'done');
  assert.equal(job.approvals.length, 0);
  assert.equal(job.tasks[0].toolLog[0].tool, 'system_report');
  assert.match(prompts[1], /System report — TEST \(RAM 60% used\)/);
  assert.equal(job.tasks[0].output, 'RAM 60% used hai, sab theek hai.');

  const killJob = pipeline.startJob('kill process 4321');
  await pipeline.wait(killJob.id);
  job = store.get(killJob.id);
  assert.equal(job.status, 'waiting_approval');
  assert.equal(executed, 0);
  assert.equal(job.approvals[0].tool, 'kill_process');
  await pipeline.resolveApproval(job.id, job.approvals[0].id, 'approve');
  await pipeline.wait(job.id);
  job = store.get(job.id);
  assert.equal(executed, 1);
  assert.equal(job.status, 'done');
  assert.match(job.tasks[0].toolLog[0].output, /Stopped dummy \(pid 4321\)/);
});
