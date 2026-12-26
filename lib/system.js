import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_READ = 100_000;
const MAX_WRITE = 500_000;
const MAX_OUTPUT = 8000;

// Allowlist of desktop apps the agent may open (no shell, so no command injection).
const APPS = {
  notepad: 'notepad.exe',
  calculator: 'calc.exe',
  explorer: 'explorer.exe',
  paint: 'mspaint.exe',
  cmd: 'cmd.exe',
  powershell: 'powershell.exe',
};

export class SystemError extends Error {}

const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

function inside(target, root) {
  const rel = path.relative(norm(root), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSecret(p) {
  const base = path.basename(p).toLowerCase();
  return base === '.env' || base.startsWith('.env.');
}

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}\n… (truncated)` : t;
};

function defaultRoots(projectRoot) {
  const custom = (process.env.ALLOWED_DIRS || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  if (custom.length) return custom.map((dir) => ({ dir }));
  const home = os.homedir();
  const oneDrive = process.env.OneDrive || process.env.OneDriveConsumer || process.env.OneDriveCommercial;
  const pick = (dir) => {
    if (fs.existsSync(dir)) return dir;
    if (!oneDrive) return dir;
    const redirected = path.join(oneDrive, path.basename(dir));
    return fs.existsSync(redirected) ? redirected : dir;
  };
  return [
    { alias: 'desktop', dir: pick(path.join(home, 'Desktop')) },
    { alias: 'documents', dir: pick(path.join(home, 'Documents')) },
    { alias: 'downloads', dir: pick(path.join(home, 'Downloads')) },
    { alias: 'project', dir: projectRoot },
  ];
}

function defaultAlias(dir, projectRoot) {
  if (norm(path.resolve(dir)) === norm(projectRoot)) return 'project';
  return path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '') || 'folder';
}

export function createSystem({
  roots,
  projectRoot = process.cwd(),
  exec = execFileAsync,
  spawnFn = spawn,
  commandTimeoutMs = 60_000,
  platform = process.platform,
} = {}) {
  const entries = [];
  for (const r of roots || defaultRoots(projectRoot)) {
    const raw = typeof r === 'string' ? { dir: r } : r;
    let dir;
    try {
      dir = fs.realpathSync(path.resolve(raw.dir));
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue; // skip missing folders
    }
    const alias = String(raw.alias || defaultAlias(dir, projectRoot)).toLowerCase();
    if (!alias || entries.some((e) => e.alias === alias || norm(e.dir) === norm(dir))) continue;
    entries.push({ alias, dir });
  }
  if (!entries.length) throw new SystemError('No allowed folders exist. Check ALLOWED_DIRS in .env');

  const defaultCwd = (entries.find((e) => e.alias === 'project') || entries[0]).dir;

  function resolvePath(input, { allowRoot = false } = {}) {
    if (typeof input !== 'string' || !input.trim()) throw new SystemError('Path is required');
    let raw = input.trim().replace(/^["']|["']$/g, '');
    if (raw.length > 1000) throw new SystemError('Path is too long');
    if (!path.isAbsolute(raw)) {
      const clean = raw.replace(/\\/g, '/');
      const slash = clean.indexOf('/');
      const alias = (slash === -1 ? clean : clean.slice(0, slash)).toLowerCase();
      const rest = slash === -1 ? '' : clean.slice(slash + 1);
      const entry = entries.find((e) => e.alias === alias);
      if (!entry) {
        throw new SystemError(
          `Use an absolute path or an alias prefix (${entries.map((e) => `${e.alias}/`).join(', ')}). Got: ${input}`
        );
      }
      raw = path.join(entry.dir, rest);
    }
    const abs = path.resolve(raw);
    // Resolve symlinks/junctions through the nearest existing ancestor so links cannot escape the roots.
    let cur = abs;
    let tail = '';
    for (;;) {
      try {
        fs.lstatSync(cur);
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail = path.join(path.basename(cur), tail);
        cur = parent;
      }
    }
    let real;
    try {
      real = tail ? path.join(fs.realpathSync(cur), tail) : fs.realpathSync(cur);
    } catch {
      throw new SystemError(`Invalid path: ${input}`);
    }
    if (!entries.some((e) => inside(real, e.dir))) {
      throw new SystemError(`Path is outside the allowed folders: ${input}`);
    }
    if (isSecret(real)) throw new SystemError('Access to .env files is blocked');
    if (!allowRoot && entries.some((e) => norm(e.dir) === norm(real))) {
      throw new SystemError('Cannot modify an allowed root folder itself');
    }
    return real;
  }

  function stat(input) {
    const resolved = resolvePath(input, { allowRoot: true });
    try {
      const st = fs.statSync(resolved);
      return { path: resolved, exists: true, isDir: st.isDirectory(), size: st.size };
    } catch {
      return { path: resolved, exists: false, isDir: false, size: 0 };
    }
  }

  function list({ path: input }) {
    const dir = resolvePath(input, { allowRoot: true });
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      throw new SystemError(`Folder not found: ${dir}`);
    }
    if (!st.isDirectory()) throw new SystemError(`Not a folder: ${dir}`);
    const items = fs
      .readdirSync(dir, { withFileTypes: true })
      .slice(0, 200)
      .map((d) => {
        if (d.isDirectory()) return `[dir] ${d.name}`;
        let size = '';
        try {
          size = ` (${fs.statSync(path.join(dir, d.name)).size} bytes)`;
        } catch {}
        return `      ${d.name}${size}`;
      });
    return `Folder ${dir}:\n${items.join('\n') || '(empty)'}`;
  }

  function read({ path: input }) {
    const file = resolvePath(input);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new SystemError(`File not found: ${file}`);
    }
    if (st.isDirectory()) throw new SystemError(`Not a file: ${file}`);
    if (st.size > MAX_READ) throw new SystemError(`File too large (${st.size} bytes, limit ${MAX_READ})`);
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('\0')) throw new SystemError('Binary files are not supported');
    return text;
  }

  function write({ path: input, content }) {
    if (typeof content !== 'string') throw new SystemError('content must be a string');
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_WRITE) throw new SystemError(`Content too large (${bytes} bytes, limit ${MAX_WRITE})`);
    const file = resolvePath(input);
    try {
      if (fs.statSync(file).isDirectory()) throw new SystemError('Target is a folder, not a file');
    } catch (err) {
      if (err instanceof SystemError) throw err;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return `Wrote ${bytes} bytes to ${file}`;
  }

  function move({ from, to }) {
    const src = resolvePath(from);
    const dest = resolvePath(to);
    if (norm(src) === norm(dest)) throw new SystemError('Source and destination are the same');
    if (!fs.existsSync(src)) throw new SystemError(`Source not found: ${src}`);
    if (fs.existsSync(dest)) throw new SystemError(`Destination already exists: ${dest}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      fs.renameSync(src, dest);
    } catch (err) {
      if (err.code !== 'EXDEV') throw new SystemError(`Move failed: ${err.message}`);
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    }
    return `Moved ${src} -> ${dest}`;
  }

  function remove({ path: input }) {
    const target = resolvePath(input);
    if (!fs.existsSync(target)) throw new SystemError(`Not found: ${target}`);
    const st = fs.statSync(target);
    fs.rmSync(target, { recursive: true, force: false });
    return `Deleted ${st.isDirectory() ? 'folder' : 'file'} ${target}`;
  }

  async function run({ command, cwd: cwdInput }) {
    const cmd = String(command ?? '').trim();
    if (!cmd) throw new SystemError('command is required');
    if (cmd.length > 4000) throw new SystemError('command is too long');
    const cwd = cwdInput ? resolvePath(cwdInput) : defaultCwd;
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new SystemError(`Folder not found: ${cwd}`);
    const shell = platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const args = platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', cmd] : ['-lc', cmd];
    const fmt = (status, stdout, stderr) => {
      const parts = [status];
      const out = clip(stdout, MAX_OUTPUT).trim();
      const err = clip(stderr, MAX_OUTPUT).trim();
      if (out) parts.push(`STDOUT:\n${out}`);
      if (err) parts.push(`STDERR:\n${err}`);
      return parts.join('\n');
    };
    try {
      const { stdout = '', stderr = '' } = await exec(shell, args, {
        cwd,
        timeout: commandTimeoutMs,
        maxBuffer: 1_000_000,
        windowsHide: true,
      });
      return fmt('Exit code: 0', stdout, stderr);
    } catch (err) {
      if (err.code === 'ENOENT') throw new SystemError('Shell not found');
      const code = Number.isFinite(Number(err.code)) ? `Exit code: ${err.code}` : 'Command failed';
      return fmt(err.killed ? `${code} (timed out after ${Math.round(commandTimeoutMs / 1000)}s)` : code, err.stdout, err.stderr || err.message);
    }
  }

  function launch(file, args) {
    try {
      const child = spawnFn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.on?.('error', () => {});
      child.unref?.();
    } catch (err) {
      throw new SystemError(`Could not open: ${err.message}`);
    }
  }

  async function openApp({ app }) {
    const key = String(app ?? '').trim().toLowerCase();
    const exe = APPS[key];
    if (!exe) throw new SystemError(`App not allowed: "${app}". Allowed: ${Object.keys(APPS).join(', ')}`);
    if (platform === 'win32') launch(exe, []);
    else launch(exe, []);
    return `Opened ${key}.`;
  }

  async function openUrl({ url }) {
    let parsed;
    try {
      parsed = new URL(String(url ?? '').trim());
    } catch {
      throw new SystemError('Invalid URL');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new SystemError('Only http/https URLs are allowed');
    if (parsed.href.length > 2000) throw new SystemError('URL is too long');
    if (platform === 'win32') launch('explorer.exe', [parsed.href]);
    else launch('xdg-open', [parsed.href]);
    return `Opened ${parsed.href} in the browser.`;
  }

  return {
    roots: () => entries.map((e) => ({ ...e })),
    apps: () => Object.keys(APPS),
    resolvePath,
    stat,
    list,
    read,
    write,
    move,
    remove,
    run,
    openApp,
    openUrl,
  };
}
