import fs from 'node:fs';
import path from 'node:path';

export class Store {
  constructor(file = null) {
    this.file = file;
    this.jobs = new Map();
    if (file && fs.existsSync(file)) {
      try {
        for (const job of JSON.parse(fs.readFileSync(file, 'utf8'))) this.jobs.set(job.id, job);
      } catch {
        // corrupt file: start fresh
      }
    }
  }

  list() {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id) {
    return this.jobs.get(id);
  }

  _flush() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify([...this.jobs.values()], null, 2));
  }

  put(job) {
    this.jobs.set(job.id, job);
    this._flush();
    return job;
  }

  remove(id) {
    const existed = this.jobs.delete(id);
    if (existed) this._flush();
    return existed;
  }
}
