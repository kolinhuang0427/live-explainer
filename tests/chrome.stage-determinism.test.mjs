import { describe, it, after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAMPLES, SCENE_TYPES } from '../plugin/lib/gate/schema.mjs';
import { createGate } from '../plugin/lib/gate/index.mjs';
import { createVoice } from '../plugin/lib/voice/index.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLAYER_DIR = path.join(ROOT, 'plugin', 'player');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startStaticPlayerServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'stage.html';
      const target = path.resolve(PLAYER_DIR, rel);
      if (target !== PLAYER_DIR && !target.startsWith(PLAYER_DIR + path.sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const data = await fs.readFile(target);
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('chrome stage determinism across all 10 scene types', () => {
  let server;
  let stageUrl;
  let chrome;
  let tempDir;
  let records = [];

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-det-'));
    const repoDir = path.join(tempDir, 'repo');
    const audioDir = path.join(tempDir, 'audio');
    const cacheDir = path.join(tempDir, 'cache');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.mkdir(audioDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });

    // Write fixture files matching EXAMPLES' paths if referenced
    await fs.writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'sample', version: '1.0.0', type: 'module' }, null, 2) + '\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'server.mjs'),
      Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'router.mjs'),
      Array.from({ length: 40 }, (_, i) => `export function route${i + 1}() { return ${i + 1}; }`).join('\n') + '\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'store.mjs'),
      'export const store = new Map();\n',
      'utf8'
    );

    const voice = await createVoice({ engine: 'none', cacheDir, homeDir: tempDir });
    const film = {
      id: 'det-film',
      title: 'Determinism Test Film',
      root: repoDir,
      outline: [{ id: 'ch1', title: 'Chapter One' }],
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout: { mode: 'static', async check() { return { issues: [] }; } },
      fs: fsSync,
    });

    for (const type of SCENE_TYPES) {
      const example = structuredClone(EXAMPLES[type]);
      example.chapter = 'ch1';
      // Ensure any file paths in code/filetree/diagram examples point to our fixture files
      if (type === 'code' && example.source) {
        example.source.file = 'src/server.mjs';
        example.source.start = 1;
        example.source.end = 10;
        example.beats = example.beats.map((b) => ({
          ...b,
          focus: Array.isArray(b.focus) ? [1, 5] : 'all',
          say: 'The server module exports numbered lines for deterministic stage testing.',
        }));
      }
      if (type === 'filetree') {
        example.entries = [
          { path: 'package.json', note: 'manifest' },
          { path: 'src/server.mjs', note: 'HTTP server' },
          { path: 'src/router.mjs', note: 'Request router' },
        ];
        example.beats = [
          { say: 'The repository starts at the package manifest and source folder.', focus: ['package.json'] },
          { say: 'Server and router modules live together under source.', focus: ['src/server.mjs', 'src/router.mjs'] },
        ];
      }
      if (type === 'diagram') {
        example.nodes = example.nodes.map((n) => {
          const copy = { ...n };
          if (copy.file) copy.file = 'src/server.mjs';
          return copy;
        });
      }

      const res = await gate.checkScene(example, { id: `det-${type}`, rev: 1, audioDir });
      assert.equal(res.ok, true, `Example scene ${type} failed gate: ${JSON.stringify(res.errors)}`);
      records.push(res.record);
    }

    const srv = await startStaticPlayerServer();
    server = srv.server;
    stageUrl = `http://127.0.0.1:${srv.port}/stage.html?captions=1`;

    chrome = await launchChrome({ width: 1920, height: 1080 });
    await chrome.navigate(stageUrl, { waitForLoad: true });
    const ready = await chrome.evaluate(
      `(async () => {
        const deadline = performance.now() + 10000;
        while (!window.__lx) {
          if (performance.now() > deadline) return false;
          await new Promise((r) => setTimeout(r, 20));
        }
        if (window.__lx.readyPromise && typeof window.__lx.readyPromise.then === 'function') {
          await window.__lx.readyPromise;
        } else if (window.__lx.ready && typeof window.__lx.ready.then === 'function') {
          await window.__lx.ready;
        } else {
          while (!window.__lx.ready) {
            if (performance.now() > deadline) return false;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        return Boolean(window.__lx.ready);
      })()`
    );
    assert.equal(ready, true, 'stage.html should expose window.__lx.ready');
  });

  after(async () => {
    const dirsToCheck = [];
    if (chrome?.userDataDir) dirsToCheck.push(chrome.userDataDir);
    if (tempDir) dirsToCheck.push(tempDir);
    if (chrome) await chrome.close().catch(() => {});
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (dirsToCheck.length > 0) {
      assertNoLeakedProcessesAndDirs({
        patterns: dirsToCheck,
        tempDirs: dirsToCheck,
      });
    }
  });

  it('produces identical computed styles and screenshot hashes for seek(a) after seek(b) vs fresh seek(a)', async () => {
    for (const rec of records) {
      const beats = rec.timing.beats || [];
      const a = beats[0]?.endMs ?? Math.round(rec.timing.durationMs * 0.45);
      const b = beats.length > 1
        ? beats[beats.length - 1].endMs
        : Math.max(0, Math.round((beats[0]?.startMs ?? 0) + 350));

      // Fresh load -> seek(a)
      await chrome.evaluate(
        `(async () => {
          await window.__lx.load(${JSON.stringify(rec)});
          window.__lx.seek(${a});
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`
      );
      const stylesFresh = await chrome.evaluate(`(() => {
        return [...document.querySelectorAll('[data-lx-check]')].map((el) => {
          const cs = getComputedStyle(el);
          return [el.dataset.lxPath || '', cs.opacity, cs.transform, cs.color, cs.backgroundColor, cs.fontSize];
        });
      })()`);
      const hashFresh = sha256(await chrome.screenshot({ format: 'png' }));

      // Seek to b, then back to a
      await chrome.evaluate(
        `(async () => {
          window.__lx.seek(${b});
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          window.__lx.seek(${a});
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`
      );
      const stylesAfterJump = await chrome.evaluate(`(() => {
        return [...document.querySelectorAll('[data-lx-check]')].map((el) => {
          const cs = getComputedStyle(el);
          return [el.dataset.lxPath || '', cs.opacity, cs.transform, cs.color, cs.backgroundColor, cs.fontSize];
        });
      })()`);
      const hashAfterJump = sha256(await chrome.screenshot({ format: 'png' }));

      assert.deepEqual(
        stylesAfterJump,
        stylesFresh,
        `Computed styles differed for ${rec.type} after seek(${b}) -> seek(${a})`
      );
      assert.equal(
        hashAfterJump,
        hashFresh,
        `Screenshot hash differed for ${rec.type} after seek(${b}) -> seek(${a})`
      );

      // Second fresh load -> seek(a)
      await chrome.evaluate(
        `(async () => {
          await window.__lx.load(${JSON.stringify(rec)});
          window.__lx.seek(${a});
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`
      );
      const hashSecondLoad = sha256(await chrome.screenshot({ format: 'png' }));
      assert.equal(
        hashSecondLoad,
        hashFresh,
        `Screenshot hash differed on second fresh load for ${rec.type}`
      );
    }
  });
});
