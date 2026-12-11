#!/usr/bin/env node
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGate } from '../plugin/lib/gate/index.mjs';
import { createVoice } from '../plugin/lib/voice/index.mjs';
import { createLayoutChecker } from '../plugin/lib/chrome/layout-check.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLAYER_DIR = path.join(ROOT, 'plugin', 'player');
const DEMO_FILM_PATH = path.join(ROOT, 'plugin', 'demo', 'film.json');
const DEMO_REPO_DIR = path.join(ROOT, 'plugin', 'demo', 'sample-repo');
const OUT_DIR = path.join(ROOT, 'qa', 'out');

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
        'X-Content-Type-Options': 'nosniff',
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

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function main() {
  const rawDemo = JSON.parse(await fs.readFile(DEMO_FILM_PATH, 'utf8'));
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-qa-screens-'));
  const audioDir = path.join(tempDir, 'audio');
  const cacheDir = path.join(tempDir, 'voice-cache');
  await fs.mkdir(audioDir, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const { server, port } = await startStaticPlayerServer();
  const stageUrl = `http://127.0.0.1:${port}/stage.html?captions=1`;

  const voice = await createVoice({
    engine: 'fake',
    cacheDir,
    homeDir: tempDir,
  });
  const layout = createLayoutChecker({ stageUrl });

  const film = {
    id: 'demo-qa',
    title: rawDemo.title,
    subtitle: rawDemo.subtitle || '',
    root: DEMO_REPO_DIR,
    outline: rawDemo.outline,
    scenes: [],
  };

  let chrome = null;

  try {
    if (layout.mode !== 'chrome') {
      throw new Error('Chrome is required for qa:screens');
    }

    const gate = createGate({ film, voice, layout, fs: fsSync });
    const records = [];
    for (let i = 0; i < rawDemo.scenes.length; i++) {
      const sceneSpec = rawDemo.scenes[i];
      const res = await gate.checkScene(sceneSpec, {
        id: sceneSpec.id || `s${String(i + 1).padStart(2, '0')}-${sceneSpec.type}`,
        rev: 1,
        audioDir,
      });
      if (!res.ok) {
        throw new Error(`Demo scene ${i + 1} (${sceneSpec.type}) failed gate: ${JSON.stringify(res.errors)}`);
      }
      film.scenes.push(res.record);
      records.push(res.record);
    }

    await layout.close();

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
    if (!ready) {
      throw new Error('Stage page did not become ready');
    }

    const entries = [];
    for (let sIdx = 0; sIdx < records.length; sIdx++) {
      const rec = records[sIdx];
      const nn = String(sIdx + 1).padStart(2, '0');
      await chrome.evaluate(`window.__lx.load(${JSON.stringify(rec)})`);

      for (let bIdx = 0; bIdx < rec.timing.beats.length; bIdx++) {
        const beat = rec.timing.beats[bIdx];
        await chrome.evaluate(
          `(async () => {
            window.__lx.seek(${beat.endMs});
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          })()`
        );
        const fileName = `${nn}-${rec.type}-b${bIdx + 1}.png`;
        const outFile = path.join(OUT_DIR, fileName);
        const png = await chrome.screenshot({ format: 'png' });
        await fs.writeFile(outFile, png);
        entries.push({
          sceneIndex: sIdx + 1,
          sceneId: rec.id,
          type: rec.type,
          beat: bIdx + 1,
          endMs: beat.endMs,
          file: fileName,
          caption: beat.caption || '',
        });
      }
    }

    const cardsHtml = entries
      .map(
        (e) =>
          `<figure class="card">` +
          `<a href="${escapeHtml(e.file)}"><img src="${escapeHtml(e.file)}" loading="lazy" alt="${escapeHtml(e.file)}"></a>` +
          `<figcaption><strong>#${e.sceneIndex} ${escapeHtml(e.type)}</strong> · beat ${e.beat} (${e.endMs} ms)<br>` +
          `<span class="cap">${escapeHtml(e.caption)}</span></figcaption>` +
          `</figure>`
      )
      .join('\n');

    const contactSheetHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Live Explainer QA Contact Sheet</title>
<style>
  body { margin: 0; padding: 32px; background: #0b0e14; color: #e9ecf2; font: 14px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; }
  h1 { margin: 0 0 8px; font-size: 24px; }
  p { margin: 0 0 24px; color: #98a2b3; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(440px, 1fr)); gap: 20px; }
  .card { margin: 0; background: #151b28; border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; overflow: hidden; }
  .card img { display: block; width: 100%; height: auto; background: #0b0e14; }
  .card figcaption { padding: 12px 14px; }
  .cap { color: #98a2b3; font-size: 12px; }
</style>
</head>
<body>
<h1>${escapeHtml(film.title)} — QA Contact Sheet</h1>
<p>${records.length} scenes, ${entries.length} beat screenshots, 0 layout issues</p>
<div class="grid">
${cardsHtml}
</div>
</body>
</html>
`;

    const contactSheetPath = path.join(OUT_DIR, 'contact-sheet.html');
    await fs.writeFile(contactSheetPath, contactSheetHtml, 'utf8');

    console.log(JSON.stringify({
      ok: true,
      scenes: records.length,
      screenshots: entries.length,
      layoutIssues: 0,
      outDir: OUT_DIR,
      contactSheet: contactSheetPath,
      files: entries.map((e) => e.file),
    }, null, 2));
  } finally {
    if (chrome) await chrome.close().catch(() => {});
    await layout.close().catch(() => {});
    await voice.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
