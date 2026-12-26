import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const PHONE_APPS = {
  whatsapp: 'com.whatsapp',
  youtube: 'com.google.android.youtube',
  chrome: 'com.android.chrome',
  maps: 'com.google.android.apps.maps',
  settings: 'com.android.settings',
  instagram: 'com.instagram.android',
  gmail: 'com.google.android.gm',
  spotify: 'com.spotify.music',
};

export function normalizePhone(to) {
  const number = String(to ?? '').replace(/[\s()-]/g, '');
  if (!/^\+?\d{8,15}$/.test(number)) throw new Error('Phone number must be 8-15 digits, e.g. +919876543210');
  return number;
}

export function findAdbPath({ projectRoot = process.cwd(), env = process.env } = {}) {
  if (env.ADB_PATH) return env.ADB_PATH;
  const local = path.join(projectRoot, 'tools', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  if (fs.existsSync(local)) return local;
  return 'adb';
}

export function createPhone({
  exec = execFileAsync,
  adbPath,
  projectRoot = process.cwd(),
  env = process.env,
  sleepFn = sleep,
  sendDelayMs = 2000,
} = {}) {
  const adb = adbPath || findAdbPath({ projectRoot, env });

  async function run(args) {
    try {
      const { stdout = '', stderr = '' } = await exec(adb, args, { timeout: 30_000, windowsHide: true });
      return { stdout: String(stdout), stderr: String(stderr) };
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error('ADB not found. Connect Android with USB debugging on, or set ADB_PATH in .env.');
      }
      const text = `${err.message || ''} ${err.stderr || ''} ${err.stdout || ''}`;
      if (/no devices\/emulators found|device '.*' not found|device unauthorized|device offline|more than one device/i.test(text)) {
        throw new Error(
          'Phone not connected or not authorized. Connect Android via USB with USB debugging allowed (or wireless debugging), then check: adb devices'
        );
      }
      throw new Error(text.trim().slice(0, 300) || 'ADB command failed');
    }
  }

  async function openApp({ app }) {
    const key = String(app ?? '').trim().toLowerCase();
    const pkg = PHONE_APPS[key] || (/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i.test(key) ? key : null);
    if (!pkg) throw new Error(`Unknown phone app "${app}". Use: ${Object.keys(PHONE_APPS).join(', ')} or a package name like com.whatsapp`);
    await run(['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
    return `Opened ${key} on phone.`;
  }

  async function whatsapp({ to, text, send = false }) {
    const digits = normalizePhone(to).replace(/^\+/, '');
    if (typeof text !== 'string' || !text.trim()) throw new Error('Message text is required');
    if (text.length > 2000) throw new Error('Message text is too long (max 2000)');
    const encoded = encodeURIComponent(text).replace(/'/g, '%27');
    await run(['shell', `am start -a android.intent.action.VIEW -d 'https://wa.me/${digits}?text=${encoded}'`]);
    if (!send) return `WhatsApp opened for ${digits} with the message draft.`;
    await sleepFn(sendDelayMs);
    await run(['shell', 'input', 'keyevent', '66']);
    return `WhatsApp opened for ${digits} and Enter pressed to send.`;
  }

  async function call({ to }) {
    const number = normalizePhone(to);
    await run(['shell', `am start -a android.intent.action.DIAL -d tel:${number}`]);
    return `Dialer opened on phone with ${number}.`;
  }

  return { adbPath: adb, apps: () => Object.keys(PHONE_APPS), openApp, whatsapp, call };
}
