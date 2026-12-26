import crypto from 'node:crypto';

export function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[key] = part.slice(i + 1).trim();
    }
  }
  return out;
}

export function createAuth(pin = '') {
  const secret = String(pin || '');
  const sessions = new Set();

  function checkPin(input) {
    if (!secret) return true;
    const a = Buffer.from(String(input ?? ''));
    const b = Buffer.from(secret);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function issue() {
    const token = crypto.randomBytes(24).toString('hex');
    sessions.add(token);
    if (sessions.size > 100) sessions.delete(sessions.values().next().value);
    return token;
  }

  function valid(token) {
    if (!secret) return true;
    return Boolean(token && sessions.has(token));
  }

  function revoke(token) {
    if (token) sessions.delete(token);
  }

  return { required: Boolean(secret), checkPin, issue, valid, revoke };
}

// Tiny in-memory brute-force guard for PIN login: max failures per key inside the window.
export function createLoginGuard({ max = 5, windowMs = 10 * 60 * 1000 } = {}) {
  const fails = new Map();
  const recent = (key, now) => (fails.get(key) || []).filter((t) => now - t < windowMs);
  return {
    blocked(key, now = Date.now()) {
      return recent(key, now).length >= max;
    },
    fail(key, now = Date.now()) {
      const list = recent(key, now);
      list.push(now);
      fails.set(key, list);
      if (fails.size > 500) fails.delete(fails.keys().next().value);
    },
    clear(key) {
      fails.delete(key);
    },
  };
}
