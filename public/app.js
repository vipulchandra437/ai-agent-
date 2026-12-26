const $ = (sel) => document.querySelector(sel);
const esc = (v = '') =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BUCKETS = {
  self: { label: 'Self', sub: "I'll do it" },
  outside: { label: 'Outside', sub: 'Waits for your approval to send' },
  yours: { label: 'Yours', sub: 'Needs your approval before starting' },
};

const STATUS = {
  pending: 'Pending',
  researching: 'Researching',
  working: 'Working',
  testing: 'Testing',
  done: 'Done',
  failed: 'Failed',
  waiting_approval: 'Waiting for you',
  cancelled: 'Cancelled',
};

const JOB_STATUS = {
  running: 'Working…',
  waiting_approval: 'Waiting for your approval',
  done: 'Completed',
  error: 'Error',
};

let jobs = [];
let memories = [];
let schedules = [];
let memoryJson = '';
let scheduleJson = '';
let toastTimer = null;
let currentId = localStorage.getItem('todo.current') || null;
let lastJobJson = '';
const autoShown = new Set();
let openApproval = null;
const doneSeen = new Set(JSON.parse(localStorage.getItem('todo.doneSeen') || '[]'));
// Jobs that finished before this browser first opened the app should not pop the "done" modal.
let quietDone = !localStorage.getItem('todo.doneSeen');

function saveDoneSeen() {
  localStorage.setItem('todo.doneSeen', JSON.stringify([...doneSeen]));
}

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

function timeAgo(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function fmtMinutes(m) {
  const mins = Math.max(1, Math.round(m));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const r = mins % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}m ${r}s` : `${m}m`;
}

function timeSaved(tasks) {
  const done = tasks.filter((t) => t.status === 'done' && t.estMinutes > 0);
  const manual = done.reduce((n, t) => n + t.estMinutes, 0);
  const agentMs = done.reduce((n, t) => n + (t.agentMs || 0), 0);
  return { count: done.length, manual, agentMs, saved: Math.round(manual - agentMs / 60000) };
}

function clipText(v, n) {
  const t = String(v ?? '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
}

function fmtNext(ts) {
  const d = new Date(ts);
  const diff = Math.max(0, Math.round((ts - Date.now()) / 60000));
  const when = d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  if (diff < 1) return `in under 1 min · ${when}`;
  if (diff < 60) return `in ${diff} min · ${when}`;
  return when;
}

/* ---------- Memory ---------- */
function renderMemory() {
  const el = $('#memoryList');
  if (!el) return;
  const json = JSON.stringify(memories);
  if (json === memoryJson) return;
  memoryJson = json;
  el.innerHTML = memories.length
    ? memories
        .map(
          (m) => `<span class="mem-chip"><span>${esc(m.text)}</span><button class="chip-x" data-delete-memory="${esc(m.id)}" aria-label="Remove memory">×</button></span>`
        )
        .join('')
    : '<span class="empty-note">Kuch yaad nahi — “remember mera naam Vipul hai” likho ya add karo.</span>';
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
    alert(err.message);
  }
}

/* ---------- Schedules ---------- */
function renderSchedules() {
  const el = $('#scheduleList');
  const sec = $('#scheduleSection');
  if (!el || !sec) return;
  sec.classList.toggle('hidden', !schedules.length);
  const json = JSON.stringify(schedules);
  if (json === scheduleJson) return;
  scheduleJson = json;
  el.innerHTML = schedules
    .map(
      (s) => `
      <div class="schedule-item">
        <div>
          <b>${esc(s.label)}</b>
          <span class="schedule-text">${esc(s.text)}</span>
          <small>Next: ${esc(fmtNext(s.nextRunAt))}</small>
        </div>
        <button class="chip-x" data-delete-schedule="${esc(s.id)}" aria-label="Delete schedule">×</button>
      </div>`
    )
    .join('');
}

/* ---------- Health ---------- */
async function checkHealth() {
  const el = $('#health');
  const text = $('#healthText');
  try {
    const h = await api('/api/health');
    el.classList.toggle('ok', !!h.ok);
    text.textContent = h.ok ? `Ollama · ${h.model}` : 'Ollama offline';
  } catch {
    el.classList.remove('ok');
    text.textContent = 'Server offline';
  }
}

/* ---------- History ---------- */
function renderHistory() {
  const el = $('#history');
  const sec = $('#recentSection');
  if (sec) sec.classList.toggle('hidden', !jobs.length);
  if (!jobs.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = jobs
    .map(
      (j) => `
      <button class="hist-item ${j.id === currentId ? 'active' : ''}" data-id="${esc(j.id)}">
        <span class="hist-dot d-${esc(j.status)}"></span>
        <span class="hist-main">
          <span class="hist-title">${esc(j.title)}</span>
          <span class="hist-meta">${timeAgo(j.createdAt)}</span>
        </span>
      </button>`
    )
    .join('');
}

/* ---------- Job view ---------- */
function taskSteps(t) {
  const s = t.status;
  const testDone = s === 'done' || (s === 'waiting_approval' && t.output);
  return [
    { label: 'Research', state: s === 'researching' ? 'active' : t.research ? 'done' : 'idle' },
    {
      label: 'Work',
      state: s === 'working' ? 'active' : t.output ? 'done' : 'idle',
      extra: t.attempts > 1 ? `try ${t.attempts}` : '',
    },
    {
      label: 'Test',
      state: s === 'testing' ? 'active' : testDone ? 'done' : s === 'failed' ? 'fail' : 'idle',
    },
  ];
}

function taskHtml(job, t) {
  const pend = (job.approvals || []).filter((a) => a.taskId === t.id && a.status === 'pending');
  const errApr = (job.approvals || []).find((a) => a.taskId === t.id && a.status === 'error' && t.status !== 'done');
  const actApr = pend[0] || errApr;
  const steps = taskSteps(t);
  const saveChip = t.estMinutes
    ? `<span class="save-chip">${t.status === 'done' ? `saves ≈ ${fmtMinutes(t.estMinutes)}` : `≈ ${fmtMinutes(t.estMinutes)} manual`}</span>`
    : '';
  const planHtml =
    Array.isArray(t.plan) && t.plan.length
      ? `<div class="plan-list">${t.plan
          .map((p, i) => {
            const done = t.status === 'done' || (t.stepsDone || []).includes(p);
            return `<span class="plan-step ${done ? 'done' : ''}"><i>${done ? '✓' : i + 1}</i>${esc(p)}</span>`;
          })
          .join('')}</div>`
      : '';
  return `
    <article class="task">
      <div class="task-top">
        <div class="task-title-wrap">
          <h3>${esc(t.title)}</h3>
          <div class="task-steps">
            ${steps
              .map(
                (st) =>
                  `<span class="step ${st.state}"><i class="step-dot">${st.state === 'done' ? '✓' : st.state === 'fail' ? '✕' : ''}</i>${st.label}${st.extra ? `<small>${esc(st.extra)}</small>` : ''}</span>`
              )
              .join('<span class="step-line"></span>')}
            ${saveChip}
          </div>
          ${planHtml}
        </div>
        <span class="pill s-${esc(t.status)}">${esc(STATUS[t.status] || t.status)}</span>
      </div>
      ${
        actApr
          ? `<div class="approval-inline">
              <span>${
                !pend.length
                  ? actApr.kind === 'send'
                    ? 'Send failed — check settings and retry.'
                    : 'Action failed — review and retry.'
                  : actApr.kind === 'tool'
                    ? 'Approval required — real system action.'
                    : t.bucket === 'yours'
                      ? 'Approval required — kaam shuru karne se pehle.'
                      : 'Approval required — aapki approval ke baad hi send hoga.'
              }</span>
              <button class="mini-btn" data-review="${esc(actApr.id)}" data-job="${esc(job.id)}">${pend.length ? 'Review & decide' : 'Retry'}</button>
            </div>`
          : ''
      }
      ${t.output ? `<details class="task-details"><summary>Result</summary><pre>${esc(t.output)}</pre></details>` : ''}
      ${
        t.toolLog && t.toolLog.length
          ? `<details class="task-details"><summary>System actions (${t.toolLog.length})</summary><pre>${esc(
              t.toolLog
                .map((e) => `${e.ok ? '✓' : '✕'} ${e.tool}(${JSON.stringify(e.args)})${e.ok ? `\n  ${String(e.output).slice(0, 400)}` : `\n  ${e.output}`}`)
                .join('\n\n')
            )}</pre></details>`
          : ''
      }
      ${t.files && t.files.length ? `<div class="file-row">${t.files.map((f) => `<span class="file-chip">${esc(f.path)}</span>`).join('')}</div>` : ''}
      ${t.feedback && t.status !== 'done' && !pend.length ? `<p class="task-feedback">Tester: ${esc(t.feedback)}</p>` : ''}
      ${t.error ? `<p class="task-error">${esc(t.error)}</p>` : ''}
    </article>`;
}

function savedBar(s) {
  if (s.count === 0 || s.saved < 1) return '';
  return `
    <div class="saved-bar">
      <div class="saved-main">
        <span class="saved-kicker">Time saved · ${s.count} task${s.count > 1 ? 's' : ''} done</span>
        <b class="saved-value">≈ ${fmtMinutes(s.saved)}</b>
      </div>
      <p class="saved-note">Manual estimate ${fmtMinutes(s.manual)} · Agent did it in ${fmtDur(s.agentMs)}</p>
    </div>`;
}

function replyHtml(job) {
  const tasks = job.tasks || [];
  if (!tasks.length) return '<p class="reply-muted">Classifying your work…</p>';
  return tasks
    .map((t) => {
      let line;
      if (t.status === 'done' && t.output) line = esc(t.output);
      else if (t.status === 'waiting_approval') line = 'Waiting for your approval — review the card below.';
      else if (t.status === 'failed') line = `Failed: ${esc(t.error || t.feedback || 'see below')}`;
      else if (t.status === 'cancelled') line = 'Cancelled.';
      else line = 'Working on it…';
      return `<div class="reply-item"><b>${esc(t.title)} · ${esc(STATUS[t.status] || t.status)}</b><p>${line}</p></div>`;
    })
    .join('');
}

function jobHtml(job) {
  const tasks = job.tasks || [];
  const groups = ['self', 'outside', 'yours']
    .map((bucket) => ({ bucket, list: tasks.filter((t) => t.bucket === bucket) }))
    .filter((g) => g.list.length);

  return `
    <div class="chat-thread">
      <div class="bubble user"><small>You</small><p>${esc(job.text)}</p></div>
      <div class="bubble agent"><small>Agent · ${esc(JOB_STATUS[job.status] || job.status)}</small>${replyHtml(job)}</div>
    </div>
    <div class="job-head">
      <div>
        <p class="kicker">Current work</p>
        <h2 class="job-title">${esc(job.title)}</h2>
      </div>
      <div class="job-head-right">
        <span class="pill s-${esc(job.status)}">${esc(JOB_STATUS[job.status] || job.status)}</span>
        ${job.status !== 'running' ? `<button class="delete-btn" data-delete-job="${esc(job.id)}">Delete</button>` : ''}
      </div>
    </div>
    ${savedBar(timeSaved(tasks))}
    ${job.status === 'running' ? '<div class="progress-line"><span></span></div>' : ''}
    ${job.status === 'error' ? `<div class="error-banner"><span>${esc(job.error || 'Something went wrong')}</span><button class="mini-btn" data-retry-job="${esc(job.id)}">Try again</button></div>` : ''}
    ${job.status === 'running' && !tasks.length ? '<div class="thinking"><i></i><span>Classifying your work into Self · Outside · Yours…</span></div>' : ''}
    ${groups
      .map(
        (g) => `
        <div class="bucket-group bucket-${g.bucket}">
          <div class="group-label">
            <span class="g-name"><i class="g-dot"></i>${BUCKETS[g.bucket].label}</span>
            <em>${BUCKETS[g.bucket].sub}</em>
          </div>
          ${g.list.map((t) => taskHtml(job, t)).join('')}
        </div>`
      )
      .join('')}`;
}

function emptyState() {
  return `
    <div class="empty">
      <div class="empty-grid">
        <div class="agent"><span class="num">01</span><b>Researcher</b><small>Plans the approach</small></div>
        <div class="agent"><span class="num">02</span><b>Worker</b><small>Does the work</small></div>
        <div class="agent"><span class="num">03</span><b>Tester</b><small>Verifies the result</small></div>
      </div>
      <h3>One request. Three agents. Verified work.</h3>
      <p>Your work list is sorted into <b>Self</b> (done automatically), <b>Outside</b> (sent only after your approval) and <b>Yours</b> (starts after your approval).</p>
    </div>`;
}

function renderJob() {
  const job = jobs.find((j) => j.id === currentId) || null;
  const area = $('#jobArea');

  if (!job) {
    if (lastJobJson !== 'EMPTY') {
      lastJobJson = 'EMPTY';
      area.innerHTML = emptyState();
    }
    return;
  }

  const json = JSON.stringify(job);
  if (json !== lastJobJson) {
    lastJobJson = json;
    area.innerHTML = jobHtml(job);
  }

  if (openApproval && openApproval.jobId !== job.id) closeApproval();

  const pending = (job.approvals || []).find((a) => a.status === 'pending');
  if (pending && !autoShown.has(pending.id)) {
    autoShown.add(pending.id);
    showApproval(job, pending);
  }
  if (openApproval && openApproval.jobId === job.id) {
    const apr = job.approvals.find((a) => a.id === openApproval.aprId);
    if (!apr || !['pending', 'error'].includes(apr.status)) closeApproval();
  }
}

function selectJob(id) {
  currentId = id;
  localStorage.setItem('todo.current', id);
  lastJobJson = '';
  renderHistory();
  renderJob();
}

/* ---------- Approval popup ---------- */
function showApproval(job, apr) {
  openApproval = { jobId: job.id, aprId: apr.id };
  const isSend = apr.kind === 'send';
  const isTool = apr.kind === 'tool';
  const task = (job.tasks || []).find((t) => t.id === apr.taskId);

  $('#aprIcon').textContent = isSend ? (apr.type === 'email' ? '✉' : '◆') : isTool ? '⚙' : '?';
  $('#aprKicker').textContent = isSend ? 'Outgoing · approval needed' : isTool ? 'Real system · approval needed' : 'Needs your approval';
  $('#aprTitle').textContent = isSend
    ? apr.type === 'email'
      ? 'Send this email?'
      : 'Send this message?'
    : isTool
      ? apr.preview?.title || 'Approve this action?'
      : apr.question || 'Approve this task?';

  let body = '';
  if (isSend) {
    body += apr.to
      ? `<div class="field"><span>To</span><b>${esc(apr.to)}</b></div>`
      : `<div class="field warn"><span>To</span><b>No recipient given — add one or reject</b></div>`;
    if (apr.type === 'email') {
      body += `<div class="field"><span>Subject</span><b>${esc(apr.subject || '(no subject)')}</b></div>`;
    }
    body += `<div class="field"><span>${apr.type === 'email' ? 'Body' : 'Message'}</span><pre>${esc(apr.body || '')}</pre></div>`;
  } else if (isTool) {
    for (const f of apr.preview?.fields || []) {
      body += `<div class="field${f.warn ? ' warn' : ''}"><span>${esc(f.label)}</span>${f.pre ? `<pre>${esc(f.value)}</pre>` : `<b>${esc(f.value)}</b>`}</div>`;
    }
    body += `<p class="modal-ask">Ye action aapke PC/phone pe execute hoga — sirf aapki approval ke baad.</p>`;
  } else {
    body += `<div class="field"><span>Task</span><pre>${esc(task?.title || '')}</pre></div>
      <p class="modal-ask">Approve karo to agent kaam shuru karega. Reject karo to task cancel ho jayega.</p>`;
  }
  if (apr.status === 'error' && apr.error) {
    body += `<div class="field warn"><span>Last attempt failed</span><b>${esc(apr.error)}</b></div>`;
  }

  $('#aprBody').innerHTML = body;
  $('#aprApprove').textContent = isSend ? 'Approve & Send' : isTool ? apr.preview?.verb || 'Approve & Run' : 'Approve & Start';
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
    await api(`/api/jobs/${jobId}/approvals/${aprId}`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    closeApproval();
    await refresh();
  } catch (err) {
    if (err.status === 401) {
      closeApproval();
      showLogin();
    } else {
      alert(err.message);
    }
  } finally {
    btnA.disabled = btnR.disabled = false;
  }
}

/* ---------- Work done popup ---------- */
function showDone(job) {
  const t = job.tasks || [];
  const done = t.filter((x) => x.status === 'done').length;
  const failed = t.filter((x) => x.status === 'failed').length;
  const cancelled = t.filter((x) => x.status === 'cancelled').length;
  const saved = timeSaved(t);

  $('#doneSub').textContent = `“${job.title}” — aapka kaam complete ho gaya.`;
  $('#doneStats').innerHTML = [
    ['Time saved', saved.saved >= 1 ? `≈ ${fmtMinutes(saved.saved)}` : '', 'saved'],
    ['Done', done, 'green'],
    ['Failed', failed, 'red'],
    ['Cancelled', cancelled, 'muted'],
  ]
    .filter(([, n]) => n !== 0 && n !== '')
    .map(([label, n, tone]) => `<div class="stat ${tone}"><b>${n}</b><span>${label}</span></div>`)
    .join('');
  $('#doneView').dataset.job = job.id;
  $('#doneModal').classList.remove('hidden');
}

function closeDone() {
  $('#doneModal').classList.add('hidden');
}

/* ---------- Data loop ---------- */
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
  renderHistory();

  if (currentId && !jobs.some((j) => j.id === currentId)) {
    currentId = jobs[0]?.id || null;
    lastJobJson = '';
  }
  if (!currentId && jobs.length) {
    currentId = jobs[0].id;
    lastJobJson = '';
  }

  let newestDone = null;
  let seenChanged = quietDone;
  for (const j of jobs) {
    if (j.status === 'done' && !doneSeen.has(j.id)) {
      doneSeen.add(j.id);
      if (!quietDone) newestDone = j;
    }
  }
  quietDone = false;
  if (newestDone || seenChanged) saveDoneSeen();
  if (newestDone) showDone(newestDone);

  renderJob();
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
    if (res.scheduled) {
      showToast(`Scheduled: ${res.schedule.label} — ${res.schedule.text}`);
      await refresh();
      return;
    }
    localStorage.setItem('todo.current', res.id);
    currentId = res.id;
    lastJobJson = '';
    if (String(res.title || '').startsWith('Remember:')) {
      // Instant memory note: no big "Work is done" popup.
      quietDone = true;
      showToast('Memory mein save ho gaya.');
    }
    await refresh();
  } catch (err) {
    if (err.status === 401) return showLogin();
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Events ---------- */
$('#runBtn').addEventListener('click', submitWork);
$('#workInput').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submitWork();
});
$('#history').addEventListener('click', (e) => {
  const btn = e.target.closest('.hist-item');
  if (btn) selectJob(btn.dataset.id);
});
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
    alert(err.message);
    btn.disabled = false;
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
    alert(err.message);
    btn.disabled = false;
  }
});
$('#jobArea').addEventListener('click', async (e) => {
  const del = e.target.closest('[data-delete-job]');
  if (del) {
    const job = jobs.find((j) => j.id === del.dataset.deleteJob);
    if (!job || !confirm(`Delete this work and its files?\n\n${job.title}`)) return;
    del.disabled = true;
    try {
      await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
      if (currentId === job.id) currentId = null;
      localStorage.removeItem('todo.current');
      lastJobJson = '';
      await refresh();
    } catch (err) {
      alert(err.message);
      del.disabled = false;
    }
    return;
  }
  const retry = e.target.closest('[data-retry-job]');
  if (retry) {
    const old = jobs.find((j) => j.id === retry.dataset.retryJob);
    if (!old) return;
    retry.disabled = true;
    try {
      const job = await api('/api/jobs', { method: 'POST', body: JSON.stringify({ text: old.text }) });
      localStorage.setItem('todo.current', job.id);
      currentId = job.id;
      lastJobJson = '';
      await refresh();
    } catch (err) {
      alert(err.message);
      retry.disabled = false;
    }
    return;
  }
  const btn = e.target.closest('[data-review]');
  if (!btn) return;
  const job = jobs.find((j) => j.id === btn.dataset.job);
  const apr = job?.approvals?.find((a) => a.id === btn.dataset.review);
  if (job && apr) showApproval(job, apr);
});
$('#aprClose').addEventListener('click', closeApproval);
$('#aprApprove').addEventListener('click', () => decide('approve'));
$('#aprReject').addEventListener('click', () => decide('reject'));
$('#doneClose').addEventListener('click', closeDone);
$('#doneView').addEventListener('click', (e) => {
  const id = e.currentTarget.dataset.job;
  closeDone();
  if (id) selectJob(id);
});
$('#doneModal').addEventListener('click', (e) => {
  if (e.target.id === 'doneModal') closeDone();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (openApproval) closeApproval();
  else if (!$('#doneModal').classList.contains('hidden')) closeDone();
});

/* ---------- PIN login (remote / phone access) ---------- */
function showLogin() {
  if (!$('#approvalModal').classList.contains('hidden')) closeApproval();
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
    setInterval(refresh, 1400);
  }
  checkHealth();
  refresh();
}

/* ---------- Boot ---------- */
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
