import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_ITEMS = 100;
const MAX_CHARS = 500;

// Explicit "remember ..." commands are saved without calling the LLM.
export function parseRemember(text) {
  const m = String(text || '').match(/^\s*(?:remember|yaad\s+rakho|yaad\s+rkho|note\s+this)\b[\s:,-]*(.+)$/i);
  const content = m?.[1]?.trim().replace(/\s+/g, ' ');
  return content && content.length >= 2 ? content.slice(0, MAX_CHARS) : null;
}

export class Memory {
  constructor(file = null) {
    this.file = file;
    this.items = [];
    if (file && fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(data)) this.items = data.filter((m) => m && m.id && m.text);
      } catch {
        // corrupt file: start fresh
      }
    }
  }

  list() {
    return [...this.items].sort((a, b) => b.createdAt - a.createdAt);
  }

  add(text) {
    const clean = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_CHARS);
    if (!clean) throw new Error('Memory text is required');
    const existing = this.items.find((m) => m.text.toLowerCase() === clean.toLowerCase());
    if (existing) return existing;
    const item = { id: `mem_${crypto.randomUUID().slice(0, 8)}`, text: clean, createdAt: Date.now() };
    this.items.push(item);
    if (this.items.length > MAX_ITEMS) this.items.splice(0, this.items.length - MAX_ITEMS);
    this._flush();
    return item;
  }

  remove(id) {
    const i = this.items.findIndex((m) => m.id === id);
    if (i === -1) return false;
    this.items.splice(i, 1);
    this._flush();
    return true;
  }

  promptText(limit = 20) {
    return this.list()
      .slice(0, limit)
      .map((m) => `- ${m.text}`)
      .join('\n');
  }

  _flush() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.items, null, 2));
  }
}
