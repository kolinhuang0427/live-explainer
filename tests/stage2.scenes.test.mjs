import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { layoutGraph } from '../plugin/player/stage/lib/graph-layout.js';
import { createLayoutChecker } from '../plugin/lib/chrome/layout-check.mjs';
import { findChromeSync } from '../plugin/lib/chrome/find.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function assertPathGone(targetPath) {
  await assert.rejects(fs.stat(targetPath), { code: 'ENOENT' });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYER_DIR = path.resolve(__dirname, '../plugin/player');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function startPlayerServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'stage.html' : urlPath.replace(/^\/+/, '');
      const full = path.resolve(PLAYER_DIR, rel);
      if (!full.startsWith(PLAYER_DIR + path.sep) && full !== PLAYER_DIR) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await fs.readFile(full);
      const ext = path.extname(full);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/stage.html?captions=1`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeTiming(beats) {
  let cursor = 300;
  const timed = beats.map((b) => {
    const startMs = cursor;
    const endMs = cursor + 2400;
    cursor = endMs + 220;
    return { startMs, endMs, caption: b.say };
  });
  return { durationMs: cursor + 500, beats: timed };
}

const chromeInfo = findChromeSync();

test('stage2 scenes: layout check passes with 0 issues across all 4 scene types & max limits', async (t) => {
  if (!chromeInfo.found) {
    t.skip('Chrome binary not found');
    return;
  }

  const server = await startPlayerServer();
  const checker = createLayoutChecker({ stageUrl: server.url });

  try {
    // 1. Code: max 24 lines x 92 columns with notes
    const line92 = 'const longIdentifierValue = computeSomethingUseful(firstArgument, secondArg, thirdArg, 42);';
    assert.ok(line92.length <= 92);
    const max24Lines = Array.from({ length: 24 }, (_, i) => {
      const prefix = `// line ${String(i + 1).padStart(2, '0')} `;
      return (prefix + line92).slice(0, 92);
    }).join('\n');

    const codeMaxRecord = {
      id: 's01-code-max',
      rev: 1,
      chapter: 'ch1',
      type: 'code',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Code Walkthrough' },
      spec: {
        title: 'src/router.js:10-33',
        source: { file: 'src/router.js', start: 10, end: 33, language: 'js', text: max24Lines },
        beats: [
          { say: 'First we validate the incoming request lines at the top.', focus: [10, 16], note: 'Validates headers and parses route parameters safely.' },
          { say: 'Then we dispatch through the handler pipeline near the end.', focus: [24, 33], note: 'Returns JSON response with strict headers.' },
        ],
      },
      timing: makeTiming([
        { say: 'First we validate the incoming request lines at the top.' },
        { say: 'Then we dispatch through the handler pipeline near the end.' },
      ]),
      audioUrl: null,
    };

    const codeMaxRes = await checker.check(codeMaxRecord);
    assert.deepEqual(codeMaxRes.issues, [], `code max issues: ${JSON.stringify(codeMaxRes.issues)}`);

    // 2. Code snippet with illustrative badge
    const codeSnippetRecord = {
      id: 's02-code-snippet',
      rev: 1,
      chapter: 'ch1',
      type: 'code',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Snippet' },
      spec: {
        snippet: {
          language: 'python',
          text: 'def shorten(url: str) -> str:\n    digest = sha256(url.encode())\n    return digest.hexdigest()[:7]',
        },
        beats: [
          { say: 'Here is how a compact hash function shortens URLs.', focus: 'all', note: 'Illustrative example of the hashing logic.' },
        ],
      },
      timing: makeTiming([{ say: 'Here is how a compact hash function shortens URLs.' }]),
      audioUrl: null,
    };
    const snippetRes = await checker.check(codeSnippetRecord);
    assert.deepEqual(snippetRes.issues, [], `code snippet issues: ${JSON.stringify(snippetRes.issues)}`);

    // 3. Filetree: max 14 entries with notes
    const entries14 = [
      { path: 'plugin/SKILL.md', note: 'Agent entry instructions' },
      { path: 'plugin/scripts/live-explainer', note: 'Executable CLI entrypoint' },
      { path: 'plugin/lib/cli.mjs', note: 'Argument parser and dispatcher' },
      { path: 'plugin/lib/daemon.mjs', note: 'Background HTTP and SSE daemon' },
      { path: 'plugin/lib/server.mjs', note: 'Strict localhost API server' },
      { path: 'plugin/lib/gate/index.mjs', note: 'Five-stage quality gate' },
      { path: 'plugin/lib/gate/schema.mjs', note: 'Schema rules and examples' },
      { path: 'plugin/lib/gate/grounding.mjs', note: 'Realpath and source checks' },
      { path: 'plugin/lib/voice/index.mjs', note: 'TTS engine orchestration' },
      { path: 'plugin/lib/chrome/layout-check.mjs', note: 'Headless layout validation' },
      { path: 'plugin/lib/chrome/export.mjs', note: 'Frame-by-frame MP4 exporter' },
      { path: 'plugin/player/index.html', note: 'Live progressive player UI' },
      { path: 'plugin/player/stage/runtime.js', note: 'Pure time-driven stage runtime' },
      { path: 'plugin/demo/film.json', note: 'Worked demo film script' },
    ];
    const filetreeRecord = {
      id: 's03-filetree',
      rev: 1,
      chapter: 'ch1',
      type: 'filetree',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Project Layout' },
      spec: {
        label: 'Plugin Architecture Tree',
        entries: entries14,
        beats: [
          { say: 'The CLI and daemon live under plugin lib.', focus: ['plugin/scripts/live-explainer', 'plugin/lib/cli.mjs', 'plugin/lib/daemon.mjs'] },
          { say: 'Quality gate and layout validation protect every scene.', focus: ['plugin/lib/gate/index.mjs', 'plugin/lib/chrome/layout-check.mjs'] },
          { say: 'The browser player and stage render everything deterministically.', focus: 'all' },
        ],
      },
      timing: makeTiming([
        { say: 'The CLI and daemon live under plugin lib.' },
        { say: 'Quality gate and layout validation protect every scene.' },
        { say: 'The browser player and stage render everything deterministically.' },
      ]),
      audioUrl: null,
    };
    const filetreeRes = await checker.check(filetreeRecord);
    assert.deepEqual(filetreeRes.issues, [], `filetree issues: ${JSON.stringify(filetreeRes.issues)}`);

    // 3b. Filetree: 14 deeply nested entries (20+ rows across 6 nested dirs) + 60-char notes + trailing-slash folder focus
    const note60 = 'Validates paths, renders tree glyphs, and checks layout ok.';
    assert.ok(note60.length <= 60);
    const deepEntries14 = [
      { path: 'src/', note: note60 },
      { path: 'src/core/cli/parser.mjs', note: note60 },
      { path: 'src/core/daemon/lifecycle.mjs', note: note60 },
      { path: 'src/core/http/server.mjs', note: note60 },
      { path: 'src/gate/rules/schema.mjs', note: note60 },
      { path: 'src/gate/rules/text.mjs', note: note60 },
      { path: 'src/gate/ground/realpath.mjs', note: note60 },
      { path: 'src/voice/engines/say.mjs', note: note60 },
      { path: 'src/voice/engines/kokoro.mjs', note: note60 },
      { path: 'src/chrome/cdp/client.mjs', note: note60 },
      { path: 'src/chrome/export/pipeline.mjs', note: note60 },
      { path: 'src/player/stage/runtime.js', note: note60 },
      { path: 'src/player/stage/measure.js', note: note60 },
      { path: 'src/demo/repo/index.mjs', note: note60 },
    ];
    const deepFiletreeRecord = {
      id: 's03b-filetree-deep',
      rev: 1,
      chapter: 'ch1',
      type: 'filetree',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Deep Tree' },
      spec: {
        label: 'Deeply Nested Repository Structure',
        entries: deepEntries14,
        beats: [
          { say: 'Everything sits inside the top level source folder.', focus: ['src/'] },
          { say: 'Core, gate, voice, chrome, and player live in submodules.', focus: 'all' },
        ],
      },
      timing: makeTiming([
        { say: 'Everything sits inside the top level source folder.' },
        { say: 'Core, gate, voice, chrome, and player live in submodules.' },
      ]),
      audioUrl: null,
    };
    const deepFiletreeRes = await checker.check(deepFiletreeRecord);
    assert.deepEqual(deepFiletreeRes.issues, [], `deep filetree issues: ${JSON.stringify(deepFiletreeRes.issues)}`);

    // 4. Diagram: max 9 nodes x 28-char labels + 40-char sublabels, 12 edges x 24-char labels (both lr and tb)
    for (const dir of ['lr', 'tb']) {
      const diagramRecord = {
        id: `s04-diagram-${dir}`,
        rev: 1,
        chapter: 'ch2',
        type: 'diagram',
        meta: { filmTitle: 'Live Explainer', chapterTitle: 'Architecture' },
        spec: {
          heading: 'End-to-End Scene Pipeline Architecture',
          direction: dir,
          nodes: [
            { id: 'cli', label: 'Command Line Interface Entry', sublabel: 'Validates flags and opens local socket', kind: 'actor' },
            { id: 'gate', label: 'Five Stage Quality Gate Run', sublabel: 'Runs schema text grounding voice layout', kind: 'service' },
            { id: 'schema', label: 'Strict Scene Schema Check', sublabel: 'Verifies limits pointers and beat counts', kind: 'module' },
            { id: 'ground', label: 'Disk Source Grounding Step', sublabel: 'Resolves realpath and slices file lines', kind: 'module' },
            { id: 'voice', label: 'Beat Audio Synthesis Worker', sublabel: 'Produces normalized mono speech waves', kind: 'service' },
            { id: 'layout', label: 'Headless Chrome Box Check', sublabel: 'Inspects overflow clipping and contrast', kind: 'external' },
            { id: 'store', label: 'Atomic Film State Store', sublabel: 'Writes film json safely via temp rename', kind: 'store' },
            { id: 'sse', label: 'Server Sent Event Stream', sublabel: 'Pushes ready scenes to open web viewers', kind: 'service' },
            { id: 'player', label: 'Progressive Stage Player', sublabel: 'Seeks timeline cleanly on audio clock', kind: 'file' },
          ],
          edges: [
            { from: 'cli', to: 'gate', label: 'Submit strict scene spec' },
            { from: 'gate', to: 'schema', label: 'Check structure & limits' },
            { from: 'gate', to: 'ground', label: 'Read real code from disk' },
            { from: 'gate', to: 'voice', label: 'Synthesize beat narration' },
            { from: 'schema', to: 'layout', label: 'Pass validated fields ok' },
            { from: 'ground', to: 'layout', label: 'Attach source text slice' },
            { from: 'voice', to: 'layout', label: 'Attach beat timing table' },
            { from: 'layout', to: 'store', label: 'Commit verified scene ok' },
            { from: 'store', to: 'sse', label: 'Emit scene ready event' },
            { from: 'sse', to: 'player', label: 'Stream live update frame' },
            { from: 'cli', to: 'store', label: 'Query buffer status now' },
            { from: 'player', to: 'gate', label: 'Report viewer playhead' },
          ],
          beats: [
            { say: 'The CLI submits each scene to the quality gate.', reveal: ['cli', 'gate'], focus: ['cli', 'gate'] },
            { say: 'Schema, grounding, and voice run before headless Chrome.', reveal: ['schema', 'ground', 'voice', 'layout'], focus: ['schema', 'ground', 'voice', 'layout'] },
            { say: 'Approved scenes save atomically and stream to the player.', reveal: ['store', 'sse', 'player'], focus: ['store', 'sse', 'player'] },
          ],
        },
        timing: makeTiming([
          { say: 'The CLI submits each scene to the quality gate.' },
          { say: 'Schema, grounding, and voice run before headless Chrome.' },
          { say: 'Approved scenes save atomically and stream to the player.' },
        ]),
        audioUrl: null,
      };
      const diagRes = await checker.check(diagramRecord);
      assert.deepEqual(diagRes.issues, [], `diagram (${dir}) max-limit issues: ${JSON.stringify(diagRes.issues)}`);
    }

    // 4b. 4-node diagram scale-up verification (bold fill + 0 issues)
    const smallDiagram = {
      id: 's04b-diagram-small',
      rev: 1,
      chapter: 'ch2',
      type: 'diagram',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Flow' },
      spec: {
        heading: 'Request Flow',
        direction: 'lr',
        nodes: [
          { id: 'req', label: 'Incoming Request', sublabel: 'HTTP GET short code', kind: 'actor' },
          { id: 'router', label: 'Route Handler', sublabel: 'Parses path and method', kind: 'module' },
          { id: 'store', label: 'JSON Store', sublabel: 'Looks up target URL', kind: 'store' },
          { id: 'resp', label: 'Redirect Reply', sublabel: 'Returns 302 Location', kind: 'service' },
        ],
        edges: [
          { from: 'req', to: 'router', label: 'HTTP' },
          { from: 'router', to: 'store', label: 'lookup' },
          { from: 'store', to: 'resp', label: 'target' },
        ],
        beats: [
          { say: 'Requests enter the router and resolve through the store.', reveal: ['req', 'router', 'store', 'resp'], focus: ['req', 'router'] },
          { say: 'The store returns the target URL for redirect.', reveal: [], focus: ['store', 'resp'] },
        ],
      },
      timing: makeTiming([
        { say: 'Requests enter the router and resolve through the store.' },
        { say: 'The store returns the target URL for redirect.' },
      ]),
      audioUrl: null,
    };
    const smallDiagRes = await checker.check(smallDiagram);
    assert.deepEqual(smallDiagRes.issues, [], `small diagram issues: ${JSON.stringify(smallDiagRes.issues)}`);
    const smallLayout = layoutGraph({
      nodes: smallDiagram.spec.nodes,
      edges: smallDiagram.spec.edges,
      direction: 'lr',
      width: 1680,
      height: 734,
    });
    const minX = Math.min(...smallLayout.nodes.map((n) => n.x));
    const maxX = Math.max(...smallLayout.nodes.map((n) => n.x + n.w));
    assert.ok(maxX - minX >= 1680 * 0.65, `4-node diagram should fill >=65% width, got ${maxX - minX}`);

    // 5. Steps: horizontal (4 steps) and vertical (6 steps)
    const stepsHorizRecord = {
      id: 's05-steps-4',
      rev: 1,
      chapter: 'ch2',
      type: 'steps',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Workflow' },
      spec: {
        heading: 'How Every Scene Reaches the Screen',
        steps: [
          { title: 'Submit JSON Spec', text: 'The model writes strict scene JSON using one of ten vetted templates.' },
          { title: 'Ground Real Files', text: 'Every file path and line range is resolved and read straight from disk.' },
          { title: 'Synthesize Beats', text: 'Each narration beat is spoken and normalized to 24 kHz mono audio.' },
          { title: 'Verify in Chrome', text: 'Headless Chrome checks overflow, clipping, contrast, and overlaps.' },
        ],
        beats: [
          { say: 'Every scene follows four deterministic stages.' },
          { say: 'First, the model submits strict scene JSON.' },
          { say: 'Second, file references are grounded against real code.' },
          { say: 'Third, narration beats are synthesized and timed.' },
          { say: 'Fourth, Chrome verifies the rendered pixels before release.' },
        ],
      },
      timing: makeTiming([
        { say: 'Every scene follows four deterministic stages.' },
        { say: 'First, the model submits strict scene JSON.' },
        { say: 'Second, file references are grounded against real code.' },
        { say: 'Third, narration beats are synthesized and timed.' },
        { say: 'Fourth, Chrome verifies the rendered pixels before release.' },
      ]),
      audioUrl: null,
    };
    const steps4Res = await checker.check(stepsHorizRecord);
    assert.deepEqual(steps4Res.issues, [], `steps-4 issues: ${JSON.stringify(steps4Res.issues)}`);

    const stepsVertRecord = {
      id: 's06-steps-6',
      rev: 1,
      chapter: 'ch3',
      type: 'steps',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Lifecycle' },
      spec: {
        heading: 'Six-Step Narration Loop',
        steps: [
          { title: 'Run doctor check', text: 'Inspect Chrome, ffmpeg, and available TTS engines before starting.' },
          { title: 'Skim the repository', text: 'Read manifests, tree layout, and entry points to draft an outline.' },
          { title: 'Start the daemon', text: 'Launch the localhost server and share the live player URL immediately.' },
          { title: 'Release opening scenes', text: 'Add title and map scenes right away so playback begins without delay.' },
          { title: 'Walk each chapter', text: 'Read real code, write two to four grounded scenes, and fix any gate errors.' },
          { title: 'Finish and export', text: 'Run finish checks and render a deterministic MP4 with ffmpeg.' },
        ],
        beats: [
          { say: 'Step one runs doctor.' },
          { say: 'Step two skims the codebase.' },
          { say: 'Step three starts the daemon.' },
          { say: 'Step four releases the opening scenes.' },
          { say: 'Step five walks each chapter.' },
          { say: 'Step six finishes and exports.' },
        ],
      },
      timing: makeTiming([
        { say: 'Step one runs doctor.' },
        { say: 'Step two skims the codebase.' },
        { say: 'Step three starts the daemon.' },
        { say: 'Step four releases the opening scenes.' },
        { say: 'Step five walks each chapter.' },
        { say: 'Step six finishes and exports.' },
      ]),
      audioUrl: null,
    };
    const steps6Res = await checker.check(stepsVertRecord);
    assert.deepEqual(steps6Res.issues, [], `steps-6 issues: ${JSON.stringify(steps6Res.issues)}`);

    // 6. Negative test: deliberate overlong code line (> 92 cols) must be caught with /source
    const badCodeRecord = {
      id: 's07-code-bad',
      rev: 1,
      chapter: 'ch1',
      type: 'code',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Bad Code' },
      spec: {
        source: {
          file: 'src/bad.js',
          start: 1,
          end: 2,
          language: 'js',
          text: `const tooLong = "${'x'.repeat(160)}";\nconst ok = 1;`,
        },
        beats: [{ say: 'This line intentionally overflows the code window.', focus: [1, 2] }],
      },
      timing: makeTiming([{ say: 'This line intentionally overflows the code window.' }]),
      audioUrl: null,
    };
    const badRes = await checker.check(badCodeRecord);
    assert.ok(badRes.issues.length > 0, 'overlong code line must produce layout issue');
    assert.ok(
      badRes.issues.some((i) => (i.code === 'overflow' || i.code === 'clipped') && i.path === '/source'),
      `expected overflow/clipped on /source, got: ${JSON.stringify(badRes.issues)}`
    );
  } finally {
    const checkerRes = checker.getResources?.() || { pids: [], tempDirs: [] };
    await checker.close();
    await server.close();
    for (const pid of checkerRes.pids) {
      assert.equal(isPidAlive(pid), false, `Chrome PID ${pid} must be terminated`);
    }
    for (const dir of checkerRes.tempDirs) {
      await assertPathGone(dir);
    }
  }
});

test('stage2 scenes: seek(a) after seek(b) is identical to fresh seek(a)', async (t) => {
  if (!chromeInfo.found) {
    t.skip('Chrome binary not found');
    return;
  }

  const server = await startPlayerServer();
  const session = await launchChrome({ chromePath: chromeInfo.path, width: 1920, height: 1080 });

  try {
    await session.navigate(server.url, { waitForLoad: true });
    await session.evaluate(`(async () => { while (!window.__lx) await new Promise(r => setTimeout(r, 20)); await window.__lx.readyPromise; })()`);

    const testRecord = {
      id: 's08-det-diagram',
      rev: 1,
      chapter: 'ch1',
      type: 'diagram',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Determinism' },
      spec: {
        heading: 'Deterministic Seek',
        direction: 'lr',
        nodes: [
          { id: 'a', label: 'Input', kind: 'actor' },
          { id: 'b', label: 'Process', kind: 'service' },
          { id: 'c', label: 'Output', kind: 'store' },
        ],
        edges: [
          { from: 'a', to: 'b', label: 'parse' },
          { from: 'b', to: 'c', label: 'save' },
        ],
        beats: [
          { say: 'Input enters first.', reveal: ['a'], focus: ['a'] },
          { say: 'Process transforms and saves.', reveal: ['b', 'c'], focus: ['b', 'c'] },
        ],
      },
      timing: makeTiming([
        { say: 'Input enters first.' },
        { say: 'Process transforms and saves.' },
      ]),
      audioUrl: null,
    };

    const tA = 1200;
    const tB = 4200;

    const snap1 = await session.evaluate(`(async () => {
      await window.__lx.load(${JSON.stringify(testRecord)});
      window.__lx.seek(${tA});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return document.querySelector('.lx-stage').innerHTML;
    })()`);
    const hash1 = crypto.createHash('sha256').update(await session.screenshot()).digest('hex');

    const snap2 = await session.evaluate(`(async () => {
      window.__lx.seek(${tB});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      window.__lx.seek(${tA});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return document.querySelector('.lx-stage').innerHTML;
    })()`);
    const hash2 = crypto.createHash('sha256').update(await session.screenshot()).digest('hex');

    assert.equal(snap2, snap1, 'seek(tA) after seek(tB) must yield identical DOM state');
    assert.equal(hash2, hash1, 'seek(tA) after seek(tB) must yield byte-identical screenshot');
  } finally {
    const sessionPid = session.pid;
    const sessionDir = session.userDataDir;
    await session.close();
    await server.close();
    assert.equal(session.isAlive(), false, 'Chrome session must be closed in teardown');
    assert.equal(isPidAlive(sessionPid), false, `Chrome PID ${sessionPid} must be terminated`);
    if (sessionDir) {
      await assertPathGone(sessionDir);
    }
  }
});

test('stage2 diagram: 4-node demo-like lr edge label chips stay within <= 28px of their own edge curve', async (t) => {
  if (!chromeInfo.found) {
    t.skip('Chrome binary not found');
    return;
  }

  const server = await startPlayerServer();
  const session = await launchChrome({ chromePath: chromeInfo.path, width: 1920, height: 1080 });

  try {
    await session.navigate(server.url, { waitForLoad: true });
    await session.evaluate(`(async () => { while (!window.__lx) await new Promise(r => setTimeout(r, 20)); await window.__lx.readyPromise; })()`);

    const demoLikeDiagram = {
      id: 's05-flow-test',
      rev: 1,
      chapter: 'ch2',
      type: 'diagram',
      meta: { filmTitle: 'TinyLink URL Shortener', chapterTitle: 'Following a request' },
      spec: {
        heading: 'How a request flows through TinyLink',
        direction: 'lr',
        nodes: [
          { id: 'client', label: 'HTTP Client', sublabel: 'POST or GET', kind: 'actor' },
          { id: 'router', label: 'Router', sublabel: 'Parse and dispatch', kind: 'module' },
          { id: 'hash', label: 'Hasher', sublabel: 'Validate and digest', kind: 'module' },
          { id: 'store', label: 'Link Store', sublabel: 'byCode and byUrl Maps', kind: 'store' },
        ],
        edges: [
          { from: 'client', to: 'router', label: 'HTTP request' },
          { from: 'router', to: 'hash', label: 'normalizeUrl' },
          { from: 'router', to: 'store', label: 'save or resolve' },
          { from: 'store', to: 'hash', label: 'makeCode' },
        ],
        beats: [
          { say: 'Requests arrive from an HTTP client into the router module.', reveal: ['client', 'router'], focus: ['router'] },
          { say: 'Before storing anything, the router validates the target URL with the hasher.', reveal: ['hash'], focus: ['hash'] },
          { say: 'Then the router calls the link store, which asks the hasher for a code.', reveal: ['store'], focus: ['store'] },
        ],
      },
      timing: makeTiming([
        { say: 'Requests arrive from an HTTP client into the router module.' },
        { say: 'Before storing anything, the router validates the target URL with the hasher.' },
        { say: 'Then the router calls the link store, which asks the hasher for a code.' },
      ]),
      audioUrl: null,
    };

    const result = await session.evaluate(`(async () => {
      await window.__lx.load(${JSON.stringify(demoLikeDiagram)});
      window.__lx.seek(7000);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const measureRes = window.__lx.measure();
      const canvas = document.querySelector('.lx-diagram-canvas');
      const canvasRect = canvas.getBoundingClientRect();
      const paths = Array.from(canvas.querySelectorAll('svg > path'));
      const chips = Array.from(canvas.querySelectorAll('.lx-diagram-edge-chip'));
      const distances = chips.map((chip, idx) => {
        const cr = chip.getBoundingClientRect();
        const cx = cr.left - canvasRect.left + cr.width / 2;
        const cy = cr.top - canvasRect.top + cr.height / 2;
        const path = paths[idx];
        const len = path.getTotalLength();
        let minDist = Infinity;
        for (let s = 0; s <= 40; s++) {
          const pt = path.getPointAtLength((len * s) / 40);
          const d = Math.hypot(cx - pt.x, cy - pt.y);
          if (d < minDist) minDist = d;
        }
        return { label: chip.textContent, dist: Math.round(minDist * 10) / 10 };
      });
      return { issues: measureRes.issues, distances };
    })()`);

    assert.deepEqual(result.issues, [], `layout issues: ${JSON.stringify(result.issues)}`);
    assert.equal(result.distances.length, 4);
    for (const item of result.distances) {
      assert.ok(
        item.dist <= 28,
        `edge chip "${item.label}" is ${item.dist}px away from its own edge (expected <= 28px)`
      );
    }
  } finally {
    const sessionPid = session.pid;
    const sessionDir = session.userDataDir;
    await session.close();
    await server.close();
    assert.equal(session.isAlive(), false);
    assert.equal(isPidAlive(sessionPid), false);
    if (sessionDir) await assertPathGone(sessionDir);
  }
});

test('stage2 filetree & diagram: T2 entry.isDir folders and T4 dimmed edge-chip text-only dimming', async (t) => {
  if (!chromeInfo.found) {
    t.skip('Chrome binary not found');
    return;
  }

  const server = await startPlayerServer();
  const session = await launchChrome({ chromePath: chromeInfo.path, width: 1920, height: 1080 });

  try {
    await session.navigate(server.url, { waitForLoad: true });
    await session.evaluate(`(async () => { while (!window.__lx) await new Promise(r => setTimeout(r, 20)); await window.__lx.readyPromise; })()`);

    // T2: filetree entry.isDir === true without trailing slash vs entry.isDir === false
    const filetreeRecord = {
      id: 's09-ft-isdir',
      rev: 1,
      chapter: 'ch1',
      type: 'filetree',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Folders' },
      spec: {
        label: 'Directories without trailing slash',
        entries: [
          { path: 'lib/gate', isDir: true, note: 'Validation modules' },
          { path: 'lib/other.mjs', isDir: false, note: 'Sibling file' },
          { path: 'README.md', isDir: false, note: 'Project overview' },
        ],
        beats: [
          { say: 'Both folder and file entries render accurately.', focus: 'all' },
        ],
      },
      timing: makeTiming([{ say: 'Both folder and file entries render accurately.' }]),
      audioUrl: null,
    };

    const ftCheck = await session.evaluate(`(async () => {
      await window.__lx.load(${JSON.stringify(filetreeRecord)});
      window.__lx.seek(1800);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const dirNameEl = document.querySelector('[data-lx-path="/entries/0/path"]');
      const fileNameEl = document.querySelector('[data-lx-path="/entries/2/path"]');
      const dirRow = dirNameEl?.closest('.lx-filetree-row');
      const fileRow = fileNameEl?.closest('.lx-filetree-row');
      return {
        dirText: dirNameEl?.textContent || '',
        dirHasFolderGlyph: Boolean(dirRow?.querySelector('.lx-ft-glyph-folder')),
        dirWeight: parseInt(getComputedStyle(dirNameEl).fontWeight, 10),
        fileText: fileNameEl?.textContent || '',
        fileHasFileGlyph: Boolean(fileRow?.querySelector('.lx-ft-glyph-file')),
        issues: window.__lx.measure().issues,
      };
    })()`);

    assert.deepEqual(ftCheck.issues, []);
    assert.equal(ftCheck.dirText, 'gate/');
    assert.equal(ftCheck.dirHasFolderGlyph, true);
    assert.ok(ftCheck.dirWeight >= 600, `expected bold dir fontWeight >= 600, got ${ftCheck.dirWeight}`);
    assert.equal(ftCheck.fileText, 'README.md');
    assert.equal(ftCheck.fileHasFileGlyph, true);

    // T4: dimmed edge chip keeps chip background opacity === 1 while inner text dims <= 0.55, then restores to 1
    const diagramRecord = {
      id: 's10-diag-t4',
      rev: 1,
      chapter: 'ch2',
      type: 'diagram',
      meta: { filmTitle: 'Live Explainer', chapterTitle: 'Edge Dimming' },
      spec: {
        heading: 'Focus Dimming Preserves Chip Mask',
        direction: 'lr',
        nodes: [
          { id: 'a', label: 'Client', kind: 'actor' },
          { id: 'b', label: 'Router', kind: 'module' },
          { id: 'c', label: 'Store', kind: 'store' },
        ],
        edges: [
          { from: 'a', to: 'b', label: 'request' },
          { from: 'b', to: 'c', label: 'persist' },
        ],
        beats: [
          { say: 'Beat one reveals all nodes and focuses Client.', reveal: ['a', 'b', 'c'], focus: ['a'] },
          { say: 'Beat two shifts focus to Router and Store.', reveal: [], focus: ['b', 'c'] },
        ],
      },
      timing: makeTiming([
        { say: 'Beat one reveals all nodes and focuses Client.' },
        { say: 'Beat two shifts focus to Router and Store.' },
      ]),
      audioUrl: null,
    };

    const diagCheck = await session.evaluate(`(async () => {
      await window.__lx.load(${JSON.stringify(diagramRecord)});
      // End of beat 0 (t=2700): focus=['a'] -> edge b->c (/edges/1/label) is dimmed
      window.__lx.seek(2700);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const chip = document.querySelector('.lx-diagram-edge-chip[data-lx-path="/edges/1/label"]');
      const textSpan = chip?.firstElementChild;
      const dimmed = {
        chipOpacity: getComputedStyle(chip).opacity,
        textOpacity: parseFloat(getComputedStyle(textSpan).opacity),
      };
      // End of beat 1 (t=5300): focus=['b','c'] -> edge b->c is focused again
      window.__lx.seek(5300);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const restored = {
        chipOpacity: getComputedStyle(chip).opacity,
        textOpacity: getComputedStyle(textSpan).opacity,
      };
      return { dimmed, restored, issues: window.__lx.measure().issues };
    })()`);

    assert.deepEqual(diagCheck.issues, []);
    assert.equal(diagCheck.dimmed.chipOpacity, '1');
    assert.ok(diagCheck.dimmed.textOpacity <= 0.55, `expected dimmed textOpacity <= 0.55, got ${diagCheck.dimmed.textOpacity}`);
    assert.equal(diagCheck.restored.chipOpacity, '1');
    assert.equal(diagCheck.restored.textOpacity, '1');
  } finally {
    const sessionPid = session.pid;
    const sessionDir = session.userDataDir;
    await session.close();
    await server.close();
    assert.equal(session.isAlive(), false);
    assert.equal(isPidAlive(sessionPid), false);
    if (sessionDir) await assertPathGone(sessionDir);
  }
});

test('code scenes keep a clear gap between line numbers and code at every text size', async (t) => {
  if (!chromeInfo.found) {
    t.skip('Chrome binary not found');
    return;
  }
  const server = await startPlayerServer();
  const session = await launchChrome({ chromePath: chromeInfo.path, width: 1920, height: 1080 });
  try {
    await session.navigate(server.url, { waitForLoad: true });
    await session.evaluate(`(async () => { while (!window.__lx) await new Promise(r => setTimeout(r, 20)); await window.__lx.readyPromise; })()`);

    // 9 short lines use 30px text, 18 use 26px, and 24 full-width ones use 22px
    for (const [count, cols, fontSize] of [[9, 50, 30], [18, 60, 26], [24, 92, 22]]) {
      for (const start of [1, 222, 4102, 12000]) {
        const text = Array.from({ length: count }, () => 'x'.repeat(cols)).join('\n');
        const beats = [{ say: 'Here is the code that does the work.', focus: 'all', note: 'A side note' }];
        const record = {
          id: 's01-gutter', rev: 1, chapter: 'ch1', type: 'code',
          meta: { filmTitle: 'Film', chapterTitle: 'Code' },
          spec: { source: { file: 'a.js', start, end: start + count - 1, language: 'js', text }, beats },
          timing: makeTiming(beats),
          audioUrl: null,
        };
        const seen = await session.evaluate(`(async () => {
          await window.__lx.load(${JSON.stringify(record)});
          const box = (node) => { const r = document.createRange(); r.selectNodeContents(node); return r.getBoundingClientRect(); };
          const rows = [...document.querySelectorAll('.lx-code-line')];
          const right = document.querySelector('.lx-code-window').getBoundingClientRect().right;
          return {
            fontSize: parseFloat(getComputedStyle(rows[0]).fontSize),
            last: rows.at(-1).children[1].textContent,
            gap: Math.min(...rows.map((row) => box(row.children[2]).left - box(row.children[1]).right)),
            room: Math.min(...rows.map((row) => right - box(row.children[2]).right)),
          };
        })()`);
        const where = `${count} lines from line ${start}: ${JSON.stringify(seen)}`;
        assert.equal(seen.fontSize, fontSize, where);
        assert.equal(seen.last, String(start + count - 1), where);
        assert.ok(seen.gap >= 12, `numbers too close to the code, ${where}`);
        assert.ok(seen.room >= 0, `code runs out of its window, ${where}`);
      }
    }
  } finally {
    await session.close();
    await server.close();
  }
});
