// Handles simple, common commands directly on the PC without calling the LLM (instant reply).
// Anything that does not clearly match returns null and goes to the agent.

const FOLDERS = {
  desktop: 'desktop',
  documents: 'documents',
  docs: 'documents',
  downloads: 'downloads',
  project: 'project',
};

const APPS = {
  notepad: 'notepad',
  calculator: 'calculator',
  calc: 'calculator',
  explorer: 'explorer',
  'file explorer': 'explorer',
  paint: 'paint',
  cmd: 'cmd',
  powershell: 'powershell',
};

const URL_TLDS = new Set(['com', 'org', 'net', 'io', 'in', 'dev', 'ai', 'co', 'app', 'me', 'info', 'edu', 'gov']);

const FOLDER = '(desktop|documents|docs|downloads|project)';
const LIST_PATTERNS = [
  new RegExp(`^(?:list|show)\\s+(?:me\\s+)?(?:all\\s+)?(?:the\\s+)?(?:files?|folders?|contents?)\\s+(?:in|on|of|at)?\\s*(?:my\\s+)?${FOLDER}(?:\\s+folder)?[?.!]*$`, 'i'),
  new RegExp(`^what(?:'s|\\s+is|s)?\\s+(?:in|on)\\s+(?:my\\s+)?${FOLDER}(?:\\s+folder)?[?.!]*$`, 'i'),
];
const READ_PATTERN = new RegExp(`^(?:read|show(?:\\s+me)?|open)\\s+(?:the\\s+)?(?:file\\s+)?(${FOLDER}\\/.+?)[?.!]*$`, 'i');
const APP_PATTERN = /^(?:open|launch|start)\s+(?:the\s+)?(?:app\s+|application\s+)?(.+?)[?.!]*$/i;
const URL_PATTERN = /^(?:open|visit|go\s+to)\s+(?:the\s+)?(?:website\s+|site\s+|url\s+)?((?:https?:\/\/|www\.)\S+|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?)[?.!]*$/i;

function normalizeUrl(raw) {
  let value = raw.trim().replace(/[?.!]+$/, '');
  if (!/^https?:\/\//i.test(value)) value = `https://${value.replace(/^www\./i, 'www.')}`;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  const hasSchemeOrWww = /^https?:\/\//i.test(raw) || /^www\./i.test(raw);
  const tld = parsed.hostname.split('.').pop()?.toLowerCase();
  if (!hasSchemeOrWww && !URL_TLDS.has(tld)) return null;
  return parsed.href;
}

export function createInstant({ system = null } = {}) {
  return async function runInstant(text) {
    if (!system) return null;
    const raw = String(text || '').trim();
    if (!raw) return null;
    const log = (tool, args, output) => [{ tool, args, ok: true, output, at: Date.now() }];

    try {
      for (const re of LIST_PATTERNS) {
        const m = raw.match(re);
        if (!m) continue;
        const alias = FOLDERS[m[1].toLowerCase()];
        const output = system.list({ path: alias });
        return { output, toolLog: log('list_files', { path: alias }, output) };
      }

      const readMatch = raw.match(READ_PATTERN);
      if (readMatch) {
        const target = readMatch[1].trim();
        const output = system.read({ path: target });
        const clipped = output.length > 4000 ? `${output.slice(0, 4000)}\n… (truncated)` : output;
        return { output: clipped, toolLog: log('read_file', { path: target }, clipped) };
      }

      const appMatch = raw.match(APP_PATTERN);
      if (appMatch) {
        const appKey = APPS[appMatch[1].trim().toLowerCase()];
        if (appKey && system.apps().includes(appKey)) {
          const output = await system.openApp({ app: appKey });
          return { output, toolLog: log('open_app', { app: appKey }, output) };
        }
      }

      const urlMatch = raw.match(URL_PATTERN);
      if (urlMatch) {
        const url = normalizeUrl(urlMatch[1]);
        if (url) {
          const output = await system.openUrl({ url });
          return { output, toolLog: log('open_url', { url }, output) };
        }
      }
    } catch (err) {
      return { failed: true, output: err.message };
    }
    return null;
  };
}
