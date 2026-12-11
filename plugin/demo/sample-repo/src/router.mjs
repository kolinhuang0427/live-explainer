import { normalizeUrl } from './hash.mjs';

export const MAX_BODY_BYTES = 1024 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

export function createRouter(store) {
  return async function route(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'POST' && url.pathname === '/shorten') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      const clean = normalizeUrl(body?.url);
      if (!clean) {
        return sendJson(res, 400, { error: 'Valid http/https url required' });
      }
      const saved = store.save(clean);
      return sendJson(res, saved.created ? 201 : 200, saved);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/stats/')) {
      const code = url.pathname.slice('/stats/'.length);
      const info = store.stats(code);
      if (!info) return sendJson(res, 404, { error: 'Code not found' });
      return sendJson(res, 200, info);
    }

    if (req.method === 'GET' && /^\/[A-Za-z0-9_-]{7}$/.test(url.pathname)) {
      const target = store.resolve(url.pathname.slice(1));
      if (!target) return sendJson(res, 404, { error: 'Code not found' });
      res.writeHead(302, { Location: target });
      return res.end();
    }

    return sendJson(res, 404, { error: 'Not found' });
  };
}
