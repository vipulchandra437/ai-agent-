const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
const CHAT_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS || 180000);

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

export async function pickModel() {
  if (cachedModel) return cachedModel;
  const res = await fetchWithTimeout(`${OLLAMA_URL}/api/tags`, {}, 8000);
  if (!res.ok) throw new Error(`Ollama not reachable (${res.status})`);
  const data = await res.json();
  const models = data.models || [];
  if (!models.length) throw new Error('No Ollama model installed. Run: ollama pull llama3.2');
  cachedModel = models[0].name;
  return cachedModel;
}

export async function chat(messages, { json = false } = {}) {
  const model = await pickModel();
  const res = await fetchWithTimeout(
    `${OLLAMA_URL}/api/chat`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: false, ...(json ? { format: 'json' } : {}) }),
    },
    CHAT_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.message?.content || '';
}
