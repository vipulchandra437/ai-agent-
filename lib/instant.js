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
const SYSTEM_PATTERN =
  /^(?:(?:please\s+)?(?:check|analy[sz]e|scan|inspect|show|batao|dikhao)\s+(?:my\s+|the\s+|mera\s+|mere\s+)?(?:pc|computer|laptop|system|machine)(?:\s+(?:status|health|report|performance|speed))?|(?:my\s+|the\s+|mera\s+)?(?:pc|computer|laptop|system|machine)\s+(?:status|health|report|check|analy[sz]e|performance)|how(?:'s|\s+is)\s+my\s+(?:pc|computer|laptop|system)(?:\s+doing)?|(?:why|kyu+|kyun)\s+(?:is\s+|hai\s+)?(?:my\s+|mera\s+)?(?:pc|computer|laptop|system)\s+(?:slow|hang|lag)(?:\s+(?:ho\s*raha(?:\s+hai)?|hai|batao))?|(?:my\s+|mera\s+)?(?:pc|computer|laptop|system)\s+(?:slow|hang|lag)\s+(?:kyu+|kyun|why)(?:\s+(?:hai|ho\s*raha(?:\s+hai)?))?)(?:\s+(?:karo|kro|do))?\s*[?.!]*$/i;
const CLEAN_PATTERNS = [
  /^(?:please\s+)?(?:clean|clear|delete|remove|saaf\s*karo)\s+(?:the\s+|my\s+|old\s+)*(?:temp|temporary)(?:\s+files?)?(?:\s+(?:karo|kro|do|kar\s+do))?[?.!]*$/i,
  /^(?:please\s+)?(?:temp|temporary)(?:\s+files?)?\s+(?:clean|clear|delete|remove|saaf)(?:\s+(?:karo|kro|do|kar\s+do))?[?.!]*$/i,
];
const KILL_PATTERNS = [
  /^(?:please\s+)?(?:kill|stop|end|close|band\s*karo|band\s+kar\s+do)\s+(?:the\s+)?(?:process|task|app|application|pid)?\s*(?:with\s+)?(?:pid\s*)?#?(\d{1,7})(?:\s+(?:karo|kro|do|kar\s+do))?[?.!]*$/i,
  /^(?:please\s+)?(?:process|pid)\s*#?(\d{1,7})\s+(?:kill|stop|end|close|band\s*karo|band\s+kar\s+do)[?.!]*$/i,
];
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

export function createInstant({ system = null, sysinfo = null } = {}) {
  return async function runInstant(text) {
    if (!system && !sysinfo) return null;
    const raw = String(text || '').trim();
    if (!raw) return null;
    const log = (tool, args, output) => [{ tool, args, ok: true, output, at: Date.now() }];

    try {
      if (sysinfo && SYSTEM_PATTERN.test(raw)) {
        const output = await sysinfo.report();
        return { output, toolLog: log('system_report', {}, output) };
      }
      if (sysinfo && CLEAN_PATTERNS.some((re) => re.test(raw))) {
        return { action: { tool: 'clean_temp', args: {} } };
      }
      if (sysinfo) {
        for (const re of KILL_PATTERNS) {
          const m = raw.match(re);
          if (m) return { action: { tool: 'kill_process', args: { pid: Number(m[1]) } } };
        }
      }
      if (!system) return null;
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
