const $ = (sel) => document.querySelector(sel);
const esc = (v = '') =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ACTIVE = new Set(['pending', 'researching', 'working', 'testing']);
const STATUS = {
  pending: 'Pending',
  researching: 'Working',
  working: 'Working',
  testing: 'Working',
  done: 'Done',
  failed: 'Failed',
  waiting_approval: 'Waiting',
  cancelled: 'Cancelled',
};
const SUGGESTIONS = [
  'Write 3 tips to focus better and save as focus_tips.md',
  'List the files on my desktop',
  'Remember mera naam Vipul hai',
  'Open notepad',
];
const MAX_VISIBLE = 40;

let jobs = [];
let memories = [];
let schedules = [];
let lastJobsJson = '';
let lastJobsLen = 0;
let lastMemJson = '';
let lastSchedJson = '';
let lastJobId = '';
let toastTimer = null;
let openApproval = null;
const autoShown = new Set();
let drawerOpen = false;

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3400);
}

function fmtSec(since) {
  const s = Math.max(0, Math.round((Date.now() - since) / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  // shortcut: jobs over an hour are rare; show hours without minutes precision
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  return `${(b / 1024).toFixed(1)} KB`;
}

function clipText(v, n) {
  const t = String(v ?? '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/* ---------- thread rendering ---------- */
function thinkingHtml(since, label) {
  return `<div class="thinking"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span>${esc(label)}…</span><span class="elapsed" data-since="${Number(since) || Date.now()}">${fmtSec(Number(since) || Date.now())}</span></div>`;
}

function welcomeHtml() {
  return `
    <section class="welcome">
      <p class="welcome-kicker">Namaste 👋</p>
      <h2 class="welcome-title">Kya karna hai?</h2>
      <p class="welcome-sub">Kaam likho — files, notes, plans, reminders ya kuch bhi. Simple commands turant ho jaate hain, aur PC pe kuch bhi badalne se pehle aapki approval lagti hai.</p>
      <div class="suggestions">
        ${SUGGESTIONS.map(
          (s) => `<button class="suggest" type="button" data-send="1" data-fill="${esc(s)}"><span>${esc(s)}</span><span class="arr" aria-hidden="true">→</span></button>`
        ).join('')}
      </div>
    </section>`;
}

function planHtml(task) {
  const plan = Array.isArray(task.plan) ? task.plan : [];
  if (!plan.length) return '';
  const allDone = task.status === 'done';
  const doneList = task.stepsDone || [];
  return `<div class="plan">${plan
    .map((p, i) => {
      const done = allDone || doneList.includes(p);
      return `<span class="plan-step ${done ? 'done' : ''}"><i>${done ? '✓' : i + 1}</i>${esc(p)}</span>`;
    })
    .join('')}</div>`;
}

function toolHtml(task) {
  const log = Array.isArray(task.toolLog) ? task.toolLog : [];
  if (!log.length) return '';
  const chips = log
    .slice(-6)
    .map((e) => `<span class="tool-chip ${e.ok ? '' : 'fail'}">${esc(e.tool)}</span>`)
    .join('');
  const details = log
    .map((e) => `${e.ok ? '✓' : '✕'} ${e.tool}(${JSON.stringify(e.args || {})})\n  ${clipText(e.output, 700)}`)
    .join('\n\n');
  if (task.instant) return `<div class="tool-row">${chips}</div>`;
  return `<div class="tool-row">${chips}</div><details class="tool-details"><summary>System actions (${log.length})</summary><pre>${esc(details)}</pre></details>`;
}

function filesHtml(task) {
  const files = Array.isArray(task.files) ? task.files : [];
  if (!files.length) return '';
  return `<div class="files">${files
    .map((f) => `<span class="file-chip">${esc(f.path)}${f.bytes ? ` <small>${fmtBytes(f.bytes)}</small>` : ''}</span>`)
    .join('')}</div>`;
}

function approvalCardHtml(job, task) {
  const approvals = (job.approvals || []).filter((a) => a.taskId === task.id);
  const pending = approvals.filter((a) => a.status === 'pending');
  const failed = approvals.find((a) => a.status === 'error');
  const apr = pending[0] || failed;
  if (!apr) return '';
  let desc;
  if (failed && !pending.length) {
    desc = `${apr.kind === 'send' ? 'Send' : 'Action'} failed — ${apr.error || 'try again'}`;
  } else if (apr.kind === 'send') {
    desc = apr.type === 'email' ? 'Email bhejne ke liye approval chahiye' : 'Message bhejne ke liye approval chahiye';
  } else if (apr.kind === 'tool') {
    desc = apr.preview?.title || 'PC pe real action ke liye approval chahiye';
  } else {
    desc = 'Approval chahiye';
  }
  return `<div class="approval-card">
      <div><b>${pending.length ? 'Aapki approval chahiye' : 'Retry karna hai?'}</b><span>${esc(desc)}</span></div>
      <button class="mini-btn" type="button" data-review="${esc(apr.id)}" data-job="${esc(job.id)}">${pending.length ? 'Review' : 'Retry'}</button>
    </div>`;
}

function taskHtml(job, task) {
  const s = task.status;
  const active = ACTIVE.has(s);
  const approvals = (job.approvals || []).filter((a) => a.taskId === task.id);
  const hasPending = approvals.some((a) => a.status === 'pending');
  const parts = [];

  if (active && task.output) {
    parts.push(`<div class="msg-text streaming">${esc(task.output)}</div>`);
    parts.push(planHtml(task));
    parts.push(toolHtml(task));
    if (!hasPending) parts.push(thinkingHtml(job.createdAt, 'Likh raha hai'));
    else parts.push(approvalCardHtml(job, task));
    return parts.join('');
  }
  if (active) {
    parts.push(thinkingHtml(job.createdAt, (task.toolLog || []).length ? 'Tool chal raha hai' : 'Soch raha hai'));
    parts.push(planHtml(task));
    parts.push(toolHtml(task));
    return parts.join('');
  }
  if (s === 'waiting_approval') {
    if (task.output) parts.push(`<div class="msg-text">${esc(task.output)}</div>`);
    parts.push(planHtml(task));
    parts.push(toolHtml(task));
    parts.push(filesHtml(task));
    parts.push(approvalCardHtml(job, task) || '<p class="muted">Approval ka intezaar hai…</p>');
    return parts.join('');
  }
  if (s === 'done') {
    parts.push(`<div class="msg-text">${esc(task.output || 'Ho gaya.')}</div>`);
    parts.push(planHtml(task));
    parts.push(filesHtml(task));
    parts.push(toolHtml(task));
    return parts.join('');
  }
  if (s === 'cancelled') {
    if (task.output) parts.push(`<div class="msg-text">${esc(task.output)}</div>`);
    parts.push('<p class="muted">Cancelled.</p>');
    return parts.join('');
  }
  // failed
  if (task.output) parts.push(`<div class="msg-text">${esc(task.output)}</div>`);
  parts.push(planHtml(task));
  parts.push(filesHtml(task));
  parts.push(toolHtml(task));
  parts.push(`<div class="error-card"><span>${esc(task.error || task.feedback || 'Kuch galat ho gaya')}</span><button class="retry-btn" type="button" data-retry-job="${esc(job.id)}">Try again</button></div>`);
  return parts.join('');
}

function metaRowHtml(job, task) {
  const bits = [];
  if (task?.instant) bits.push('<span class="badge-instant">Instant</span>');
  if (job.finishedAt) {
    const dur = job.finishedAt - job.createdAt;
    if (dur >= 1000) bits.push(`<span>${fmtDur(dur)}</span>`);
  }
  bits.push(`<button class="del-btn" type="button" data-delete-job="${esc(job.id)}">Delete</button>`);
  return `<div class="meta-row">${bits.join('')}</div>`;
}

function jobHtml(job) {
  const tasks = job.tasks || [];
  let body = '';
  if (job.status === 'error' && !tasks.length) {
    body = `<div class="error-card"><span>${esc(job.error || 'Something went wrong')}</span><button class="retry-btn" type="button" data-retry-job="${esc(job.id)}">Try again</button></div>`;
  } else if (!tasks.length) {
    body = thinkingHtml(job.createdAt, 'Soch raha hai');
  } else {
    const legacy = tasks.length > 1 || tasks.some((t) => t.bucket);
    body = tasks
      .map((t) => {
        const head = legacy
          ? `<div class="legacy-task"><div class="legacy-head">${esc(clipText(t.title, 90))} · ${esc(STATUS[t.status] || t.status)}</div>`
          : '';
        return `${head}${taskHtml(job, t)}${legacy ? '</div>' : ''}`;
      })
      .join('');
    if (job.status === 'error' && job.error) {
      body += `<div class="error-card"><span>${esc(job.error)}</span><button class="retry-btn" type="button" data-retry-job="${esc(job.id)}">Try again</button></div>`;
    }
  }
  const showDelete = job.status !== 'running' && tasks.length > 0;
  const meta = showDelete ? metaRowHtml(job, tasks[0]) : '';
  return `<article class="turn" data-job="${esc(job.id)}">
      <div class="user-row"><div class="bubble-user">${esc(job.text)}</div></div>
      <div class="agent-row"><div class="avatar" aria-hidden="true">✦</div><div class="agent-body">${body}${meta}</div></div>
    </article>`;
}

function renderThread() {
  const el = $('#thread');
  const json = JSON.stringify(jobs);
  if (json === lastJobsJson) return;
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
  const first = lastJobsJson === '';
  lastJobsJson = json;
  const grew = jobs.length > lastJobsLen;
  lastJobsLen = jobs.length;
  el.innerHTML = jobs.length ? jobs.slice(0, MAX_VISIBLE).reverse().map(jobHtml).join('') : welcomeHtml();
  if (first || nearBottom || grew) el.scrollTop = el.scrollHeight;
  const newest = jobs[0]?.id || '';
  if (newest && newest !== lastJobId) {
    lastJobId = newest;
    el.scrollTop = el.scrollHeight;
  }
}

/* ---------- memory + schedules ---------- */
function renderMemory() {
  $('#memCount').textContent = String(memories.length);
  const json = JSON.stringify(memories);
  if (json === lastMemJson) return;
  lastMemJson = json;
  $('#memoryList').innerHTML = memories.length
    ? memories
        .map(
          (m) => `<div class="mem-item"><span class="mem-text">${esc(m.text)}</span><button class="chip-x" type="button" data-delete-memory="${esc(m.id)}" aria-label="Remove memory">×</button></div>`
        )
        .join('')
    : '<p class="empty-note">Kuch yaad nahi — “remember mera naam Vipul hai” likho ya upar add karo.</p>';
}

function fmtNext(ts) {
  const d = new Date(ts);
  const diff = Math.max(0, Math.round((ts - Date.now()) / 60000));
  const when = d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  if (diff < 1) return `in under 1 min · ${when}`;
  if (diff < 60) return `in ${diff} min · ${when}`;
  return when;
}

function renderSchedules() {
  $('#schedCount').textContent = String(schedules.length);
  const json = JSON.stringify(schedules);
  if (json === lastSchedJson) return;
  lastSchedJson = json;
  $('#scheduleList').innerHTML = schedules.length
    ? schedules
        .map(
          (s) => `<div class="sched-item">
            <div class="sched-main">
              <span class="sched-label">${esc(s.label)}</span>
              <span class="sched-text">${esc(s.text)}</span>
              <span class="sched-next">Next: ${esc(fmtNext(s.nextRunAt))}</span>
            </div>
            <button class="chip-x" type="button" data-delete-schedule="${esc(s.id)}" aria-label="Delete schedule">×</button>
          </div>`
        )
        .join('')
    : '<p class="empty-note">Koi schedule nahi — “every day at 9am …” ya “in 10 minutes …” likh ke banao.</p>';
}

/* ---------- drawer ---------- */
function setDrawerTab(tab) {
  const isMemory = tab === 'memory';
  $('#tabMemory').classList.toggle('active', isMemory);
  $('#tabSchedules').classList.toggle('active', !isMemory);
  $('#memoryPane').classList.toggle('hidden', !isMemory);
  $('#schedulePane').classList.toggle('hidden', isMemory);
}

function openDrawer(tab) {
  drawerOpen = true;
  setDrawerTab(tab);
  const drawer = $('#drawer');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  $('#drawerBackdrop').classList.remove('hidden');
}

function closeDrawer() {
  drawerOpen = false;
  const drawer = $('#drawer');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  $('#drawerBackdrop').classList.add('hidden');
}

/* ---------- health ---------- */
async function checkHealth() {
  const el = $('#health');
  const text = $('#healthText');
  try {
    const h = await api('/api/health');
    el.classList.toggle('ok', !!h.ok);
    text.textContent = h.ok ? h.model : 'Ollama offline';
  } catch {
    el.classList.remove('ok');
    text.textContent = 'Server offline';
  }
}

/* ---------- approvals ---------- */
function showApproval(job, apr) {
  openApproval = { jobId: job.id, aprId: apr.id };
  const isSend = apr.kind === 'send';
  const isTool = apr.kind === 'tool';
  const task = (job.tasks || []).find((t) => t.id === apr.taskId);

  $('#aprIcon').textContent = isSend ? (apr.type === 'email' ? '✉' : '◆') : isTool ? '⚙' : '?';
  $('#aprKicker').textContent = isSend ? 'Outgoing · approval needed' : isTool ? 'Real system · approval needed' : 'Approval needed';
  $('#aprTitle').textContent = isSend
    ? apr.type === 'email'
      ? 'Send this email?'
      : 'Send this message?'
    : isTool
      ? apr.preview?.title || 'Approve this action?'
      : apr.question || 'Approve this action?';

  let body = '';
  if (isSend) {
    body += apr.to
      ? `<div class="field"><span>To</span><b>${esc(apr.to)}</b></div>`
      : `<div class="field warn"><span>To</span><b>No recipient given — add one or reject</b></div>`;
    if (apr.type === 'email') body += `<div class="field"><span>Subject</span><b>${esc(apr.subject || '(no subject)')}</b></div>`;
    body += `<div class="field"><span>${apr.type === 'email' ? 'Body' : 'Message'}</span><pre>${esc(apr.body || '')}</pre></div>`;
  } else if (isTool) {
    for (const f of apr.preview?.fields || []) {
      body += `<div class="field${f.warn ? ' warn' : ''}"><span>${esc(f.label)}</span>${f.pre ? `<pre>${esc(f.value)}</pre>` : `<b>${esc(f.value)}</b>`}</div>`;
    }
    body += '<p class="modal-ask">Ye action aapke PC/phone pe execute hoga — sirf aapki approval ke baad.</p>';
  } else {
    body += `<div class="field"><span>Task</span><pre>${esc(task?.title || '')}</pre></div>`;
  }
  if (apr.status === 'error' && apr.error) {
    body += `<div class="field warn"><span>Last attempt failed</span><b>${esc(apr.error)}</b></div>`;
  }

  $('#aprBody').innerHTML = body;
  $('#aprApprove').textContent = isSend ? 'Approve & Send' : isTool ? apr.preview?.verb || 'Approve & Run' : 'Approve';
  $('#approvalModal').classList.remove('hidden');
}

function closeApproval() {
  openApproval = null;
  $('#approvalModal').classList.add('hidden');
}

async function decide(decision) {
  if (!openApproval) return;
  const { jobId, aprId } = openApproval;
  const btnA = $('#aprApprove');
  const btnR = $('#aprReject');
  btnA.disabled = btnR.disabled = true;
  try {
    await api(`/api/jobs/${jobId}/approvals/${aprId}`, { method: 'POST', body: JSON.stringify({ decision }) });
    closeApproval();
    await refresh();
  } catch (err) {
    closeApproval();
    if (err.status === 401) showLogin();
    else {
      showToast(err.message);
      await refresh();
    }
  } finally {
    btnA.disabled = btnR.disabled = false;
  }
}

function maybeShowApproval() {
  if (openApproval) return;
  for (const job of jobs) {
    for (const apr of job.approvals || []) {
      if (apr.status !== 'pending' || autoShown.has(apr.id)) continue;
      const task = (job.tasks || []).find((t) => t.id === apr.taskId);
      if (!task || task.status !== 'waiting_approval') continue;
      autoShown.add(apr.id);
      showApproval(job, apr);
      return;
    }
  }
}

/* ---------- data loop ---------- */
async function refresh() {
  let list;
  let memList;
  let schedList;
  try {
    [list, memList, schedList] = await Promise.all([
      api('/api/jobs'),
      api('/api/memory').catch(() => memories),
      api('/api/schedules').catch(() => schedules),
    ]);
  } catch (err) {
    if (err.status === 401) showLogin();
    return;
  }
  jobs = Array.isArray(list) ? list : [];
  memories = Array.isArray(memList) ? memList : [];
  schedules = Array.isArray(schedList) ? schedList : [];
  renderMemory();
  renderSchedules();
  renderThread();
  maybeShowApproval();
  if (openApproval) {
    const job = jobs.find((j) => j.id === openApproval.jobId);
    const apr = job?.approvals?.find((a) => a.id === openApproval.aprId);
    if (!apr || !['pending', 'error'].includes(apr.status)) closeApproval();
  }
}

/* ---------- composer ---------- */
function autoGrow() {
  const el = $('#workInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

function fillComposer(text, send) {
  const input = $('#workInput');
  input.value = text;
  autoGrow();
  input.focus();
  input.setSelectionRange(text.length, text.length);
  if (send) submitWork();
}

async function submitWork() {
  const input = $('#workInput');
  const text = input.value.trim();
  if (!text) {
    input.focus();
    return;
  }
  const btn = $('#runBtn');
  btn.disabled = true;
  try {
    const res = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ text }) });
    input.value = '';
    autoGrow();
    if (res.scheduled) showToast(`Scheduled: ${res.schedule.label} — ${res.schedule.text}`);
    await refresh();
    $('#thread').scrollTop = $('#thread').scrollHeight;
  } catch (err) {
    if (err.status === 401) return showLogin();
    showToast(err.message);
  } finally {
    btn.disabled = false;
    input.focus();
  }
}

async function addMemory(text) {
  const clean = text.trim();
  if (!clean) return;
  try {
    await api('/api/memory', { method: 'POST', body: JSON.stringify({ text: clean }) });
    $('#memoryInput').value = '';
    await refresh();
    showToast('Memory mein save ho gaya.');
  } catch (err) {
    if (err.status === 401) return showLogin();
    showToast(err.message);
  }
}

/* ---------- events ---------- */
$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  submitWork();
});
$('#workInput').addEventListener('input', autoGrow);
$('#workInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submitWork();
  }
});

$('#thread').addEventListener('click', async (e) => {
  const sug = e.target.closest('.suggest');
  if (sug) return fillComposer(sug.dataset.fill || '', sug.dataset.send === '1');

  const del = e.target.closest('[data-delete-job]');
  if (del) {
    const job = jobs.find((j) => j.id === del.dataset.deleteJob);
    if (!job || !confirm(`Delete this work?\n\n${clipText(job.text, 120)}`)) return;
    del.disabled = true;
    try {
      await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
      await refresh();
      showToast('Delete ho gaya.');
    } catch (err) {
      del.disabled = false;
      showToast(err.message);
    }
    return;
  }
  const retry = e.target.closest('[data-retry-job]');
  if (retry) {
    const old = jobs.find((j) => j.id === retry.dataset.retryJob);
    if (!old) return;
    retry.disabled = true;
    try {
      await api('/api/jobs', { method: 'POST', body: JSON.stringify({ text: old.text }) });
      lastJobsLen = jobs.length;
      await refresh();
      $('#thread').scrollTop = $('#thread').scrollHeight;
    } catch (err) {
      retry.disabled = false;
      showToast(err.message);
    }
    return;
  }
  const review = e.target.closest('[data-review]');
  if (review) {
    const job = jobs.find((j) => j.id === review.dataset.job);
    const apr = job?.approvals?.find((a) => a.id === review.dataset.review);
    if (job && apr) {
      autoShown.add(apr.id);
      showApproval(job, apr);
    }
  }
});

document.querySelector('.composer-hint').addEventListener('click', (e) => {
  const chip = e.target.closest('.hint-chip');
  if (chip) fillComposer(chip.dataset.fill || '', chip.dataset.send === '1');
});

$('#openMemory').addEventListener('click', () => openDrawer('memory'));
$('#openSchedules').addEventListener('click', () => openDrawer('schedules'));
$('#tabMemory').addEventListener('click', () => setDrawerTab('memory'));
$('#tabSchedules').addEventListener('click', () => setDrawerTab('schedules'));
$('#drawerClose').addEventListener('click', closeDrawer);
$('#drawerBackdrop').addEventListener('click', closeDrawer);

$('#memoryForm').addEventListener('submit', (e) => {
  e.preventDefault();
  addMemory($('#memoryInput').value);
});
$('#memoryList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-delete-memory]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await api(`/api/memory/${btn.dataset.deleteMemory}`, { method: 'DELETE' });
    await refresh();
  } catch (err) {
    btn.disabled = false;
    showToast(err.message);
  }
});
$('#scheduleList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-delete-schedule]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await api(`/api/schedules/${btn.dataset.deleteSchedule}`, { method: 'DELETE' });
    await refresh();
    showToast('Schedule hata diya.');
  } catch (err) {
    btn.disabled = false;
    showToast(err.message);
  }
});

$('#aprClose').addEventListener('click', closeApproval);
$('#aprApprove').addEventListener('click', () => decide('approve'));
$('#aprReject').addEventListener('click', () => decide('reject'));
$('#approvalModal').addEventListener('click', (e) => {
  if (e.target.id === 'approvalModal') closeApproval();
});
$('#approvalModal').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeApproval();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (openApproval) closeApproval();
  else if (drawerOpen) closeDrawer();
});

/* ---------- PIN login (remote / phone access) ---------- */
function showLogin() {
  if (openApproval) closeApproval();
  $('#loginModal').classList.remove('hidden');
  setTimeout(() => $('#pinInput').focus(), 60);
}

function hideLogin() {
  $('#loginModal').classList.add('hidden');
}

async function submitPin() {
  const input = $('#pinInput');
  const pinValue = input.value.trim();
  if (!pinValue) {
    input.focus();
    return;
  }
  const btn = $('#loginBtn');
  btn.disabled = true;
  try {
    await api('/api/auth', { method: 'POST', body: JSON.stringify({ pin: pinValue }) });
    input.value = '';
    $('#loginError').classList.add('hidden');
    hideLogin();
    startApp();
  } catch (err) {
    $('#loginError').textContent = err.message === 'Wrong PIN' ? 'Galat PIN — dobara try karo.' : err.message;
    $('#loginError').classList.remove('hidden');
    input.select();
  } finally {
    btn.disabled = false;
  }
}

let appStarted = false;
function startApp() {
  if (!appStarted) {
    appStarted = true;
    setInterval(checkHealth, 10000);
    setInterval(refresh, 900);
    setInterval(() => {
      document.querySelectorAll('.elapsed[data-since]').forEach((el) => {
        el.textContent = fmtSec(Number(el.dataset.since));
      });
    }, 500);
  }
  checkHealth();
  refresh();
}

/* ---------- boot ---------- */
$('#loginBtn').addEventListener('click', submitPin);
$('#pinInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') submitPin();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
(async () => {
  try {
    const a = await api('/api/auth');
    if (a.required && !a.authed) return showLogin();
  } catch {}
  startApp();
})();
