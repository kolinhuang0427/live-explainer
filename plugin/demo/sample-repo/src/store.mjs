import fs from 'node:fs';
import path from 'node:path';
import { makeCode } from './hash.mjs';

export function createStore(logPath) {
  const byCode = new Map();
  const byUrl = new Map();

  if (logPath && fs.existsSync(logPath)) {
    const raw = fs.readFileSync(logPath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      byCode.set(entry.code, { url: entry.url, hits: 0 });
      byUrl.set(entry.url, entry.code);
    }
  }

  function save(url) {
    const existing = byUrl.get(url);
    if (existing) {
      return { code: existing, url, created: false };
    }
    let attempt = 0;
    let code = makeCode(url, attempt);
    while (byCode.has(code)) {
      attempt++;
      code = makeCode(url, attempt);
    }
    byCode.set(code, { url, hits: 0 });
    byUrl.set(url, code);
    if (logPath) {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${JSON.stringify({ code, url })}\n`);
    }
    return { code, url, created: true };
  }

  function resolve(code) {
    const record = byCode.get(code);
    if (!record) return null;
    record.hits += 1;
    return record.url;
  }

  function stats(code) {
    const record = byCode.get(code);
    return record ? { code, url: record.url, hits: record.hits } : null;
  }

  return { save, resolve, stats, size: () => byCode.size };
}
