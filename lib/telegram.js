const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

const HELP = [
  'To-Do Agent',
  '',
  'Send any work as a message — it runs on your PC.',
  'Approvals (actions, commands, files, emails, phone) arrive here with Approve / Reject buttons.',
  'Nothing runs without your OK.',
].join('\n');

function approvalText(job, apr) {
  const task = (job.tasks || []).find((t) => t.id === apr.taskId);
  if (apr.kind === 'send') {
    const lines = [`Send this ${apr.type}? — ${job.title}`, '', `To: ${apr.to || '(no recipient)'}`];
    if (apr.type === 'email') lines.push(`Subject: ${apr.subject || '(no subject)'}`);
    lines.push('', clip(apr.body || '', 1500));
    return lines.join('\n');
  }
  if (apr.kind === 'tool') {
    const fields = (apr.preview?.fields || []).map((f) => `${f.label}: ${clip(String(f.value), 700)}`);
    return [`Approval needed — ${job.title}`, '', apr.preview?.title || 'Real system action', ...fields].join('\n');
  }
  return [`Approval needed — ${job.title}`, '', `Task: ${task?.title || ''}`, apr.question || 'Approve to start?'].join('\n');
}

function finishedText(job) {
  if (job.status === 'error') return `Job failed — ${job.title}\n${job.error || 'Unknown error'}`;
  const tasks = job.tasks || [];
  const count = (s) => tasks.filter((t) => t.status === s).length;
  const done = tasks.filter((t) => t.status === 'done' && t.estMinutes > 0);
  const manual = done.reduce((n, t) => n + t.estMinutes, 0);
  const agentMs = done.reduce((n, t) => n + (t.agentMs || 0), 0);
  const saved = Math.round(manual - agentMs / 60000);
  const lines = [
    `Work is done — ${job.title}`,
    `Done: ${count('done')} · Failed: ${count('failed')} · Cancelled: ${count('cancelled')}`,
  ];
  if (done.length && saved >= 1) lines.push(`Time saved ≈ ${saved} min (manual ${manual} min, agent ${Math.max(1, Math.round(agentMs / 60000))} min)`);
  return lines.join('\n');
}

export function createTelegram({
  token = '',
  chatIds = [],
  fetchFn = fetch,
  pollTimeoutSec = 25,
  onMessage = async () => {},
  onCallback = async () => {},
  log = (...a) => console.error(...a),
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const ids = chatIds.map((s) => String(s).trim()).filter(Boolean);
  const api = (method) => `https://api.telegram.org/bot${token}/${method}`;
  let offset = 0;
  let stopped = false;
  let polling = false;

  async function call(method, payload = {}) {
    const res = await fetchFn(api(method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.description || `Telegram ${method} failed (${res.status})`);
    return data.result;
  }

  async function send(chatId, text, replyMarkup) {
    return call('sendMessage', {
      chat_id: chatId,
      text: clip(text, 4000),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  async function notifyApproval(job, apr) {
    if (!token || !ids.length) return;
    const text = approvalText(job, apr);
    const keyboard = {
      inline_keyboard: [
        [
          { text: 'Approve', callback_data: `a:${job.id}:${apr.id}:y` },
          { text: 'Reject', callback_data: `a:${job.id}:${apr.id}:n` },
        ],
      ],
    };
    const results = await Promise.allSettled(ids.map((id) => send(id, text, keyboard)));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async function notifyFinished(job) {
    if (!token || !ids.length) return;
    const text = finishedText(job);
    const results = await Promise.allSettled(ids.map((id) => send(id, text)));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async function handleUpdate(update) {
    const cb = update?.callback_query;
    if (cb) {
      const chatId = String(cb.message?.chat?.id ?? '');
      if (!ids.includes(chatId)) {
        await call('answerCallbackQuery', { callback_query_id: cb.id, text: 'Not authorized' }).catch(() => {});
        return;
      }
      const [tag, jobId, aprId, yn] = String(cb.data || '').split(':');
      if (tag !== 'a' || !jobId || !aprId) {
        await call('answerCallbackQuery', { callback_query_id: cb.id, text: 'Unknown action' }).catch(() => {});
        return;
      }
      const decision = yn === 'y' ? 'approve' : 'reject';
      let note = decision === 'approve' ? 'Approved' : 'Rejected';
      let ok = true;
      try {
        await onCallback(jobId, aprId, decision);
      } catch (err) {
        ok = false;
        note = `Failed: ${err.message}`;
      }
      await call('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: ok ? `${note} ✓` : clip(note, 190),
      }).catch(() => {});
      if (cb.message) {
        const base = String(cb.message.text || '').split('\n\n✅ ')[0].split('\n\n❌ ')[0];
        await call('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: clip(`${base}\n\n${ok && decision === 'approve' ? '✅' : '❌'} ${note}`, 4000),
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
      }
      return;
    }

    const msg = update?.message;
    if (!msg || typeof msg.text !== 'string') return;
    const chatId = String(msg.chat?.id ?? '');
    const text = msg.text.trim();
    if (!text) return;

    if (!ids.includes(chatId)) {
      await send(
        chatId,
        `This chat is not authorized yet.\nYour chat ID: ${chatId}\n\nAdd it to TELEGRAM_CHAT_IDS in .env on your PC and restart the app.`
      ).catch(() => {});
      return;
    }

    if (text.startsWith('/')) {
      await send(chatId, HELP);
      return;
    }

    try {
      const job = await onMessage(text);
      await send(chatId, `Started: ${job.title}\nID: ${job.id}\nApprovals and the result will arrive here.`);
    } catch (err) {
      await send(chatId, `Error: ${err.message}`);
    }
  }

  function start() {
    if (!token || polling) return false;
    polling = true;
    stopped = false;
    (async () => {
      while (!stopped) {
        try {
          const params = new URLSearchParams({
            timeout: String(pollTimeoutSec),
            offset: String(offset),
            allowed_updates: JSON.stringify(['message', 'callback_query']),
          });
          const res = await fetchFn(`${api('getUpdates')}?${params}`, {
            signal: AbortSignal.timeout((pollTimeoutSec + 10) * 1000),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.ok === false) throw new Error(data.description || `HTTP ${res.status}`);
          for (const u of data.result || []) {
            offset = Math.max(offset, u.update_id + 1);
            try {
              await handleUpdate(u);
            } catch (err) {
              log('Telegram update error:', err.message);
            }
          }
        } catch (err) {
          if (stopped) break;
          log('Telegram poll error:', err.message);
          await sleepFn(3000);
        }
      }
      polling = false;
    })();
    return true;
  }

  function stop() {
    stopped = true;
  }

  return {
    enabled: Boolean(token && ids.length),
    polling: Boolean(token),
    start,
    stop,
    handleUpdate,
    notifyApproval,
    notifyFinished,
    sendMessage: send,
  };
}
