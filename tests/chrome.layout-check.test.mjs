import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLayoutChecker } from '../plugin/lib/chrome/layout-check.mjs';
import { createGate } from '../plugin/lib/gate/index.mjs';
import { createVoice } from '../plugin/lib/voice/index.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLAYER_DIR = path.join(ROOT, 'plugin', 'player');
const DEMO_FILM_PATH = path.join(ROOT, 'plugin', 'demo', 'film.json');
const DEMO_REPO_DIR = path.join(ROOT, 'plugin', 'demo', 'sample-repo');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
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
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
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

describe('chrome layout checker', () => {
  let server;
  let stageUrl;
  let checker;
  let tempDir;
  const seenTempDirs = new Set();

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-layout-test-'));
    seenTempDirs.add(tempDir);
    const srv = await startStaticPlayerServer();
    server = srv.server;
    stageUrl = `http://127.0.0.1:${srv.port}/stage.html?captions=1`;
    checker = createLayoutChecker({
      stageUrl,
      onResourcesChange: (res) => {
        for (const d of res.tempDirs) seenTempDirs.add(d);
      },
    });
    assert.equal(checker.mode, 'chrome');
  });

  after(async () => {
    if (checker) await checker.close().catch(() => {});
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    const dirs = [...seenTempDirs];
    assertNoLeakedProcessesAndDirs({
      patterns: dirs,
      tempDirs: dirs,
    });
  });

  it('passes all scenes of the demo film with zero layout issues', async () => {
    const rawDemo = JSON.parse(await fs.readFile(DEMO_FILM_PATH, 'utf8'));
    const audioDir = path.join(tempDir, 'audio');
    const cacheDir = path.join(tempDir, 'cache');
    await fs.mkdir(audioDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });

    const voice = await createVoice({ engine: 'fake', cacheDir, homeDir: tempDir });
    const film = {
      id: 'demo-layout',
      title: rawDemo.title,
      root: DEMO_REPO_DIR,
      outline: rawDemo.outline,
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout: checker,
      fs: fsSync,
    });

    try {
      for (let i = 0; i < rawDemo.scenes.length; i++) {
        const res = await gate.checkScene(rawDemo.scenes[i], {
          id: rawDemo.scenes[i].id || `s${i + 1}`,
          rev: 1,
          audioDir,
        });
        assert.equal(
          res.ok,
          true,
          `Demo scene ${i + 1} (${rawDemo.scenes[i].type}) failed gate: ${JSON.stringify(res.errors)}`
        );
        film.scenes.push(res.record);
      }
    } finally {
      await voice.close();
    }
  });

  it('catches deliberately overlong text with the matching spec path', async () => {
    const overlongRecord = {
      id: 'bad-text',
      rev: 1,
      chapter: 'ch1',
      type: 'title',
      meta: { filmTitle: 'Test', chapterTitle: 'Intro' },
      spec: {
        title: 'Word '.repeat(120).trim(),
        subtitle: 'Normal subtitle',
        beats: [{ say: 'This title intentionally overflows its safe-area container.' }],
      },
      timing: {
        durationMs: 4000,
        beats: [{ startMs: 300, endMs: 3500, caption: 'This title intentionally overflows its safe-area container.' }],
      },
      audioUrl: null,
    };

    const res = await checker.check(overlongRecord);
    assert.ok(res.issues.length > 0, 'Expected layout issue for overlong title text');
    const titleIssue = res.issues.find((i) => i.path === '/title');
    assert.ok(titleIssue, `Expected /title issue, got: ${JSON.stringify(res.issues)}`);
    assert.ok(
      ['overflow', 'offstage', 'clipped'].includes(titleIssue.code),
      `Unexpected issue code: ${titleIssue.code}`
    );
  });

  it('catches a deliberately overlong code line with the matching spec path', async () => {
    const overlongCodeRecord = {
      id: 'bad-code',
      rev: 1,
      chapter: 'ch1',
      type: 'code',
      meta: { filmTitle: 'Test', chapterTitle: 'Code' },
      spec: {
        title: 'Overlong code test',
        snippet: {
          language: 'javascript',
          text: 'const veryLongIdentifier = "' + 'X'.repeat(180) + '";\nreturn veryLongIdentifier;',
        },
        beats: [{ say: 'This code snippet contains an overly long single line.', focus: 'all' }],
      },
      timing: {
        durationMs: 4000,
        beats: [{ startMs: 300, endMs: 3500, caption: 'This code snippet contains an overly long single line.' }],
      },
      audioUrl: null,
    };

    const res = await checker.check(overlongCodeRecord);
    assert.ok(res.issues.length > 0, 'Expected layout issue for overlong code line');
    const codeIssue = res.issues.find((i) => i.path.startsWith('/snippet'));
    assert.ok(codeIssue, `Expected /snippet* issue, got: ${JSON.stringify(res.issues)}`);
  });

  it('measures layout at every caption chunk timestamp from stage getSampleTimes() (A10)', async () => {
    const multiChunkSay =
      'First caption chunk describes how incoming HTTP requests enter the tiny zero-dependency router, ' +
      'and the second caption chunk explains how the store validates URLs before appending JSON lines to disk.';
    const multiChunkRecord = {
      id: 'multi-chunk-caption',
      rev: 1,
      chapter: 'ch1',
      type: 'title',
      meta: { filmTitle: 'Test', chapterTitle: 'Intro' },
      spec: {
        title: 'Caption Chunk Sampling',
        subtitle: 'Ensures every caption chunk midpoint is checked',
        beats: [{ say: multiChunkSay }],
      },
      timing: {
        durationMs: 7000,
        beats: [{ startMs: 300, endMs: 6500, caption: multiChunkSay }],
      },
      audioUrl: null,
    };

    const res = await checker.check(multiChunkRecord);
    assert.deepEqual(res.issues, [], `Expected 0 issues for valid multi-chunk caption scene: ${JSON.stringify(res.issues)}`);
  });
});
