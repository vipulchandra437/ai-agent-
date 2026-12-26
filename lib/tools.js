import { PHONE_APPS, normalizePhone } from './phone.js';

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}\n… (truncated)` : t;
};

const req = (v, name) => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
};

const MAX_PREVIEW = 4000;

function systemTools(system) {
  return {
    list_files: {
      mutating: false,
      normalize: (c) => ({ path: req(c.path, 'path') }),
      preview: (a) => ({ title: 'List folder?', verb: 'Approve', fields: [{ label: 'Folder', value: system.resolvePath(a.path, { allowRoot: true }) }] }),
      execute: (a) => system.list(a),
    },
    read_file: {
      mutating: false,
      normalize: (c) => ({ path: req(c.path, 'path') }),
      preview: (a) => ({ title: 'Read file?', verb: 'Approve', fields: [{ label: 'File', value: system.resolvePath(a.path) }] }),
      execute: (a) => system.read(a),
    },
    write_file: {
      mutating: true,
      normalize: (c) => {
        const p = req(c.path, 'path');
        system.resolvePath(p);
        if (typeof c.content !== 'string') throw new Error('content must be a string');
        return { path: p, content: c.content };
      },
      preview: (a) => {
        const info = system.stat(a.path);
        const bytes = Buffer.byteLength(a.content);
        return {
          title: 'Write this file on your PC?',
          verb: info.exists ? 'Approve & Overwrite' : 'Approve & Write',
          fields: [
            { label: 'File', value: info.path, warn: info.exists },
            { label: info.exists ? 'Overwrite existing' : 'New file', value: `${bytes} bytes${info.exists ? ` (old: ${info.size} bytes)` : ''}`, warn: info.exists },
            { label: 'Content', value: clip(a.content, MAX_PREVIEW), pre: true },
          ],
        };
      },
      execute: (a) => system.write(a),
    },
    move_path: {
      mutating: true,
      normalize: (c) => {
        const from = req(c.from, 'from');
        const to = req(c.to, 'to');
        system.resolvePath(from);
        system.resolvePath(to);
        return { from, to };
      },
      preview: (a) => {
        const src = system.stat(a.from);
        const dest = system.stat(a.to);
        return {
          title: 'Move this on your PC?',
          verb: 'Approve & Move',
          fields: [
            { label: 'From', value: src.path },
            { label: 'To', value: dest.path, warn: dest.exists },
            ...(dest.exists ? [{ label: 'Warning', value: 'Destination already exists — move will fail', warn: true }] : []),
          ],
        };
      },
      execute: (a) => system.move(a),
    },
    delete_path: {
      mutating: true,
      normalize: (c) => {
        const p = req(c.path, 'path');
        system.resolvePath(p);
        return { path: p };
      },
      preview: (a) => {
        const info = system.stat(a.path);
        return {
          title: 'Delete this from your PC?',
          verb: 'Approve & Delete',
          danger: true,
          fields: [
            { label: 'Path', value: info.path, warn: true },
            { label: 'Type', value: info.isDir ? 'Folder — everything inside will be deleted' : 'File', warn: info.isDir },
            ...(info.exists ? [] : [{ label: 'Note', value: 'Path does not exist — delete will fail', warn: true }]),
          ],
        };
      },
      execute: (a) => system.remove(a),
    },
    run_command: {
      mutating: true,
      normalize: (c) => {
        const command = req(c.command, 'command');
        if (command.length > 4000) throw new Error('command is too long');
        const cwd = c.cwd ? req(c.cwd, 'cwd') : undefined;
        if (cwd) system.resolvePath(cwd);
        return { command, ...(cwd ? { cwd } : {}) };
      },
      preview: (a) => {
        const cwd = a.cwd ? system.resolvePath(a.cwd) : system.roots().find((r) => r.alias === 'project')?.dir || system.roots()[0].dir;
        return {
          title: 'Run this command on your PC?',
          verb: 'Approve & Run',
          danger: true,
          fields: [
            { label: 'Command', value: a.command, pre: true, warn: true },
            { label: 'Folder', value: cwd },
          ],
        };
      },
      execute: (a) => system.run(a),
    },
    open_app: {
      mutating: true,
      normalize: (c) => {
        const app = req(c.app, 'app').toLowerCase();
        if (!system.apps().includes(app)) throw new Error(`App not allowed: "${app}". Allowed: ${system.apps().join(', ')}`);
        return { app };
      },
      preview: (a) => ({ title: 'Open this app on your PC?', verb: 'Approve & Open', fields: [{ label: 'App', value: a.app }] }),
      execute: (a) => system.openApp(a),
    },
    open_url: {
      mutating: true,
      normalize: (c) => {
        const url = req(c.url, 'url');
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error('url is not valid');
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http/https URLs are allowed');
        return { url: parsed.href };
      },
      preview: (a) => ({ title: 'Open this website on your PC?', verb: 'Approve & Open', fields: [{ label: 'URL', value: a.url }] }),
      execute: (a) => system.openUrl(a),
    },
  };
}

function phoneTools(phone) {
  return {
    phone_open_app: {
      mutating: true,
      normalize: (c) => {
        const app = req(c.app, 'app').toLowerCase();
        if (!phone.apps().includes(app) && !/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i.test(app)) {
          throw new Error(`Unknown phone app "${app}". Use: ${phone.apps().join(', ')} or a package name like com.whatsapp`);
        }
        return { app };
      },
      preview: (a) => ({ title: 'Open this app on your phone?', verb: 'Approve & Open', fields: [{ label: 'App', value: a.app }] }),
      execute: (a) => phone.openApp(a),
    },
    phone_whatsapp: {
      mutating: true,
      normalize: (c) => {
        const to = normalizePhone(c.to);
        const text = req(c.text, 'text');
        if (text.length > 2000) throw new Error('text is too long (max 2000)');
        return { to, text, send: c.send === true };
      },
      preview: (a) => ({
        title: a.send ? 'Send this WhatsApp from your phone?' : 'Open WhatsApp draft on your phone?',
        verb: a.send ? 'Approve & Send' : 'Approve & Open',
        danger: a.send,
        fields: [
          { label: 'To', value: a.to },
          { label: 'Message', value: clip(a.text, MAX_PREVIEW), pre: true },
          {
            label: 'How',
            value: a.send
              ? 'WhatsApp opens the chat, fills the message and presses Enter to send (needs "Enter is send" in WhatsApp settings; otherwise tap Send)'
              : 'WhatsApp opens the chat with the message pre-filled; you tap Send',
          },
        ],
      }),
      execute: (a) => phone.whatsapp(a),
    },
    phone_call: {
      mutating: true,
      normalize: (c) => ({ to: normalizePhone(c.to) }),
      preview: (a) => ({
        title: 'Dial this number on your phone?',
        verb: 'Approve & Dial',
        fields: [
          { label: 'Number', value: a.to },
          { label: 'How', value: 'Phone dialer opens with this number; you tap the call button' },
        ],
      }),
      execute: (a) => phone.call(a),
    },
  };
}

function sysTools(sysinfo) {
  return {
    system_report: {
      mutating: false,
      normalize: () => ({}),
      preview: () => ({ title: 'System report', verb: 'Approve', fields: [] }),
      execute: () => sysinfo.report(),
    },
    kill_process: {
      mutating: true,
      normalize: (c) => ({ pid: sysinfo.normalizePid(c) }),
      preview: (a) => ({
        title: 'Stop this process on your PC?',
        verb: 'Approve & Stop',
        danger: true,
        fields: [
          { label: 'Process ID', value: String(a.pid), warn: true },
          { label: 'Note', value: 'Force-stops the process. Unsaved work in that app may be lost.' },
        ],
      }),
      execute: (a) => sysinfo.killProcess(a),
    },
    clean_temp: {
      mutating: true,
      normalize: () => ({}),
      preview: () => ({
        title: 'Clean old temp files?',
        verb: 'Approve & Clean',
        fields: [
          { label: 'Folder', value: '%TEMP%' },
          { label: 'What', value: 'Deletes files older than 2 days; files in use are skipped.' },
        ],
      }),
      execute: () => sysinfo.cleanTemp(),
    },
  };
}

export function createTools({ system = null, phone = null, sysinfo = null } = {}) {
  const defs = {
    ...(system ? systemTools(system) : {}),
    ...(phone ? phoneTools(phone) : {}),
    ...(sysinfo ? sysTools(sysinfo) : {}),
  };
  const has = (tool) => Object.prototype.hasOwnProperty.call(defs, tool);
  const names = () => Object.keys(defs);

  return {
    names,
    has,
    isMutating: (tool) => Boolean(defs[tool]?.mutating),

    normalize(raw) {
      if (!raw || typeof raw !== 'object') {
        throw new Error('Tool call must be an object like {"tool":"read_file","path":"desktop/notes.txt"}');
      }
      const tool = String(raw.tool ?? raw.name ?? '').trim();
      if (!has(tool)) throw new Error(`Unknown tool "${tool}". Available: ${names().join(', ')}`);
      const source = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? raw.args : raw;
      return { tool, args: defs[tool].normalize(source) };
    },

    preview(call) {
      return defs[call.tool].preview(call.args);
    },

    async execute(tool, args) {
      if (!has(tool)) throw new Error(`Unknown tool "${tool}"`);
      return defs[tool].execute(args);
    },

    guide() {
      const lines = ['Real computer tools (optional). Use ONLY when the task explicitly needs real files, commands, apps, websites, the phone or the PC\'s system health. Otherwise return "tools":[].'];
      const usage = {
        list_files: '{"tool":"list_files","path":"desktop"} — list a folder (read-only, runs immediately)',
        read_file: '{"tool":"read_file","path":"desktop/notes.txt"} — read a text file (read-only, runs immediately)',
        write_file: '{"tool":"write_file","path":"desktop/notes.md","content":"full text"} — create/overwrite a real file (needs approval)',
        move_path: '{"tool":"move_path","from":"downloads/a.pdf","to":"documents/a.pdf"} — move/rename (needs approval)',
        delete_path: '{"tool":"delete_path","path":"downloads/old.txt"} — delete a file/folder (needs approval)',
        run_command: '{"tool":"run_command","command":"Get-ChildItem"} — run a PowerShell command (needs approval). "cwd" is optional; omit it, or use an allowed folder alias like "project" (never shell names like cmd)',
        open_app: '{"tool":"open_app","app":"notepad"} — open an allowed app: ' + (system ? system.apps().join(', ') : '') + ' (needs approval)',
        open_url: '{"tool":"open_url","url":"https://example.com"} — open a website in the default browser (needs approval)',
        phone_open_app: '{"tool":"phone_open_app","app":"whatsapp"} — open an app on the Android phone: ' + Object.keys(PHONE_APPS).join(', ') + ' (needs approval)',
        phone_whatsapp: '{"tool":"phone_whatsapp","to":"+919876543210","text":"full message","send":true} — open WhatsApp chat with draft; send:true also presses Enter to send (needs approval)',
        phone_call: '{"tool":"phone_call","to":"+919876543210"} — open the phone dialer with the number (needs approval)',
        system_report: '{"tool":"system_report"} — read PC health: CPU load, RAM, disks, battery, top memory processes, startup apps (read-only, runs immediately)',
        kill_process: '{"tool":"kill_process","pid":1234} — force-stop one process by PID (needs approval; get the PID from system_report)',
        clean_temp: '{"tool":"clean_temp"} — delete files in %TEMP% older than 2 days (needs approval)',
      };
      for (const name of names()) lines.push(`- ${usage[name] || `{"tool":"${name}"}`}`);
      if (system) {
        const roots = system.roots().map((r) => `${r.alias}/ = ${r.dir}`).join('; ');
        lines.push(`Allowed real folders (use alias prefixes or full paths inside them): ${roots}. Never touch .env files.`);
      }
      lines.push('Read-only tools run immediately and you see their results next turn. Any other tool waits for the user\'s approval. Never say an action was done unless its tool result says it succeeded.');
      return lines.join('\n');
    },
  };
}
