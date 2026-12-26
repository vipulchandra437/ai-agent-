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

export async function chat(messages, { json = false, maxTokens = 0 } = {}) {
  const model = await pickModel();
  // Qwen3 thinks before answering by default; thinking wastes time and breaks strict JSON prompts.
  const thinking = /^qwen3/i.test(model) || /qwen3/i.test(model);
  const res = await fetchWithTimeout(
    `${OLLAMA_URL}/api/chat`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        ...(thinking ? { think: false } : {}),
        ...(json ? { format: 'json' } : {}),
        ...(maxTokens ? { options: { num_predict: maxTokens } } : {}),
      }),
    },
    CHAT_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.message?.content || '';
}
