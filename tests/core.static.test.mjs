import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTempDir } from './helpers/temp-home.mjs';
import { createStaticHandler } from '../plugin/lib/static.mjs';

function startTestStaticServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rawPath = (req.url || '/').split('?')[0];
      if (!handler(req, res, rawPath)) {
        res.statusCode = 404;
        res.end('nope');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('core static file handler', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('serves allowed files, blocks traversal and symlink escapes, supports Range', async () => {
    const root = createTempDir('lx-static-');
    const outside = createTempDir('lx-outside-');
    cleanups.push(async () => root.cleanup(), async () => outside.cleanup());

    const playerDir = path.join(root.dir, 'player');
    const audioDir = path.join(root.dir, 'audio');
    const exportDir = path.join(root.dir, 'export');
    fs.mkdirSync(playerDir, { recursive: true });
    fs.mkdirSync(audioDir, { recursive: true });
    fs.mkdirSync(exportDir, { recursive: true });

    fs.writeFileSync(path.join(playerDir, 'index.html'), '<html><head></head><body>ok</body></html>');
    fs.writeFileSync(path.join(audioDir, 'clip.wav'), '0123456789abcdef');
    fs.writeFileSync(path.join(outside.dir, 'secret.txt'), 'TOP_SECRET');
    fs.symlinkSync(path.join(outside.dir, 'secret.txt'), path.join(playerDir, 'leak.txt'));

    const handler = createStaticHandler({
      playerDir,
      audioDir,
      exportDir,
      transformIndexHtml: (html) => html.replace('</head>', '<meta name="lx-viewer-token" content="tok123"></head>'),
    });

    const { server, baseUrl } = await startTestStaticServer(handler);
    cleanups.push(() => new Promise((r) => server.close(r)));

    // 1. Index HTML transform
    const rIdx = await fetch(`${baseUrl}/`);
    assert.equal(rIdx.status, 200);
    const idxText = await rIdx.text();
    assert.ok(idxText.includes('<meta name="lx-viewer-token" content="tok123">'));

    // 2. Media Range request
    const rRange = await fetch(`${baseUrl}/media/clip.wav`, {
      headers: { Range: 'bytes=2-5' },
    });
    assert.equal(rRange.status, 206);
    assert.equal(rRange.headers.get('content-range'), 'bytes 2-5/16');
    assert.equal(await rRange.text(), '2345');

    // 3. Path traversal (raw http.request so URL parser doesn't pre-normalize %2e%2e)
    const { port } = server.address();
    const travStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/%2e%2e/outside/secret.txt', method: 'GET' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(travStatus, 403);

    // 4. Symlink escape
    const rSym = await fetch(`${baseUrl}/leak.txt`);
    assert.equal(rSym.status, 403);
    assert.ok(!(await rSym.text()).includes('TOP_SECRET'));
  });
});
