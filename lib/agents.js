export function parseJson(text) {
  if (!text) throw new Error('Empty LLM response');
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(cleaned); } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch {}
  }
  throw new Error('LLM did not return valid JSON');
}

// Only requests that really ask to send something may produce send actions.
export const SEND_INTENT = /\b(send|sends|sending|email|emails|e-mail|mail|message|messages|whatsapp|dm|post|publish|submit|reply|forward|notify|invite|share|contact|tweet)\b/i;

// Pulls the partial value of a JSON string field while the reply is still streaming.
export function partialField(raw, field) {
  const m = new RegExp(`"${field}"\\s*:\\s*"`).exec(raw);
  if (!m) return '';
  const start = m.index + m[0].length;
  let out = '';
  const escapes = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') break;
    if (c === '\\') {
      const n = raw[i + 1];
      if (n === undefined) break;
      if (n === 'u') {
        const hex = raw.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        if (!/^[0-9a-f]{4}$/i.test(hex)) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 5;
        continue;
      }
      out += escapes[n] ?? n;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

const cleanList = (v, max, len) =>
  (Array.isArray(v) ? v : [])
    .map((x) => (typeof x === 'string' ? x.trim().replace(/^step\s*\d+\s*[:.)-]\s*/i, '') : ''))
    .filter(Boolean)
    .slice(0, max)
    .map((x) => x.slice(0, len));

// One call does the whole job: answer, plan, files, send drafts and tool requests.
// onReply receives the growing "reply" text while the model is still streaming.
export async function solve(llm, { text, context = '', toolInfo = null, feedback = '', onReply = null } = {}) {
  const guide = toolInfo?.guide || '';
  const log = toolInfo?.log || '';
  const sendAllowed = SEND_INTENT.test(text);
  const shape = `{"reply":"final answer for the user","plan":["step 1","step 2"],"done":["step 1"],"files":[{"path":"relative/file.md","content":"full text"}]${guide ? ',"tools":[]' : ''}${sendAllowed ? ',"actions":[{"type":"email","to":"...","subject":"...","body":"..."}]' : ''}}`;
  const toolRules = guide
    ? `\n- tools: use real computer/phone tools ONLY when the request needs real files, commands, apps, websites or the phone. Put requests in "tools" using the exact shapes below. Read-only tools run immediately and their results come back to you; all other tools wait for the user's approval. Never claim a tool ran unless its result is listed under "System tool results so far". If the user asks to run a command, open an app/website or touch a file on the PC, you MUST put the tool call in "tools" — you cannot do it yourself. Do one tool round at a time. For writing, planning or answering, "tools" must be [].\n${guide}`
    : '';
  const actionRules = sendAllowed
    ? `\n- actions: the user asked to send something. Put the clean, complete draft in "actions". Email shape: {"type":"email","to":"...","subject":"...","body":"..."}. Message shape: {"type":"message","to":"...","body":"..."}. Never invent email addresses or phone numbers the user did not give; if the recipient is missing, leave "to" empty.`
    : `\n- Do not send anything; do not include actions.`;
  const sections = [`Request: ${text}`];
  if (context) sections.push(`User memory and recent work (use only when relevant; never repeat old work as new work):\n${context}`);
  if (log) sections.push(`System tool results so far (these really ran):\n${log}`);
  if (feedback) sections.push(`Feedback from last attempt (fix this):\n${feedback}`);

  const onDelta = onReply
    ? (full) => {
        const reply = partialField(full, 'reply');
        if (reply) onReply(reply);
      }
    : null;

  const raw = await llm(
    [
      {
        role: 'system',
        content: `[AGENT] You are the user's personal assistant running on their computer. Do the whole request yourself and return ONLY valid JSON:
${shape}
Rules:
- "reply": the final answer shown in chat. Write it in the user's language (Hinglish or English), complete and ready to use. Never use placeholders like [Your Name], [date], [link], [email], TBD or lorem ipsum. If a detail is unknown, write around it naturally or leave it out.
- "plan": 1 to 5 very short steps you actually follow. Same plan on every round. Put finished steps in "done".
- files: create files when the request asks for a file, names a filename (like plan.md), or they genuinely help. Use the exact filename the user gave. Every file must contain the complete final content (not an outline or notes), not just a title. Paths are relative to the workspace. Keep code small and working.
- Finish the ENTIRE request in your reply — never stop after only a plan.${actionRules}${toolRules}`,
      },
      { role: 'user', content: sections.join('\n\n') },
    ],
    { json: true, onDelta }
  );

  const data = parseJson(raw);
  const plan = cleanList(data.plan, 8, 140);
  const done = cleanList(data.done, 8, 140).map((d) => {
    const ref = d.match(/^step\s*(\d+)$/i);
    return ref && plan[Number(ref[1]) - 1] ? plan[Number(ref[1]) - 1] : d;
  });
  return {
    reply: typeof data.reply === 'string' ? data.reply.trim() : '',
    plan,
    done,
    files: Array.isArray(data.files) ? data.files.filter((f) => f && typeof f.path === 'string' && typeof f.content === 'string') : [],
    actions: sendAllowed && Array.isArray(data.actions) ? data.actions.filter((a) => a && (a.type === 'email' || a.type === 'message')) : [],
    tools: Array.isArray(data.tools) ? data.tools.filter((t) => t && typeof t === 'object') : [],
  };
}
