import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRouter } from './router.mjs';
import { createStore } from './store.mjs';

export function startApp({ port = 0, dataDir = './data' } = {}) {
  const logPath = dataDir ? path.join(dataDir, 'links.jsonl') : null;
  const store = createStore(logPath);
  const server = http.createServer(createRouter(store));

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        store,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href;
if (isMain) {
  const port = Number(process.env.PORT || 3100);
  const app = await startApp({ port });
  console.log(`TinyLink listening on ${app.baseUrl}`);
}
