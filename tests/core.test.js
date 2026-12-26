import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuth, createLoginGuard, isLoopback, parseCookies } from '../lib/auth.js';
import { createSystem } from '../lib/system.js';
import { createTools } from '../lib/tools.js';
import { createPhone, findAdbPath, normalizePhone, PHONE_APPS } from '../lib/phone.js';
import { createTelegram } from '../lib/telegram.js';
import { Pipeline } from '../lib/pipeline.js';
import { Store } from '../lib/store.js';
import { createInstant } from '../lib/instant.js';

const tmp = (p = 'core-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

/* ---------- auth ---------- */

test('auth: loopback check, cookie parsing, PIN and sessions', () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.5'), false);
  assert.equal(isLoopback(''), false);

  assert.deepEqual(parseCookies('a=1; todo_session=abc%20d; bad'), { a: '1', todo_session: 'abc d' });
  assert.deepEqual(parseCookies(''), {});

  const open = createAuth('');
  assert.equal(open.required, false);
  assert.equal(open.checkPin('anything'), true);
  assert.equal(open.valid('no-token'), true);

  const auth = createAuth('1234');
  assert.equal(auth.required, true);
  assert.equal(auth.checkPin('1234'), true);
  assert.equal(auth.checkPin('12345'), false);
  assert.equal(auth.checkPin('123'), false);
  assert.equal(auth.checkPin(''), false);
  const token = auth.issue();
  assert.equal(auth.valid(token), true);
  assert.equal(auth.valid(''), false);
  auth.revoke(token);
  assert.equal(auth.valid(token), false);
});

test('auth: login guard blocks after max failures and recovers after the window', () => {
  const guard = createLoginGuard({ max: 3, windowMs: 1000 });
  guard.fail('ip', 100);
  guard.fail('ip', 200);
  guard.fail('ip', 300);
  assert.equal(guard.blocked('ip', 500), true);
  assert.equal(guard.blocked('other', 500), false);
  assert.equal(guard.blocked('ip', 1500), false);
  guard.clear('ip');
  assert.equal(guard.blocked('ip', 500), false);
});

/* ---------- system ---------- */

function makeSystem() {
  const base = tmp('sys-');
  const work = path.join(base, 'work');
  const docs = path.join(base, 'docs');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(work);
  fs.mkdirSync(docs);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(work, 'note.txt'), 'hello world');
  fs.writeFileSync(path.join(work, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
  const calls = [];
  const exec = async (file, args, opts) => {
    calls.push({ file, args, opts });
    return { stdout: 'ok-out', stderr: '' };
  };
  const spawned = [];
  const spawnFn = (file, args) => {
    spawned.push({ file, args });
    return { on() {}, unref() {} };
  };
  const sys = createSystem({
    roots: [
      { alias: 'work', dir: work },
      { alias: 'docs', dir: docs },
    ],
    exec,
    spawnFn,
    platform: 'win32',
  });
  return { sys, base, work, docs, outside, calls, spawned };
}

test('system: reads, writes, lists, moves and removes only inside allowed roots', () => {
  const { sys, work, docs, outside } = makeSystem();
  assert.deepEqual(sys.roots().map((r) => r.alias), ['work', 'docs']);

  assert.equal(sys.resolvePath('work/note.txt'), fs.realpathSync(path.join(work, 'note.txt')));
  assert.equal(sys.resolvePath(path.join(work, 'note.txt')), fs.realpathSync(path.join(work, 'note.txt')));
  assert.throws(() => sys.resolvePath('work'), /root folder/);
  assert.equal(sys.resolvePath('work', { allowRoot: true }), fs.realpathSync(work));
  assert.throws(() => sys.resolvePath('unknown/x'), /alias prefix/);
  assert.throws(() => sys.resolvePath('work/../outside/secret.txt'), /outside the allowed folders/);
  assert.throws(() => sys.resolvePath(path.join(outside, 'secret.txt')), /outside the allowed folders/);
  assert.throws(() => sys.resolvePath('work/.env'), /blocked/);

  assert.match(sys.list({ path: 'work' }), /note\.txt/);
  assert.equal(sys.read({ path: 'work/note.txt' }), 'hello world');

  assert.equal(sys.write({ path: 'docs/new/sub/a.txt', content: 'abc' }), `Wrote 3 bytes to ${fs.realpathSync(docs)}\\new\\sub\\a.txt`);
  assert.equal(sys.read({ path: 'docs/new/sub/a.txt' }), 'abc');
  assert.throws(() => sys.write({ path: 'docs/x.txt', content: 123 }), /content must be a string/);
  assert.throws(() => sys.write({ path: 'docs/x.txt', content: 'x'.repeat(500_001) }), /too large/);

  assert.match(sys.move({ from: 'docs/new/sub/a.txt', to: 'work/moved.txt' }), /Moved /);
  assert.equal(fs.existsSync(path.join(work, 'moved.txt')), true);
  assert.throws(() => sys.move({ from: 'work/note.txt', to: 'work/moved.txt' }), /already exists/);
  assert.throws(() => sys.move({ from: 'work/missing.txt', to: 'work/x.txt' }), /Source not found/);

  assert.match(sys.remove({ path: 'work/moved.txt' }), /Deleted file/);
  assert.equal(fs.existsSync(path.join(work, 'moved.txt')), false);
  assert.throws(() => sys.remove({ path: 'work/missing.txt' }), /Not found/);

  // The project root is the folder the server runs from, not whichever cwd it was launched in.
  const named = createSystem({ roots: [{ dir: docs }], projectRoot: docs });
  assert.equal(named.roots()[0].alias, 'project');
});

test('system: junctions cannot be used to escape an allowed root', () => {
  const { sys, work, outside } = makeSystem();
  const link = path.join(work, 'escape');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    return; // creating junctions not permitted on this machine
  }
  try {
    assert.throws(() => sys.resolvePath('work/escape/secret.txt'), /outside the allowed folders/);
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
  }
});

test('system: commands run through the shell with cwd limits and reported output', async () => {
  const { sys, work, calls } = makeSystem();
  const ok = await sys.run({ command: 'echo hi' });
  assert.equal(ok, 'Exit code: 0\nSTDOUT:\nok-out');
  assert.equal(calls[0].file, 'powershell.exe');
  assert.deepEqual(calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', 'echo hi']);
  assert.equal(calls[0].opts.cwd, fs.realpathSync(work));

  await assert.rejects(() => sys.run({ command: '   ' }), /command is required/);
  await assert.rejects(() => sys.run({ command: 'x', cwd: 'work/../outside' }), /outside the allowed folders/);

  const failing = createSystem({
    roots: [{ alias: 'work', dir: work }],
    exec: async () => {
      const err = new Error('exit 1');
      err.code = 1;
      err.stdout = 'bad out';
      err.stderr = 'bad err';
      throw err;
    },
    platform: 'win32',
  });
  const out = await failing.run({ command: 'whatever' });
  assert.equal(out, 'Exit code: 1\nSTDOUT:\nbad out\nSTDERR:\nbad err');
});

test('system: openApp and openUrl use the allowlist and http(s) only', async () => {
  const { sys, spawned } = makeSystem();
  assert.match(await sys.openApp({ app: 'notepad' }), /Opened notepad/);
  assert.deepEqual(spawned[0], { file: 'notepad.exe', args: [] });
  await assert.rejects(() => sys.openApp({ app: 'calc' }), /App not allowed/);
  await assert.rejects(() => sys.openApp({ app: 'cmd /c dir' }), /App not allowed/);

  assert.match(await sys.openUrl({ url: 'https://example.com/a?b=1' }), /Opened https:\/\/example\.com/);
  assert.equal(spawned[1].file, 'explorer.exe');
  await assert.rejects(() => sys.openUrl({ url: 'javascript:alert(1)' }), /http\/https/);
  await assert.rejects(() => sys.openUrl({ url: 'not a url' }), /Invalid URL/);
});

/* ---------- tools ---------- */

function makeTools() {
  const base = tmp('tools-');
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'in.txt'), 'file body');
  const sys = createSystem({ roots: [{ alias: 'work', dir: work }] });
  const adbCalls = [];
  const exec = async (file, args) => {
    adbCalls.push({ file, args });
    return { stdout: '', stderr: '' };
  };
  let slept = 0;
  const phone = createPhone({ exec, adbPath: 'adb', sleepFn: async (ms) => { slept += ms; } });
  const tools = createTools({ system: sys, phone });
  return { tools, work, adbCalls, slept: () => slept };
}

test('tools: normalize, validate and run system + phone tool calls', async () => {
  const { tools, adbCalls } = makeTools();
  assert.deepEqual(tools.names().sort(), [
    'delete_path',
    'list_files',
    'move_path',
    'open_app',
    'open_url',
    'phone_call',
    'phone_open_app',
    'phone_whatsapp',
    'read_file',
    'run_command',
    'write_file',
  ]);
  assert.equal(tools.has('read_file'), true);
  assert.equal(tools.has('nope'), false);
  assert.equal(tools.isMutating('read_file'), false);
  assert.equal(tools.isMutating('list_files'), false);
  assert.equal(tools.isMutating('write_file'), true);
  assert.equal(tools.isMutating('nope'), false);

  assert.deepEqual(tools.normalize({ tool: 'read_file', path: 'work/in.txt' }).args, { path: 'work/in.txt' });
  assert.deepEqual(tools.normalize({ tool: 'read_file', args: { path: 'work/in.txt' } }).args, { path: 'work/in.txt' });
  assert.throws(() => tools.normalize(null), /must be an object/);
  assert.throws(() => tools.normalize({ tool: 'rm_rf' }), /Unknown tool/);
  assert.throws(() => tools.normalize({ tool: 'read_file' }), /path is required/);
  assert.throws(() => tools.normalize({ tool: 'write_file', path: 'work/a.txt' }), /content must be a string/);
  assert.throws(() => tools.normalize({ tool: 'write_file', path: 'work/../outside/a.txt', content: 'x' }), /outside the allowed folders/);
  assert.throws(() => tools.normalize({ tool: 'run_command', command: 'x'.repeat(4001) }), /too long/);
  assert.throws(() => tools.normalize({ tool: 'open_app', app: 'notepad.exe' }), /App not allowed/);
  assert.throws(() => tools.normalize({ tool: 'open_url', url: 'ftp://example.com' }), /http\/https/);
  assert.equal(tools.normalize({ tool: 'open_url', url: 'https://example.com' }).args.url, 'https://example.com/');
  assert.throws(() => tools.normalize({ tool: 'phone_whatsapp', to: '123', text: 'hi' }), /8-15 digits/);
  assert.deepEqual(tools.normalize({ tool: 'phone_whatsapp', to: '+91 98765 43210', text: 'hi' }).args, {
    to: '+919876543210',
    text: 'hi',
    send: false,
  });
  assert.equal(tools.normalize({ tool: 'phone_whatsapp', to: '+919876543210', text: 'hi', send: true }).args.send, true);
  assert.throws(() => tools.normalize({ tool: 'phone_open_app', app: 'bad app' }), /Unknown phone app/);

  assert.equal(await tools.execute('read_file', { path: 'work/in.txt' }), 'file body');
  await assert.rejects(() => tools.execute('nope', {}), /Unknown tool/);

  const fresh = tools.preview(tools.normalize({ tool: 'write_file', path: 'work/new.md', content: 'hi' }));
  assert.equal(fresh.title, 'Write this file on your PC?');
  assert.equal(fresh.verb, 'Approve & Write');
  assert.equal(fresh.fields.length, 3);

  const overwrite = tools.preview(tools.normalize({ tool: 'write_file', path: 'work/in.txt', content: 'hi' }));
  assert.equal(overwrite.verb, 'Approve & Overwrite');
  assert.equal(overwrite.fields[0].warn, true);

  assert.equal(tools.preview(tools.normalize({ tool: 'delete_path', path: 'work/in.txt' })).danger, true);
  assert.equal(tools.preview(tools.normalize({ tool: 'run_command', command: 'dir' })).fields.length, 2);

  const guide = tools.guide();
  assert.match(guide, /Allowed real folders/);
  assert.match(guide, /work\//);
  assert.match(guide, /list_files/);

  const wa = tools.normalize({ tool: 'phone_whatsapp', to: '+919876543210', text: 'hello', send: true });
  await tools.execute('phone_whatsapp', wa.args);
  assert.match(adbCalls[0].args[1], /wa\.me\/919876543210\?text=hello/);
  assert.deepEqual(adbCalls[1].args, ['shell', 'input', 'keyevent', '66']);
});

test('pipeline: a mutating tool waits for approval, then runs and finishes the task', async () => {
  const base = tmp('pipe-tools-');
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const sys = createSystem({ roots: [{ alias: 'work', dir: work }] });
  const tools = createTools({ system: sys });
  let agentCalls = 0;
  const llm = async (messages) => {
    if (!messages[0].content.startsWith('[AGENT]')) throw new Error('Unexpected prompt');
    agentCalls++;
    if (agentCalls === 1) {
      return JSON.stringify({ reply: '', plan: ['Write file'], done: [], files: [], actions: [], tools: [{ tool: 'write_file', path: 'work/out.txt', content: 'saved by tool' }] });
    }
    return JSON.stringify({ reply: 'File saved on your PC.', plan: ['Write file'], done: ['Write file'], files: [], actions: [], tools: [] });
  };
  const store = new Store(null);
  const pipeline = new Pipeline({ llm, store, mailer: {}, workspaceDir: path.join(base, 'ws'), tools });
  const started = pipeline.startJob('Save note on PC');
  await pipeline.wait(started.id);
  let job = store.get(started.id);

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
});

test('instant commands run list, read, app and url without the LLM', async () => {
  const opened = [];
  const system = {
    list: ({ path: p }) => `Listing ${p}:\n  a.txt`,
    read: ({ path: p }) => `body of ${p}`,
    apps: () => ['notepad'],
    openApp: async ({ app }) => { opened.push(`app:${app}`); return `Opened ${app}.`; },
    openUrl: async ({ url }) => { opened.push(`url:${url}`); return `Opened ${url}.`; },
  };
  const instant = createInstant({ system });

  const list = await instant('list files on my desktop');
  assert.equal(list.output, 'Listing desktop:\n  a.txt');
  assert.equal(list.toolLog[0].tool, 'list_files');

  const read = await instant('read desktop/a.txt');
  assert.equal(read.output, 'body of desktop/a.txt');
  assert.equal(read.toolLog[0].tool, 'read_file');

  assert.equal((await instant('open notepad')).output, 'Opened notepad.');
  assert.equal((await instant('open example.com')).output, 'Opened https://example.com/.');
  assert.equal((await instant('open calculator')), null);
  assert.equal(await instant('write a launch plan'), null);
  assert.equal(await instant('list files in mars'), null);
  assert.deepEqual(opened, ['app:notepad', 'url:https://example.com/']);

  const failing = createInstant({ system: { ...system, list: () => { throw new Error('Folder not found'); } } });
  const bad = await failing('list files on my desktop');
  assert.equal(bad.failed, true);
  assert.match(bad.output, /Folder not found/);
});

/* ---------- phone ---------- */

test('phone: number normalization and adb path lookup', () => {
  assert.equal(normalizePhone('+91 98765-43210'), '+919876543210');
  assert.equal(normalizePhone('9876543210'), '9876543210');
  assert.throws(() => normalizePhone('123'), /8-15 digits/);
  assert.throws(() => normalizePhone('call me'), /8-15 digits/);

  const base = tmp('phone-');
  assert.equal(findAdbPath({ projectRoot: base, env: { ADB_PATH: 'C:/x/adb.exe' } }), 'C:/x/adb.exe');
  assert.equal(findAdbPath({ projectRoot: base, env: {} }), 'adb');
  const dir = path.join(base, 'tools', 'platform-tools');
  fs.mkdirSync(dir, { recursive: true });
  const local = path.join(dir, process.platform === 'win32' ? 'adb.exe' : 'adb');
  fs.writeFileSync(local, 'stub');
  assert.equal(findAdbPath({ projectRoot: base, env: {} }), local);
});

test('phone: apps, WhatsApp draft/send, dial and friendly ADB errors', async () => {
  const calls = [];
  let slept = 0;
  const phone = createPhone({
    adbPath: 'adb',
    exec: async (file, args) => {
      calls.push({ file, args });
      return { stdout: '', stderr: '' };
    },
    sleepFn: async (ms) => { slept += ms; },
  });
  assert.deepEqual(phone.apps(), Object.keys(PHONE_APPS));
  assert.equal(phone.adbPath, 'adb');

  assert.equal(await phone.openApp({ app: 'whatsapp' }), 'Opened whatsapp on phone.');
  assert.deepEqual(calls[0].args, ['shell', 'monkey', '-p', 'com.whatsapp', '-c', 'android.intent.category.LAUNCHER', '1']);
  await phone.openApp({ app: 'com.example.app' });
  assert.deepEqual(calls[1].args, ['shell', 'monkey', '-p', 'com.example.app', '-c', 'android.intent.category.LAUNCHER', '1']);
  await assert.rejects(() => phone.openApp({ app: 'nope' }), /Unknown phone app/);

  const draft = await phone.whatsapp({ to: '+91 98765 43210', text: "Hi, it's me" });
  assert.match(draft, /opened for 919876543210/);
  assert.equal(
    calls[2].args[1],
    "am start -a android.intent.action.VIEW -d 'https://wa.me/919876543210?text=Hi%2C%20it%27s%20me'"
  );
  assert.equal(calls.length, 3);

  const sent = await phone.whatsapp({ to: '+919876543210', text: 'yo', send: true });
  assert.match(sent, /Enter pressed/);
  assert.equal(slept, 2000);
  assert.deepEqual(calls[4].args, ['shell', 'input', 'keyevent', '66']);
  await assert.rejects(() => phone.whatsapp({ to: '+919876543210', text: '  ' }), /required/);

  const dial = await phone.call({ to: '+919876543210' });
  assert.match(dial, /Dialer opened/);
  assert.equal(calls[5].args[1], 'am start -a android.intent.action.DIAL -d tel:+919876543210');

  const missing = createPhone({
    adbPath: 'adb',
    exec: async () => {
      const err = new Error('spawn adb ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  await assert.rejects(() => missing.call({ to: '+919876543210' }), /ADB not found/);

  const offline = createPhone({
    adbPath: 'adb',
    exec: async () => {
      const err = new Error('Command failed');
      err.code = 1;
      err.stderr = 'error: no devices/emulators found';
      throw err;
    },
  });
  await assert.rejects(() => offline.call({ to: '+919876543210' }), /Phone not connected or not authorized/);
});

/* ---------- telegram ---------- */

function makeTelegram(overrides = {}) {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    const method = String(url).split('/').pop().split('?')[0];
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method, url: String(url), body });
    if (method === 'getUpdates') return { ok: true, json: async () => ({ ok: true, result: [] }) };
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };
  const events = [];
  const tg = createTelegram({
    token: '123:abc',
    chatIds: ['42'],
    fetchFn,
    onMessage: async (text) => {
      events.push(['msg', text]);
      return { id: 'job_1', title: text };
    },
    onCallback: async (...args) => {
      events.push(['cb', ...args]);
    },
    ...overrides,
  });
  return { tg, calls, events };
}

test('telegram: disabled without token, sends approval keyboard and finished note', async () => {
  const off = createTelegram({ token: '', chatIds: [] });
  assert.equal(off.enabled, false);
  assert.equal(off.polling, false);
  assert.equal(off.start(), false);

  const { tg, calls } = makeTelegram();
  assert.equal(tg.enabled, true);
  assert.equal(tg.polling, true);

  const job = { id: 'job_1', title: 'Email client', tasks: [{ id: 't1', title: 'Email client', status: 'waiting_approval' }] };
  const apr = { id: 'apr_1', taskId: 't1', kind: 'send', type: 'email', to: 'a@b.com', subject: 'Hi', body: 'Body text' };
  await tg.notifyApproval(job, apr);
  assert.equal(calls[0].method, 'sendMessage');
  assert.equal(calls[0].body.chat_id, '42');
  assert.match(calls[0].body.text, /Send this email\?/);
  assert.match(calls[0].body.text, /To: a@b\.com/);
  assert.equal(calls[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'a:job_1:apr_1:y');
  assert.equal(calls[0].body.reply_markup.inline_keyboard[0][1].callback_data, 'a:job_1:apr_1:n');

  await tg.notifyFinished({
    id: 'job_1',
    title: 'Email client',
    status: 'done',
    tasks: [{ status: 'done', estMinutes: 20, agentMs: 60000 }],
  });
  assert.match(calls[1].body.text, /Work is done/);
  assert.match(calls[1].body.text, /Done: 1/);
});

test('telegram: updates are authorized, messages start jobs and buttons resolve approvals', async () => {
  const { tg, calls, events } = makeTelegram();

  await tg.handleUpdate({ message: { chat: { id: 99 }, text: 'hi' } });
  assert.equal(calls[0].body.chat_id, '99');
  assert.match(calls[0].body.text, /Your chat ID: 99/);
  assert.equal(events.length, 0);

  await tg.handleUpdate({ message: { chat: { id: 42 }, text: '/start' } });
  assert.match(calls[1].body.text, /To-Do Agent/);
  assert.equal(events.length, 0);

  await tg.handleUpdate({ message: { chat: { id: 42 }, text: '  do the thing  ' } });
  assert.deepEqual(events, [['msg', 'do the thing']]);
  assert.match(calls[2].body.text, /Started: do the thing/);
  assert.match(calls[2].body.text, /job_1/);

  const cb = (chatId, data, id = 'cb1') => ({
    callback_query: { id, data, message: { chat: { id: chatId }, message_id: 5, text: 'Approval needed' } },
  });

  await tg.handleUpdate(cb(99, 'a:job_1:apr_1:y'));
  assert.equal(calls[3].method, 'answerCallbackQuery');
  assert.equal(calls[3].body.text, 'Not authorized');
  assert.equal(events.length, 1);

  await tg.handleUpdate(cb(42, 'a:job_1:apr_1:y', 'cb2'));
  assert.deepEqual(events[1], ['cb', 'job_1', 'apr_1', 'approve']);
  assert.equal(calls[4].body.text, 'Approved ✓');
  assert.equal(calls[5].method, 'editMessageText');
  assert.deepEqual(calls[5].body.reply_markup, { inline_keyboard: [] });

  await tg.handleUpdate(cb(42, 'a:job_1:apr_1:n', 'cb3'));
  assert.deepEqual(events[2], ['cb', 'job_1', 'apr_1', 'reject']);
  assert.equal(calls[6].body.text, 'Rejected ✓');

  await tg.handleUpdate(cb(42, 'garbage', 'cb4'));
  assert.equal(calls[8].body.text, 'Unknown action');
});

test('telegram: failed approval callback reports the error back to the chat', async () => {
  const { tg, calls } = makeTelegram({
    onCallback: async () => {
      throw new Error('SMTP not configured (.env)');
    },
  });
  await tg.handleUpdate({
    callback_query: { id: 'cb1', data: 'a:job_1:apr_1:y', message: { chat: { id: 42 }, message_id: 5, text: 'x' } },
  });
  assert.match(calls[0].body.text, /Failed: SMTP not configured/);
  assert.match(calls[1].body.text, /failed|Failed|❌/i);
});
