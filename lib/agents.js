function parseJson(text) {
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

const BUCKETS = new Set(['self', 'outside', 'yours']);

function extractTasks(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['tasks', 'task', 'subtasks', 'items', 'steps', 'list']) {
    if (Array.isArray(data[key])) return data[key];
  }
  const values = Object.values(data);
  if (values.length && values.every((v) => v && typeof v === 'object' && !Array.isArray(v))) return values;
  return [];
}

function taskTitle(t, i) {
  if (typeof t === 'string') return t.trim().slice(0, 200);
  return String(t?.title ?? t?.task ?? t?.name ?? t?.description ?? '').trim().slice(0, 200) || `Task ${i + 1}`;
}

const DEFAULT_MINUTES = { self: 20, outside: 10, yours: 15 };

function taskMinutes(t, bucket) {
  const raw = typeof t === 'string' ? undefined : t?.minutes ?? t?.estMinutes ?? t?.time_minutes ?? t?.duration_minutes ?? t?.estimate;
  const n = Math.round(Number(raw));
  if (Number.isFinite(n) && n > 0) return Math.min(480, Math.max(5, n));
  return DEFAULT_MINUTES[bucket] || 20;
}

// Small models often mark "write/save a file" as outside; only real send intent stays outside.
const SEND_INTENT = /\b(send|sends|sending|email|emails|e-mail|mail|message|messages|whatsapp|dm|post|publish|submit|reply|forward|notify|invite|share|contact|tweet)\b/i;

export async function classify(llm, workText, context = '') {
  const contextBlock = context
    ? `\n\nUser memory and recent work (use ONLY to resolve references like "it", "that file" or "the last one"; do not repeat old work as new tasks):\n${context}`
    : '';
  const raw = await llm([
    {
      role: 'system',
      content: `[CLASSIFIER] You split the user's work list into short subtasks and put each into exactly one bucket:
- "self": the assistant can do it fully internally (research, writing, planning, schedules, coding, creating or saving files, analysis).
- "outside": the task itself is to SEND something to a real recipient or the outside world right now (email, message, post, submit). The user approves before anything goes out.
- "yours": the work cannot start without the user's decision, permission or private information first (e.g. "choose between options", "confirm the budget with me", "delete old files?").
Rules:
- Extract only work the user actually asked for. Do not invent extra steps, bookings, recipients or people.
- Saving, writing, creating or drafting a file, note, plan or schedule is ALWAYS "self", even if the user says "save it as note.md".
- Creating content AND saving it to a file is ONE task, not two (e.g. "Plan my week and save it as plan.md" → one self task).
- Use "outside" only when the user asks to send/email/message/post something to someone.
- Ordinary tasks like making a schedule, plan or list are "self".
- Keep each title close to the user's wording. Return 1 to 5 tasks.
- "minutes": realistic whole number of minutes a person would need to do that task by hand (5 to 480).
Return ONLY valid JSON in this shape: {"tasks":[{"title":"...","bucket":"self"|"outside"|"yours","minutes":15}]}${contextBlock}`,
    },
    { role: 'user', content: workText },
  ], { json: true });
  const data = parseJson(raw);
  const tasks = extractTasks(data)
    .map((t, i) => {
      const rawBucket = typeof t === 'string' ? '' : t?.bucket ?? t?.type ?? t?.category ?? '';
      const bucket = String(rawBucket).trim().toLowerCase();
      const title = taskTitle(t, i);
      let safeBucket = BUCKETS.has(bucket) ? bucket : 'self';
      if (safeBucket === 'outside' && !SEND_INTENT.test(title)) safeBucket = 'self';
      return { title, bucket: safeBucket, estMinutes: taskMinutes(t, safeBucket) };
    })
    .filter((t) => t.title)
    .slice(0, 5);
  if (!tasks.length) throw new Error('Classifier returned no tasks');
  return tasks;
}

// JSON + a token cap keep small models from rambling in plain text (Qwen3 with think:false can still "think out loud").
export async function research(llm, task) {
  const raw = await llm(
    [
      {
        role: 'system',
        content: `[RESEARCHER] Return ONLY valid JSON: {"notes":["short concrete point","..."]}. Give 2 to 4 short, concrete points that directly help complete this exact task. No generic advice, no placeholders.`,
      },
      { role: 'user', content: `Task: ${task.title}` },
    ],
    { json: true, maxTokens: 300 }
  );
  let data;
  try {
    data = parseJson(raw);
  } catch {
    return String(raw || '').trim().slice(0, 1200);
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.notes) ? data.notes : [data?.notes ?? data?.content ?? ''];
  const notes = list
    .filter((x) => typeof x === 'string' && x.trim())
    .slice(0, 6)
    .map((x) => `- ${x.trim()}`);
  return (notes.length ? notes.join('\n') : String(raw || '').trim()).slice(0, 2000);
}

const cleanList = (v, max, len) =>
  (Array.isArray(v) ? v : [])
    .map((x) => (typeof x === 'string' ? x.trim().replace(/^step\s*\d+\s*[:.)-]\s*/i, '') : ''))
    .filter(Boolean)
    .slice(0, max)
    .map((x) => x.slice(0, len));

export async function work(llm, task, researchNotes, feedback = '', toolInfo = null, context = '') {
  const guide = toolInfo?.guide || '';
  const log = toolInfo?.log || '';
  const shape = `{"plan":["step 1","step 2"],"done":["step 1"],"content":"result text so far or final result","files":[{"path":"relative/file.md","content":"..."}],"actions":[{"type":"email","to":"...","subject":"...","body":"..."}]${guide ? ',"tools":[]' : ''}}`;
  const toolRules = guide
    ? `\n- tools: use real computer/phone tools ONLY when the task asks for real files, commands, apps, websites or the phone. Put requests in "tools" using the exact shapes below. Read-only tools run immediately and their results come back to you; all other tools wait for the user's approval. Never claim a tool ran unless its result is listed under "System tool results". If the task is just writing, planning or research, "tools" must be [].\n${guide}`
    : '';
  const planRules = `\n- Work in steps: first split the task into 1 to 5 short steps in "plan" (same plan on every round). Put finished steps in "done". If tools are needed, do ONE tool round at a time and wait for results. If no tools are needed, finish the ENTIRE task in this single reply with complete content/files/actions — never stop after only planning.`;
  const contextBlock = context ? `\n\nUser memory and recent work (use only when relevant to this task):\n${context}` : '';
  const raw = await llm([
    {
      role: 'system',
      content: `[WORKER] Do the task and return ONLY valid JSON:
${shape}
Rules:
- Write the final, complete, usable result directly. Never use placeholders like [Your Name], [date], [link], [email], TBD or lorem ipsum. If a detail is unknown, write around it naturally or leave it out.
- files: create files when the task asks for a file, mentions a filename (like plan.md), or they genuinely help. If the task names a filename, use that exact path. Every file must contain the complete final content (not an outline or notes), not just a title. Paths are relative, inside the task workspace. Keep code small and working.
- actions: ONLY when the task explicitly asks to send an email or message to someone. Write a clean, complete professional draft with the full body. Message shape: {"type":"message","to":"...","body":"..."}.
- Never invent email addresses or phone numbers the user did not give; if the recipient is missing, leave "to" empty.
- For internal work (writing, planning, schedules, notes, coding), "actions" must be [].${planRules}${toolRules}`,
    },
    {
      role: 'user',
      content: `Task: ${task.title}${task.bucket === 'outside' ? '\n\nThis task goes outside: put the final email/message draft in actions.' : ''}\n\nResearch notes:\n${researchNotes}${log ? `\n\nSystem tool results so far (these really ran):\n${log}` : ''}${contextBlock}${feedback ? `\n\nTester feedback from last attempt (fix this):\n${feedback}` : ''}`,
    },
  ], { json: true });
  const data = parseJson(raw);
  const plan = cleanList(data.plan, 8, 140);
  const doneList = cleanList(data.done, 8, 140).map((d) => {
    const ref = d.match(/^step\s*(\d+)$/i);
    return ref && plan[Number(ref[1]) - 1] ? plan[Number(ref[1]) - 1] : d;
  });
  return {
    plan,
    done: doneList,
    content: typeof data.content === 'string' ? data.content : '',
    files: Array.isArray(data.files) ? data.files.filter(f => f && typeof f.path === 'string' && typeof f.content === 'string') : [],
    actions: Array.isArray(data.actions) ? data.actions.filter(a => a && (a.type === 'email' || a.type === 'message')) : [],
    tools: Array.isArray(data.tools) ? data.tools.filter((t) => t && typeof t === 'object') : [],
  };
}

export async function test(llm, task, researchNotes, output, files) {
  const raw = await llm([
    {
      role: 'system',
      content: `[TESTER] Verify the work against the task. Check correctness, completeness, quality and that there are no placeholders. Return ONLY valid JSON: {"pass":true|false,"feedback":"short reason or what to fix"}
Fail (pass:false) if: the result is empty, only an outline/notes, or off-topic; it still contains placeholders like [Your Name], [date], [link], [Company], TBD; the task asks to save/create/write a file but Files is none or a file is empty/title-only; the task names a file (like plan.md) but Files does not contain that exact filename; or an email/message draft has no real body.
Keep feedback short and specific so the worker can fix it in one try.`,
    },
    {
      role: 'user',
      content: `Task: ${task.title}\n\nResearch notes:\n${researchNotes}\n\nWork result:\n${output.content}\n\nFiles: ${files.map(f => f.path).join(', ') || 'none'}\nActions: ${output.actions.map(a => `${a.type} to ${a.to || '?'}`).join(', ') || 'none'}`,
    },
  ], { json: true });
  const data = parseJson(raw);
  return { pass: data.pass === true, feedback: String(data.feedback || '') };
}
