import http from 'node:http';

export function requestJson(baseUrl, pathname, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(pathname, baseUrl);
  const payload = body === undefined ? null : JSON.stringify(body);
  const reqHeaders = { ...headers };
  if (payload !== null && !reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  if (payload !== null) {
    reqHeaders['Content-Length'] = String(Buffer.byteLength(payload));
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export function rawRequestWithHost(port, pathname, hostHeader, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          ...headers,
          Host: hostHeader,
        },
        setHost: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

export function openSseStream(baseUrl, pathname = '/api/events') {
  const url = new URL(pathname, baseUrl);
  const events = [];
  const waiters = [];
  let req = null;
  let closed = false;

  const pushEvent = (ev) => {
    events.push(ev);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(ev)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(ev);
      }
    }
  };

  const ready = new Promise((resolve, reject) => {
    req = http.request(url, { method: 'GET' }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE status ${res.statusCode}`));
        return;
      }
      resolve();
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const rawEvent = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!rawEvent.trim() || rawEvent.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of rawEvent.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice('event:'.length).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice('data:'.length).trim());
            }
          }
          const rawData = dataLines.join('\n');
          let data = rawData;
          try {
            data = JSON.parse(rawData);
          } catch {
            // keep string
          }
          pushEvent({ event: eventName, data });
        }
      });
    });
    req.on('error', (err) => {
      if (!closed) reject(err);
    });
    req.end();
  });

  return {
    ready,
    events,
    waitFor(predicate, timeoutMs = 5000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    close() {
      closed = true;
      if (req) req.destroy();
      for (const w of waiters) clearTimeout(w.timer);
      waiters.length = 0;
    },
  };
}
