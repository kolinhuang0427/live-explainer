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
import { exportFilm, probeVideo } from '../plugin/lib/chrome/export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLAYER_DIR = path.join(ROOT, 'plugin', 'player');
const DEMO_FILM_PATH = path.join(ROOT, 'plugin', 'demo', 'film.json');
const DEMO_REPO_DIR = path.join(ROOT, 'plugin', 'demo', 'sample-repo');
const OUT_DIR = path.join(ROOT, 'qa', 'out');
const OUT_MP4 = path.join(OUT_DIR, 'demo.mp4');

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

async function main() {
  const rawDemo = JSON.parse(await fs.readFile(DEMO_FILM_PATH, 'utf8'));
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-demo-export-'));
  const audioDir = path.join(tempDir, 'audio');
  const exportDir = path.join(tempDir, 'export');
  const cacheDir = path.join(tempDir, 'voice-cache');
  await fs.mkdir(audioDir, { recursive: true });
  await fs.mkdir(exportDir, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const { server, port } = await startStaticPlayerServer();
  const stageUrl = `http://127.0.0.1:${port}/stage.html`;

  const engine = process.env.LIVE_EXPLAINER_DEMO_VOICE || (process.platform === 'darwin' ? 'say' : 'fake');
  const voice = await createVoice({
    engine,
    cacheDir,
    homeDir: tempDir,
  });
  const layout = createLayoutChecker({ stageUrl });

  const film = {
    id: 'demo-export',
    title: rawDemo.title,
    subtitle: rawDemo.subtitle || '',
    root: DEMO_REPO_DIR,
    outline: rawDemo.outline,
    scenes: [],
  };

  try {
    const gate = createGate({ film, voice, layout, fs: fsSync });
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
    }

    await layout.close();

    const exportStartedAt = Date.now();
    const exportRes = await exportFilm({
      film,
      stageUrl,
      out: OUT_MP4,
      fps: 30,
      captions: true,
      audioDir,
      exportDir,
      onProgress: (ev) => {
        process.stderr.write(`${JSON.stringify(ev)}\n`);
      },
    });
    const exportElapsedMs = Date.now() - exportStartedAt;

    const probe = await probeVideo(OUT_MP4);
    const streamSummary = (probe.streams || []).map((s) => ({
      index: s.index,
      codec_type: s.codec_type,
      codec_name: s.codec_name,
      width: s.width,
      height: s.height,
      pix_fmt: s.pix_fmt,
      r_frame_rate: s.r_frame_rate,
      avg_frame_rate: s.avg_frame_rate,
      sample_rate: s.sample_rate,
      channels: s.channels,
      bit_rate: s.bit_rate,
      duration: s.duration,
    }));

    console.log(JSON.stringify({
      ok: true,
      export: { ...exportRes, exportElapsedMs },
      format: {
        format_name: probe.format?.format_name,
        duration: probe.format?.duration,
        size: probe.format?.size,
        bit_rate: probe.format?.bit_rate,
      },
      streams: streamSummary,
    }, null, 2));
  } finally {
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
