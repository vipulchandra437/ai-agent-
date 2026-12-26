import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const pad = (n) => String(n).padStart(2, '0');

function to24h(hourText, minuteText, ampm) {
  let h = Number(hourText);
  const m = minuteText === undefined || minuteText === '' ? 0 : Number(minuteText);
  if (!Number.isFinite(h) || !Number.isFinite(m) || m < 0 || m > 59) return null;
  if (ampm) {
    const pm = /^p/i.test(ampm);
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (pm ? 12 : 0);
  } else if (h > 23) return null;
  return { hour: h, minute: m };
}

function timeLabel(h, m) {
  return `${pad(h)}:${pad(m)}`;
}

function cleanText(text, match) {
  const rest = `${text.slice(0, match.index)} ${text.slice(match.index + match[0].length)}`.replace(/^[\s,:;-]+/, '').replace(/\s+/g, ' ').trim();
  return rest;
}

// Deterministic natural-language schedule parser. Supports:
// "every day at 9am ...", "daily at 21:30 ...", "every monday at 10:00 ...",
// "every 30 minutes ...", "in 10 minutes ...", "remind me at 5pm ...".
export function parseSchedule(text, nowMs = Date.now()) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  let kind, match, fields = {};

  const interval = raw.match(/\bevery\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\b/i);
  if (interval) {
    const n = Number(interval[1]);
    const unit = interval[2].toLowerCase();
    const minutes = /^h/.test(unit) ? n * 60 : n;
    if (n < 1 || minutes > 7 * 24 * 60) return null;
    kind = 'interval';
    match = interval;
    fields = { everyMinutes: minutes };
  }

  if (!kind) {
    const daily = raw.match(/\b(?:every\s*day|daily)\s*(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
    if (daily) {
      const time = to24h(daily[1], daily[2], daily[3]);
      if (!time) return null;
      kind = 'daily';
      match = daily;
      fields = time;
    }
  }

  if (!kind) {
    const weekly = raw.match(
      new RegExp(`\\bevery\\s+(${WEEKDAYS.join('|')})\\s*(?:at\\s*)?(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?\\b`, 'i')
    );
    if (weekly) {
      const time = to24h(weekly[2], weekly[3], weekly[4]);
      if (!time) return null;
      kind = 'weekly';
      match = weekly;
      fields = { weekday: WEEKDAYS.indexOf(weekly[1].toLowerCase()), ...time };
    }
  }

  if (!kind) {
    const soon = raw.match(/\bin\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\b/i);
    if (soon) {
      const n = Number(soon[1]);
      const unit = soon[2].toLowerCase();
      const minutes = /^h/.test(unit) ? n * 60 : n;
      if (n < 1 || minutes > 30 * 24 * 60) return null;
      kind = 'once';
      match = soon;
      fields = { inMinutes: minutes };
    }
  }

  if (!kind) {
    const at = raw.match(/^remind\s+me\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
    if (at) {
      const time = to24h(at[1], at[2], at[3]);
      if (!time) return null;
      kind = 'daily';
      match = at;
      fields = time;
    }
  }

  if (!kind) return null;
  const textOut = cleanText(raw, match);
  if (!textOut) return null;

  const s = { text: textOut, kind, ...fields };
  s.label = scheduleLabel(s);
  s.nextRunAt = nextRunAt(s, nowMs);
  return s;
}

function scheduleLabel(s) {
  if (s.kind === 'once') return `Once · in ${s.inMinutes} min`;
  if (s.kind === 'interval') return s.everyMinutes % 60 === 0 ? `Every ${s.everyMinutes / 60} hr` : `Every ${s.everyMinutes} min`;
  if (s.kind === 'daily') return `Every day at ${timeLabel(s.hour, s.minute)}`;
  if (s.kind === 'weekly') return `Every ${WEEKDAYS[s.weekday][0].toUpperCase()}${WEEKDAYS[s.weekday].slice(1)} at ${timeLabel(s.hour, s.minute)}`;
  return '';
}

export function nextRunAt(s, fromMs = Date.now()) {
  if (s.kind === 'interval') return fromMs + s.everyMinutes * 60000;
  if (s.kind === 'once') return fromMs + s.inMinutes * 60000;
  const base = new Date(fromMs);
  if (s.kind === 'daily') {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), s.hour, s.minute, 0, 0);
    if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (s.kind === 'weekly') {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), s.hour, s.minute, 0, 0);
    let add = (s.weekday - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + add);
    if (d.getTime() <= fromMs) d.setDate(d.getDate() + 7);
    return d.getTime();
  }
  return Infinity;
}

const newId = () => `sch_${crypto.randomUUID().slice(0, 8)}`;

export class Scheduler {
  constructor({ file = null, onDue = () => {}, now = () => Date.now(), pollMs = 15000 } = {}) {
    this.file = file;
    this.onDue = onDue;
    this.now = now;
    this.pollMs = pollMs;
    this.timer = null;
    this.items = [];
    if (file && fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(data)) this.items = data.filter((s) => s && s.id && s.text && s.kind);
      } catch {
        // corrupt file: start fresh
      }
    }
  }

  list() {
    return [...this.items].sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  create(text) {
    const parsed = parseSchedule(text, this.now());
    if (!parsed) return null;
    const item = {
      id: newId(),
      raw: String(text).trim(),
      ...parsed,
      enabled: true,
      createdAt: this.now(),
      lastRunAt: null,
      lastJobId: null,
    };
    this.items.push(item);
    this._flush();
    return item;
  }

  remove(id) {
    const i = this.items.findIndex((s) => s.id === id);
    if (i === -1) return false;
    this.items.splice(i, 1);
    this._flush();
    return true;
  }

  tick() {
    const now = this.now();
    let fired = 0;
    for (const s of [...this.items]) {
      if (!s.enabled || s.nextRunAt > now) continue;
      s.lastRunAt = now;
      try {
        const jobId = this.onDue(s);
        if (jobId) s.lastJobId = jobId;
      } catch (err) {
        s.lastError = err.message;
      }
      if (s.kind === 'once') {
        this.remove(s.id);
      } else {
        s.nextRunAt = nextRunAt(s, Math.max(now, s.nextRunAt + 1));
        s.enabled = true;
      }
      this._flush();
      fired++;
    }
    return fired;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.pollMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _flush() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.items, null, 2));
  }
}
