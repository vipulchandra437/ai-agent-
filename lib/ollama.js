const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
const CHAT_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS || 180000);
const PREFERRED_MODELS = ['qwen3:4b', 'qwen2.5:3b', 'llama3.2:latest'];

let cachedModel = process.env.OLLAMA_MODEL || '';

async function fetchWithTimeout(url, opts, ms) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`Ollama timed out after ${Math.round(ms / 1000)}s`);
    }
    throw err;
  }
}

// Prefer the strongest small model installed, in PREFERRED_MODELS order.
export function pickFromModels(models = []) {
  const names = models.map((m) => (typeof m === 'string' ? m : m?.name)).filter(Boolean);
  for (const pref of PREFERRED_MODELS) {
    const hit = names.find((n) => n === pref) || names.find((n) => n.startsWith(`${pref.split(':')[0]}:`));
    if (hit) return hit;
  }
  return names[0] || '';
}

export async function pickModel() {
  if (cachedModel) return cachedModel;
  const res = await fetchWithTimeout(`${OLLAMA_URL}/api/tags`, {}, 8000);
  if (!res.ok) throw new Error(`Ollama not reachable (${res.status})`);
  const data = await res.json();
  const model = pickFromModels(data.models || []);
  if (!model) throw new Error('No Ollama model installed. Run: ollama pull qwen3:4b');
  cachedModel = model;
  return cachedModel;
}

// Sends one chat request. With onDelta the reply streams token by token (NDJSON lines from Ollama).
export async function chat(messages, { json = false, maxTokens = 0, onDelta = null } = {}) {
  const model = await pickModel();
  // Qwen3 thinks before answering by default; thinking wastes time and breaks strict JSON prompts.
  const thinking = /qwen3/i.test(model);
  const res = await fetchWithTimeout(
    `${OLLAMA_URL}/api/chat`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        stream: Boolean(onDelta),
        ...(thinking ? { think: false } : {}),
        ...(json ? { format: 'json' } : {}),
        ...(maxTokens ? { options: { num_predict: maxTokens } } : {}),
      }),
    },
    CHAT_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  if (!onDelta) {
    const data = await res.json();
    return data.message?.content || '';
  }
  let full = '';
  const decoder = new TextDecoder();
  let buf = '';
  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let part;
    try {
      part = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (part.error) throw new Error(`Ollama error: ${part.error}`);
    const delta = part.message?.content || '';
    if (delta) {
      full += delta;
      onDelta(full, delta);
    }
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  handleLine(buf + decoder.decode());
  return full;
}
