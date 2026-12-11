import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findChrome } from '../plugin/lib/chrome/find.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYER_DIR = path.resolve(__dirname, '../plugin/player');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'";

async function startPlayerServer() {
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const rel = urlObj.pathname === '/' ? '/stage.html' : urlObj.pathname;
    const safePath = path.resolve(PLAYER_DIR, `.${rel}`);
    if (!safePath.startsWith(PLAYER_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      const data = await fs.readFile(safePath);
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Security-Policy': CSP,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

function makeTiming(says) {
  let cursor = 300;
  const beats = says.map((say, idx) => {
    const startMs = cursor;
    const endMs = startMs + 2400;
    cursor = endMs + (idx < says.length - 1 ? 220 : 0);
    return { startMs, endMs, caption: say };
  });
  return { durationMs: cursor + 500, beats };
}

const SCENE_CASES = [
  {
    name: 'title (2 beats + inline code + kicker)',
    record: {
      id: 't1',
      rev: 1,
      chapter: 'intro',
      type: 'title',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Introduction' },
      spec: {
        kicker: 'ARCHITECTURE WALKTHROUGH',
        title: 'How `TinyLink` routes short URLs cleanly',
        subtitle: 'A zero-dependency Node service that hashes links, caches lookups, and redirects in one pass.',
        beats: [
          { say: 'Welcome to a concise walkthrough of the TinyLink URL shortener codebase.' },
          { say: 'We will trace every request from the HTTP router down to the file-backed store.' },
        ],
      },
      timing: makeTiming([
        'Welcome to a concise walkthrough of the TinyLink URL shortener codebase.',
        'We will trace every request from the HTTP router down to the file-backed store.',
      ]),
      audioUrl: null,
    },
  },
  {
    name: 'section (chapter number + summary)',
    record: {
      id: 'sec1',
      rev: 1,
      chapter: 'routing',
      type: 'section',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Request Routing and Validation' },
      spec: {
        number: 2,
        summary: 'How incoming `POST /shorten` and `GET /:code` requests are parsed, validated, and dispatched safely.',
        beats: [
          { say: 'In chapter two, we look at how incoming requests enter the router and get dispatched.' },
        ],
      },
      timing: makeTiming([
        'In chapter two, we look at how incoming requests enter the router and get dispatched.',
      ]),
      audioUrl: null,
    },
  },
  {
    name: 'bullets (5 max-density items with details + intro beat)',
    record: {
      id: 'b1',
      rev: 1,
      chapter: 'arch',
      type: 'bullets',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Core Architecture' },
      spec: {
        heading: 'Five design invariants kept across the whole service',
        items: [
          {
            text: 'Deterministic base62 `hashUrl()` codes avoid duplicate rows',
            detail: 'Repeated submissions of the exact same normalized HTTP URL always return the same code.',
          },
          {
            text: 'Atomic temp-file rename keeps `links.json` safe on crashes',
            detail: 'Writes flush to a sibling temp file and swap in place so readers never observe half-written JSON.',
          },
          {
            text: 'Strict URL scheme allowlist permits only `http:` and `https:`',
            detail: 'Dangerous schemes like javascript or file URLs are rejected with HTTP 400 before storage.',
          },
          {
            text: 'Zero external runtime dependencies keep startup under 20 ms',
            detail: 'Everything runs directly on Node built-in modules for http, crypto, and filesystem access.',
          },
          {
            text: 'In-memory Map index serves redirect lookups in O(1) time',
            detail: 'The store loads once at boot and keeps hot reads completely off the disk path.',
          },
        ],
        beats: [
          { say: 'Five simple invariants shape how the entire TinyLink service behaves under load.' },
          { say: 'First, deterministic base62 hashing keeps duplicate URL submissions idempotent.' },
          { say: 'Second, atomic temp-file renames keep the persisted JSON store safe on crashes.' },
          { say: 'Third, strict scheme validation allows only plain HTTP and HTTPS targets.' },
          { say: 'Fourth, zero runtime dependencies keep startup fast and self-contained.' },
          { say: 'Fifth, an in-memory map index keeps redirect lookups constant time.' },
        ],
      },
      timing: makeTiming([
        'Five simple invariants shape how the entire TinyLink service behaves under load.',
        'First, deterministic base62 hashing keeps duplicate URL submissions idempotent.',
        'Second, atomic temp-file renames keep the persisted JSON store safe on crashes.',
        'Third, strict scheme validation allows only plain HTTP and HTTPS targets.',
        'Fourth, zero runtime dependencies keep startup fast and self-contained.',
        'Fifth, an in-memory map index keeps redirect lookups constant time.',
      ]),
      audioUrl: null,
    },
  },
  {
    name: 'compare (4x70-char points both sides + left/right/both beats)',
    record: {
      id: 'cmp1',
      rev: 1,
      chapter: 'tradeoffs',
      type: 'compare',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Storage Trade-offs' },
      spec: {
        heading: 'In-memory Map cache vs JSON file persistence',
        left: {
          title: 'In-memory `Map`',
          points: [
            'Serves every redirect lookup in constant time with zero disk IO',
            'Tracks per-link click counters immediately on every redirect',
            'Rebuilt automatically on startup from the persisted snapshot file',
            'Fits tens of thousands of entries in a few megabytes of heap RAM',
          ],
        },
        right: {
          title: 'Atomic JSON file',
          points: [
            'Survives clean restarts and unexpected process crashes safely',
            'Written through temp file plus rename so reads are never torn',
            'Easy to inspect and back up using standard command-line tools',
            'Serializes mutations cleanly without needing a database server',
          ],
        },
        beats: [
          { say: 'On the left, the in-memory Map handles hot redirect traffic in constant time.', show: 'left' },
          { say: 'On the right, the atomic JSON file preserves links across restarts.', show: 'right' },
          { say: 'Together they deliver fast reads and durable writes without external servers.', show: 'both' },
        ],
      },
      timing: makeTiming([
        'On the left, the in-memory Map handles hot redirect traffic in constant time.',
        'On the right, the atomic JSON file preserves links across restarts.',
        'Together they deliver fast reads and durable writes without external servers.',
      ]),
      audioUrl: null,
    },
  },
  {
    name: 'callout (big figure + label + statement, 2 beats)',
    record: {
      id: 'co1',
      rev: 1,
      chapter: 'perf',
      type: 'callout',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Key Metric' },
      spec: {
        label: 'RUNTIME DEPENDENCIES',
        value: '0',
        text: 'Every route, hash, store mutation, and test runs strictly on built-in Node modules with no build step.',
        beats: [
          { say: 'TinyLink ships with zero external runtime dependencies.' },
          { say: 'Every single layer runs directly on built-in Node standard libraries.' },
        ],
      },
      timing: makeTiming([
        'TinyLink ships with zero external runtime dependencies.',
        'Every single layer runs directly on built-in Node standard libraries.',
      ]),
      audioUrl: null,
    },
  },
  {
    name: 'recap (4 points + next line + intro beat)',
    record: {
      id: 'r1',
      rev: 1,
      chapter: 'wrap',
      type: 'recap',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Wrap-up' },
      spec: {
        heading: 'What to remember about TinyLink',
        points: [
          'Requests flow linearly from `server.mjs` through `router.mjs` into `store.mjs`',
          'Short codes come from deterministic SHA-256 base62 slices in `hash.mjs`',
          'Input validation blocks non-HTTP schemes and oversized bodies at the edge',
          'Atomic temp-file swaps keep `links.json` consistent across restarts',
        ],
        next: 'Run `node --test` inside `sample-repo` to watch the full request cycle execute live.',
        beats: [
          { say: 'Before we finish, here are the four core takeaways from the codebase.' },
          { say: 'Requests move cleanly from the HTTP server through the router to the store.' },
          { say: 'Short codes are deterministic base62 hashes so duplicate URLs collapse.' },
          { say: 'Edge validation blocks unsafe schemes and oversized request payloads.' },
          { say: 'Atomic renames keep persisted links safe across restarts, and tests verify it live.' },
        ],
      },
      timing: makeTiming([
        'Before we finish, here are the four core takeaways from the codebase.',
        'Requests move cleanly from the HTTP server through the router to the store.',
        'Short codes are deterministic base62 hashes so duplicate URLs collapse.',
        'Edge validation blocks unsafe schemes and oversized request payloads.',
        'Atomic renames keep persisted links safe across restarts, and tests verify it live.',
      ]),
      audioUrl: null,
    },
  },
  {
    name: 'security & RTL stress (XSS markup strings + RTL text)',
    record: {
      id: 'sec-xss',
      rev: 1,
      chapter: 'sec',
      type: 'bullets',
      meta: { filmTitle: '<script>window.__xss=1</script>', chapterTitle: 'مراجعة الأمان' },
      spec: {
        heading: 'Literal <img src=x onerror=alert(1)> stays safe',
        items: [
          {
            text: 'Inline `<script>alert(1)</script>` renders as plain text',
            detail: 'مرحبا بكم في اختبار النصوص من اليمين إلى اليسار مع <b>HTML</b> literal tags.',
          },
          {
            text: 'Unbreakable token `super_long_identifier_without_spaces_0123456789` wraps cleanly',
          },
        ],
        beats: [
          { say: 'Untrusted markup strings in titles or details are always escaped as text nodes.' },
          { say: 'Right-to-left text and long unbroken identifiers stay inside the safe area.' },
        ],
      },
      timing: makeTiming([
        'Untrusted markup strings in titles or details are always escaped as text nodes.',
        'Right-to-left text and long unbroken identifiers stay inside the safe area.',
      ]),
      audioUrl: null,
    },
  },
];

const chromeInfo = await findChrome();

test('stage browser integration: CSP, 6 scenes layout-clean, determinism, captions, XSS, and measure() checks', {
  skip: !chromeInfo.found ? 'Chrome not found on machine' : false,
}, async (t) => {
  const srv = await startPlayerServer();
  let chrome = null;
  let chromePid = null;
  let chromeUserDataDir = null;

  const consoleErrors = [];
  const pageExceptions = [];

  try {
    chrome = await launchChrome({ chromePath: chromeInfo.path, width: 1920, height: 1080 });
    chromePid = chrome.pid;
    chromeUserDataDir = chrome.userDataDir;

    chrome.page.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push(params.args?.map((a) => a.value ?? a.description).join(' ') || 'console.error');
      }
    });
    chrome.page.on('Runtime.exceptionThrown', (params) => {
      pageExceptions.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'exception');
    });

  await chrome.navigate(`${srv.baseUrl}/stage.html?captions=1`);
  await chrome.evaluate(`(async () => {
    const deadline = Date.now() + 5000;
    while (!window.__lx || !window.__lx.ready) {
      if (Date.now() > deadline) throw new Error('window.__lx.ready timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
    return window.__lx.registeredScenes;
  })()`);

  const registered = await chrome.evaluate('window.__lx.registeredScenes');
  for (const type of ['title', 'section', 'bullets', 'compare', 'callout', 'recap', 'code', 'filetree', 'diagram', 'steps']) {
    assert.ok(registered.includes(type), `expected scene type "${type}" to be registered, got ${registered}`);
  }

  // 1. Validate all 6 stage scenes + stress/XSS/RTL pass measure() across getSampleTimes() with 0 issues & determinism
  for (const sc of SCENE_CASES) {
    const res = await chrome.evaluate(`(async () => {
      const rec = ${JSON.stringify(sc.record)};
      await window.__lx.load(rec);
      const checkTimes = window.__lx.getSampleTimes();
      const allIssues = [];
      for (const ms of checkTimes) {
        window.__lx.seek(ms);
        const m = window.__lx.measure();
        if (m.issues.length > 0) {
          allIssues.push({ ms, issues: m.issues });
        }
      }

      // Determinism check: seek(a) fresh vs seek(b) then seek(a)
      const a = rec.timing.beats[0].endMs;
      const b = rec.timing.beats[rec.timing.beats.length - 1].endMs;
      const snapStyles = () => Array.from(document.querySelectorAll('.lx-scene-layer, [data-lx-check]')).map((el) => {
        const cs = getComputedStyle(el);
        return {
          tag: el.tagName,
          path: el.getAttribute('data-lx-path') || '',
          opacity: cs.opacity,
          transform: cs.transform,
          color: cs.color,
          bg: cs.backgroundColor,
          text: el.textContent,
        };
      });

      window.__lx.seek(a);
      const firstA = snapStyles();
      window.__lx.seek(b);
      window.__lx.seek(rec.timing.durationMs);
      window.__lx.seek(0);
      window.__lx.seek(a);
      const secondA = snapStyles();

      const scriptCount = document.querySelectorAll('.lx-stage script').length;
      const xssTriggered = Boolean(window.__xss);

      return {
        checkTimes,
        allIssues,
        deterministic: JSON.stringify(firstA) === JSON.stringify(secondA),
        scriptCount,
        xssTriggered,
      };
    })()`);

    assert.ok(Array.isArray(res.checkTimes) && res.checkTimes.length >= sc.record.timing.beats.length + 2,
      `${sc.name} getSampleTimes() should include chunk midpoints, beat ends, fade-out pre-frame, and durationMs`);
    assert.deepEqual(res.allIssues, [], `${sc.name} reported layout issues: ${JSON.stringify(res.allIssues)}`);
    assert.equal(res.deterministic, true, `${sc.name} failed seek determinism check`);
    assert.equal(res.scriptCount, 0, `${sc.name} injected script element`);
    assert.equal(res.xssTriggered, false, `${sc.name} executed XSS`);
  }

  // 1b. Verify B1 (deterministic PNG dither background), B6 (vertical centering), B7 (sans section numeral), A10 (multi-chunk getSampleTimes)
  const polishChecks = await chrome.evaluate(`(async () => {
    // B1: .lx-stage has static data:image/png dither layer over radial gradient
    const stageBg = getComputedStyle(document.querySelector('.lx-stage')).backgroundImage;

    // B7: section numeral uses sans display face (not monospace)
    const secRec = ${JSON.stringify(SCENE_CASES[1].record)};
    await window.__lx.load(secRec);
    window.__lx.seek(secRec.timing.beats[0].endMs);
    const numFont = getComputedStyle(document.querySelector('.lx-section-number')).fontFamily;

    // B6: bullets (3-item) and recap (3-item) are vertically centered between kicker (96) and captions (910)
    const shortBullets = {
      id: 'b-short',
      rev: 1,
      chapter: 'arch',
      type: 'bullets',
      meta: { filmTitle: 'TinyLink', chapterTitle: 'Overview' },
      spec: {
        heading: 'Three quick takeaways',
        items: [
          { text: 'First concise item' },
          { text: 'Second concise item' },
          { text: 'Third concise item' },
        ],
        beats: [
          { say: 'First concise item with a multi-chunk narration that is definitely long enough to span more than two fifty-two character lines so chunk one and chunk two both appear.' },
          { say: 'Second concise item explained clearly.' },
          { say: 'Third concise item closes the list.' },
        ],
      },
      timing: {
        durationMs: 12000,
        beats: [
          { startMs: 300, endMs: 5300, caption: 'First concise item with a multi-chunk narration that is definitely long enough to span more than two fifty-two character lines so chunk one and chunk two both appear.' },
          { startMs: 5520, endMs: 8520, caption: 'Second concise item explained clearly.' },
          { startMs: 8740, endMs: 11500, caption: 'Third concise item closes the list.' },
        ],
      },
      audioUrl: null,
    };
    await window.__lx.load(shortBullets);
    const sampleTimes = window.__lx.getSampleTimes();
    window.__lx.seek(11500);
    const headingRect = document.querySelector('.lx-scene-heading').getBoundingClientRect();
    const listRect = document.querySelector('.lx-bullets-list').getBoundingClientRect();
    const blockMidY = (headingRect.top + listRect.bottom) / 2;

    // Check that sampleTimes hits at least 2 distinct caption texts inside beat 0 (multi-chunk)
    const beat0Times = sampleTimes.filter((ms) => ms > 300 && ms < 5300);
    const seenBeat0Captions = new Set();
    for (const ms of beat0Times) {
      window.__lx.seek(ms);
      const txt = document.querySelector('.lx-caption-text')?.textContent || '';
      if (txt) seenBeat0Captions.add(txt);
    }

    return {
      hasDitherDataUri: stageBg.includes('data:image/png;base64,'),
      numFont,
      blockMidY,
      sampleTimes,
      beat0ChunkCount: seenBeat0Captions.size,
    };
  })()`);

  assert.equal(polishChecks.hasDitherDataUri, true, 'B1: .lx-stage must include static data:image/png dither tile');
  assert.ok(!/mono|menlo|consolas|jetbrains/i.test(polishChecks.numFont),
    `B7: .lx-section-number must use sans display face, got "${polishChecks.numFont}"`);
  // Safe box midpoint is (96 + 910) / 2 = 503px
  assert.ok(Math.abs(polishChecks.blockMidY - 503) <= 15,
    `B6: bullets block should be vertically centered near 503px, got ${polishChecks.blockMidY}`);
  assert.ok(polishChecks.beat0ChunkCount >= 2,
    `A10: getSampleTimes() must sample every caption chunk midpoint in multi-chunk beat (saw ${polishChecks.beat0ChunkCount})`);

  // 2. Verify captions toggle (?captions=0 and live setCaptions)
  const capRes = await chrome.evaluate(`(async () => {
    const rec = ${JSON.stringify(SCENE_CASES[0].record)};
    await window.__lx.load(rec);
    window.__lx.seek(rec.timing.beats[0].endMs);
    const onText = document.querySelector('.lx-caption-text')?.textContent || '';
    const onHidden = document.querySelector('.lx-captions-band')?.classList.contains('lx-captions-hidden');
    window.__lx.setCaptions(false);
    const offHidden = document.querySelector('.lx-captions-band')?.classList.contains('lx-captions-hidden');
    window.__lx.setCaptions(true);
    const restoredText = document.querySelector('.lx-caption-text')?.textContent || '';
    return { onText, onHidden, offHidden, restoredText };
  })()`);
  assert.ok(capRes.onText.length > 0, 'captions should render text when enabled');
  assert.equal(capRes.onHidden, false);
  assert.equal(capRes.offHidden, true);
  assert.equal(capRes.restoredText, capRes.onText);

  // 3. Verify measure() accurately detects ALL 6 issue codes on synthetic faulty elements
  const synthetic = await chrome.evaluate(`(async () => {
    const rec = ${JSON.stringify(SCENE_CASES[0].record)};
    await window.__lx.load(rec);
    window.__lx.seek(rec.timing.beats[0].endMs);
    const root = document.querySelector('.lx-scene-root');

    // (a) overflow: narrow fixed-width nowrap text
    const ov = document.createElement('div');
    ov.setAttribute('data-lx-check', 'text');
    ov.setAttribute('data-lx-path', '/test/overflow');
    ov.style.cssText = 'position:absolute;left:200px;top:120px;width:120px;white-space:nowrap;font-size:28px;color:#E9ECF2;';
    ov.textContent = 'This single line definitely overflows 120 pixels horizontally';
    root.appendChild(ov);

    // (b) clipped: parent with overflow:hidden cutting child
    const clipParent = document.createElement('div');
    clipParent.style.cssText = 'position:absolute;left:200px;top:200px;width:200px;height:40px;overflow:hidden;';
    const clipChild = document.createElement('div');
    clipChild.setAttribute('data-lx-check', 'box');
    clipChild.setAttribute('data-lx-path', '/test/clipped');
    clipChild.style.cssText = 'width:400px;height:90px;background:#151B28;';
    clipParent.appendChild(clipChild);
    root.appendChild(clipParent);

    // (c) offstage: element protruding past right=1800
    const off = document.createElement('div');
    off.setAttribute('data-lx-check', 'box');
    off.setAttribute('data-lx-path', '/test/offstage');
    off.style.cssText = 'position:absolute;left:1700px;top:200px;width:200px;height:60px;background:#151B28;';
    root.appendChild(off);

    // (d) overlap: two boxes colliding by 50x50px
    const bA = document.createElement('div');
    bA.setAttribute('data-lx-check', 'box');
    bA.setAttribute('data-lx-path', '/test/overlapA');
    bA.style.cssText = 'position:absolute;left:1200px;top:200px;width:120px;height:120px;background:#151B28;';
    const bB = document.createElement('div');
    bB.setAttribute('data-lx-check', 'box');
    bB.setAttribute('data-lx-path', '/test/overlapB');
    bB.style.cssText = 'position:absolute;left:1270px;top:270px;width:120px;height:120px;background:#151B28;';
    root.appendChild(bA);
    root.appendChild(bB);

    // (e) small-text: 16px < 24px
    const small = document.createElement('div');
    small.setAttribute('data-lx-check', 'text');
    small.setAttribute('data-lx-path', '/test/small');
    small.style.cssText = 'position:absolute;left:1200px;top:500px;font-size:16px;color:#E9ECF2;';
    small.textContent = 'Too small';
    root.appendChild(small);

    // (f) low-contrast: dark gray on dark bg
    const low = document.createElement('div');
    low.setAttribute('data-lx-check', 'text');
    low.setAttribute('data-lx-path', '/test/lowcontrast');
    low.style.cssText = 'position:absolute;left:1200px;top:560px;font-size:28px;color:#222836;background:#151B28;';
    low.textContent = 'Hard to read';
    root.appendChild(low);

    return window.__lx.measure();
  })()`);

  const byCode = new Map();
  for (const iss of synthetic.issues) {
    if (!byCode.has(iss.code)) byCode.set(iss.code, []);
    byCode.get(iss.code).push(iss);
  }

  assert.ok(byCode.get('overflow')?.some((i) => i.path === '/test/overflow'), 'must catch overflow');
  assert.ok(byCode.get('clipped')?.some((i) => i.path === '/test/clipped'), 'must catch clipped');
  assert.ok(byCode.get('offstage')?.some((i) => i.path === '/test/offstage'), 'must catch offstage');
  assert.ok(byCode.get('overlap')?.some((i) => i.path === '/test/overlapA' || i.path === '/test/overlapB'), 'must catch overlap');
  assert.ok(byCode.get('small-text')?.some((i) => i.path === '/test/small'), 'must catch small-text');
  assert.ok(byCode.get('low-contrast')?.some((i) => i.path === '/test/lowcontrast'), 'must catch low-contrast');

  // 4. Verify ?captions=0 hides captions on initial load
  await chrome.navigate(`${srv.baseUrl}/stage.html?captions=0`);
  const cap0 = await chrome.evaluate(`(async () => {
    const deadline = Date.now() + 5000;
    while (!window.__lx || !window.__lx.ready) {
      if (Date.now() > deadline) throw new Error('ready timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
    const rec = ${JSON.stringify(SCENE_CASES[0].record)};
    await window.__lx.load(rec);
    window.__lx.seek(rec.timing.beats[0].endMs);
    return document.querySelector('.lx-captions-band')?.classList.contains('lx-captions-hidden');
  })()`);
  assert.equal(cap0, true, '?captions=0 must hide captions band');

  assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('; ')}`);
  assert.deepEqual(pageExceptions, [], `unexpected page exceptions: ${pageExceptions.join('; ')}`);
  } finally {
    if (chrome) await chrome.close();
    await srv.close();
  }

  // A4: assert no Chrome process or temp user-data-dir remains after teardown
  if (chromePid) {
    let alive = false;
    try {
      process.kill(chromePid, 0);
      alive = true;
    } catch (err) {
      alive = err?.code !== 'ESRCH';
    }
    assert.equal(alive, false, `Chrome process ${chromePid} must not remain alive after teardown`);
  }
  if (chromeUserDataDir) {
    let exists = true;
    try {
      await fs.access(chromeUserDataDir);
    } catch {
      exists = false;
    }
    assert.equal(exists, false, `Chrome temp userDataDir ${chromeUserDataDir} must be removed on teardown`);
  }
});
