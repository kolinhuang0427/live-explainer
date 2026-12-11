import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createGate } from '../plugin/lib/gate/index.mjs';
import { createVoice } from '../plugin/lib/voice/index.mjs';
import { writeWav } from '../plugin/lib/voice/wav.mjs';
import { findFfmpeg } from '../plugin/lib/chrome/find.mjs';
import { createLayoutChecker } from '../plugin/lib/chrome/layout-check.mjs';
import {
  captureSceneFrame,
  computeSegmentCacheKey,
  exportFilm,
  probeVideo,
} from '../plugin/lib/chrome/export.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';

const execFileAsync = promisify(execFile);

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

function findTopLevelMp4Atoms(buf) {
  const atoms = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (size === 1 && offset + 16 <= buf.length) {
      size = Number(buf.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      size = buf.length - offset;
    }
    if (size < 8) break;
    atoms.push({ type, offset, size });
    offset += size;
  }
  return atoms;
}

async function extractMp4FramePng(ffmpegPath, mp4Path, frameIndex, outPngPath) {
  await execFileAsync(ffmpegPath, [
    '-y',
    '-i', mp4Path,
    '-vf', `select='eq(n,${frameIndex})'`,
    '-fps_mode', 'passthrough',
    '-frames:v', '1',
    outPngPath,
  ], { maxBuffer: 10 * 1024 * 1024 });
  return fs.readFile(outPngPath);
}

async function computeFrameSsim(ffmpegPath, mp4FramePng, referencePng) {
  const { stderr } = await execFileAsync(ffmpegPath, [
    '-i', mp4FramePng,
    '-i', referencePng,
    '-lavfi', 'ssim',
    '-f', 'null',
    '-',
  ], { maxBuffer: 10 * 1024 * 1024 });
  const match = String(stderr || '').match(/All:([0-9.]+)/);
  if (!match) {
    throw new Error(`Could not parse SSIM from ffmpeg output:\n${stderr}`);
  }
  return Number.parseFloat(match[1]);
}

async function measureAudioLoudness(ffmpegPath, mediaPath) {
  const { stderr } = await execFileAsync(ffmpegPath, [
    '-y',
    '-i', mediaPath,
    '-vn',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json',
    '-f', 'null',
    '-',
  ], { maxBuffer: 10 * 1024 * 1024 });
  const text = String(stderr || '');
  const start = text.lastIndexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error(`Could not parse loudnorm JSON from ffmpeg output:\n${text}`);
  }
  const parsed = JSON.parse(text.slice(start, end + 1));
  return {
    integratedLufs: Number.parseFloat(parsed.input_i),
    truePeakDb: Number.parseFloat(parsed.input_tp),
  };
}

describe('chrome MP4 export + content-addressed segment cache + quality', () => {
  let tempDir;
  let server;
  let stageUrl;
  let ffmpegPath;
  const seenTempDirs = new Set();

  before(async () => {
    const ff = await findFfmpeg();
    assert.equal(ff.found, true, 'ffmpeg must be available for export tests');
    ffmpegPath = ff.path;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-export-test-'));
    seenTempDirs.add(tempDir);
    const srv = await startStaticPlayerServer();
    server = srv.server;
    stageUrl = `http://127.0.0.1:${srv.port}/stage.html`;
  });

  after(async () => {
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

  it('exports a title scene with real default encode settings (h264 yuv420p 1920x1080 30fps faststart, 48kHz stereo aac, SSIM >= 0.985, -18..-14 LUFS)', async () => {
    const rawDemo = JSON.parse(await fs.readFile(DEMO_FILM_PATH, 'utf8'));
    const audioDir = path.join(tempDir, 'audio-quality');
    const exportDir = path.join(tempDir, 'export-quality');
    const cacheDir = path.join(tempDir, 'voice-quality-cache');
    await fs.mkdir(audioDir, { recursive: true });
    await fs.mkdir(exportDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });

    const voice = await createVoice({ engine: 'fake', cacheDir, homeDir: tempDir });
    const layout = createLayoutChecker({
      stageUrl,
      onResourcesChange: (res) => {
        for (const d of res.tempDirs) seenTempDirs.add(d);
      },
    });

    const film = {
      id: 'quality-exp',
      title: rawDemo.title,
      root: DEMO_REPO_DIR,
      outline: rawDemo.outline,
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout,
      fs: fsSync,
    });

    const prevEnvPreset = process.env.LIVE_EXPLAINER_INTERNAL_TEST_PRESET;
    delete process.env.LIVE_EXPLAINER_INTERNAL_TEST_PRESET;

    try {
      const titleSpec = {
        chapter: rawDemo.scenes[0].chapter,
        type: 'title',
        kicker: rawDemo.scenes[0].kicker,
        title: rawDemo.scenes[0].title,
        subtitle: rawDemo.scenes[0].subtitle,
        beats: [{ say: 'Every URL shortener solves two opposite problems.' }],
      };
      const res = await gate.checkScene(titleSpec, {
        id: 's01-title-quality',
        rev: 1,
        audioDir,
      });
      assert.equal(res.ok, true, `Title scene failed gate: ${JSON.stringify(res.errors)}`);
      film.scenes.push(res.record);

      const outQuality = path.join(tempDir, 'title-default.mp4');
      const events = [];
      const expRes = await exportFilm({
        film,
        stageUrl,
        out: outQuality,
        fps: 30,
        captions: true,
        audioDir,
        exportDir,
        onProgress: (ev) => events.push(ev),
        onResourcesChange: (r) => {
          for (const d of r.tempDirs) seenTempDirs.add(d);
        },
      });

      assert.equal(expRes.hasAudio, true);
      assert.ok(expRes.bytes > 10000);
      assert.equal(events.filter((e) => e.type === 'scene-rendered').length, 1);

      const sumDurationSec = res.record.timing.durationMs / 1000;
      const probe = await probeVideo(outQuality);
      const videoStream = probe.streams.find((s) => s.codec_type === 'video');
      const audioStream = probe.streams.find((s) => s.codec_type === 'audio');

      assert.ok(videoStream, 'Expected video stream in exported MP4');
      assert.equal(videoStream.codec_name, 'h264');
      assert.equal(videoStream.pix_fmt, 'yuv420p');
      assert.equal(videoStream.width, 1920);
      assert.equal(videoStream.height, 1080);
      assert.equal(videoStream.r_frame_rate, '30/1');
      assert.equal(videoStream.avg_frame_rate, '30/1');

      assert.ok(audioStream, 'Expected audio stream in exported MP4');
      assert.equal(audioStream.codec_name, 'aac');
      assert.equal(String(audioStream.sample_rate), '48000', 'Exported AAC must be 48 kHz');
      assert.equal(audioStream.channels, 2, 'Exported AAC must be stereo (2 channels)');

      const mp4Bytes = await fs.readFile(outQuality);
      const atoms = findTopLevelMp4Atoms(mp4Bytes);
      const moovIdx = atoms.findIndex((a) => a.type === 'moov');
      const mdatIdx = atoms.findIndex((a) => a.type === 'mdat');
      assert.ok(moovIdx !== -1 && mdatIdx !== -1, 'Expected moov and mdat atoms in MP4');
      assert.ok(moovIdx < mdatIdx, `Expected +faststart (moov before mdat), got atoms: ${atoms.map((a) => a.type).join(',')}`);

      const probedDur = Number(probe.format.duration);
      assert.ok(
        Math.abs(probedDur - sumDurationSec) <= 0.5,
        `Duration ${probedDur}s should be within 0.5s of ${sumDurationSec}s`
      );

      // B1 / R12: Extract settled title frame from default-preset MP4 and verify SSIM >= 0.985 vs captured PNG
      const titleScene = film.scenes[0];
      const targetMs = Math.max(800, titleScene.timing.beats[0].endMs - 200);
      const frameIdx = Math.round((targetMs / 1000) * 30);
      const exactMs = (frameIdx * 1000) / 30;
      const refPngBuf = await captureSceneFrame({
        stageUrl,
        scene: titleScene,
        timeMs: exactMs,
        captions: true,
      });
      const refPngPath = path.join(tempDir, 'title-ref.png');
      const mp4FramePath = path.join(tempDir, 'title-mp4.png');
      await fs.writeFile(refPngPath, refPngBuf);
      await extractMp4FramePng(ffmpegPath, outQuality, frameIdx, mp4FramePath);
      const ssim = await computeFrameSsim(ffmpegPath, mp4FramePath, refPngPath);
      assert.ok(
        ssim >= 0.985,
        `Expected default-preset title scene MP4 frame SSIM >= 0.985 vs captured PNG, got ${ssim}`
      );

      // R13: Exported audio loudness must land around -16 LUFS (-18..-14) with true peak <= -1.5 dBTP
      const loudness = await measureAudioLoudness(ffmpegPath, outQuality);
      assert.ok(
        loudness.integratedLufs >= -18 && loudness.integratedLufs <= -14,
        `Expected integrated loudness between -18 and -14 LUFS, got ${loudness.integratedLufs} LUFS`
      );
      assert.ok(
        loudness.truePeakDb <= -1.5,
        `Expected true peak <= -1.5 dBTP, got ${loudness.truePeakDb} dBTP`
      );
    } finally {
      if (prevEnvPreset !== undefined) {
        process.env.LIVE_EXPLAINER_INTERNAL_TEST_PRESET = prevEnvPreset;
      }
      await layout.close().catch(() => {});
      await voice.close();
    }
  });

  it('exports a 3-scene demo subset and re-renders only the replaced scene on 2nd export while normalizing audio loudness', async () => {
    const rawDemo = JSON.parse(await fs.readFile(DEMO_FILM_PATH, 'utf8'));
    const subsetIndices = [3, 9, 0]; // section, callout, title (3 distinct demo scenes)
    const audioDir = path.join(tempDir, 'audio');
    const exportDir = path.join(tempDir, 'export-cache');
    const cacheDir = path.join(tempDir, 'voice-cache');
    await fs.mkdir(audioDir, { recursive: true });
    await fs.mkdir(exportDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });

    const voice = await createVoice({ engine: 'fake', cacheDir, homeDir: tempDir });
    const layout = createLayoutChecker({
      stageUrl,
      onResourcesChange: (res) => {
        for (const d of res.tempDirs) seenTempDirs.add(d);
      },
    });

    const film = {
      id: 'demo-exp',
      title: rawDemo.title,
      root: DEMO_REPO_DIR,
      outline: rawDemo.outline,
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout,
      fs: fsSync,
    });

    try {
      for (const i of subsetIndices) {
        const res = await gate.checkScene(rawDemo.scenes[i], {
          id: rawDemo.scenes[i].id || `s${String(i + 1).padStart(2, '0')}-${rawDemo.scenes[i].type}`,
          rev: 1,
          audioDir,
        });
        assert.equal(res.ok, true, `Demo scene ${i + 1} failed gate: ${JSON.stringify(res.errors)}`);
        film.scenes.push(res.record);
      }

      // Verify preset profile isolation in content-addressed segment cache keys
      const keyDefault = computeSegmentCacheKey({
        scene: film.scenes[0],
        fps: 30,
        captions: true,
        stageHash: 'abc',
      });
      const keyUltrafast = computeSegmentCacheKey({
        scene: film.scenes[0],
        fps: 30,
        captions: true,
        stageHash: 'abc',
        encodeProfile: 'libx264-yuv420p-crf16-ultrafast-noaq',
      });
      assert.notEqual(keyDefault, keyUltrafast, 'Test preset cache keys must not collide with real default cache keys');

      const out1 = path.join(tempDir, 'demo-1.mp4');
      const events1 = [];
      const res1 = await exportFilm({
        film,
        stageUrl,
        out: out1,
        fps: 30,
        captions: true,
        audioDir,
        exportDir,
        _preset: 'ultrafast',
        onProgress: (ev) => events1.push(ev),
        onResourcesChange: (res) => {
          for (const d of res.tempDirs) seenTempDirs.add(d);
        },
      });

      assert.equal(res1.hasAudio, true);
      assert.ok(res1.bytes > 10000);
      assert.equal(
        events1.filter((e) => e.type === 'scene-rendered').length,
        film.scenes.length
      );

      const sumDurationSec = film.scenes.reduce((acc, s) => acc + s.timing.durationMs, 0) / 1000;
      const probe = await probeVideo(out1);
      const videoStream = probe.streams.find((s) => s.codec_type === 'video');
      const audioStream = probe.streams.find((s) => s.codec_type === 'audio');

      assert.ok(videoStream, 'Expected video stream in exported MP4');
      assert.equal(videoStream.codec_name, 'h264');
      assert.equal(videoStream.pix_fmt, 'yuv420p');
      assert.equal(videoStream.width, 1920);
      assert.equal(videoStream.height, 1080);
      assert.equal(videoStream.r_frame_rate, '30/1');
      assert.equal(videoStream.avg_frame_rate, '30/1');

      assert.ok(audioStream, 'Expected audio stream in exported MP4');
      assert.equal(audioStream.codec_name, 'aac');
      assert.equal(String(audioStream.sample_rate), '48000', 'Exported AAC must be 48 kHz');
      assert.equal(audioStream.channels, 2, 'Exported AAC must be stereo (2 channels)');

      const mp4Bytes = await fs.readFile(out1);
      const atoms = findTopLevelMp4Atoms(mp4Bytes);
      const moovIdx = atoms.findIndex((a) => a.type === 'moov');
      const mdatIdx = atoms.findIndex((a) => a.type === 'mdat');
      assert.ok(moovIdx !== -1 && mdatIdx !== -1, 'Expected moov and mdat atoms in MP4');
      assert.ok(moovIdx < mdatIdx, `Expected +faststart (moov before mdat), got atoms: ${atoms.map((a) => a.type).join(',')}`);

      const probedDur = Number(probe.format.duration);
      assert.ok(
        Math.abs(probedDur - sumDurationSec) <= 0.5,
        `Duration ${probedDur}s should be within 0.5s of ${sumDurationSec}s`
      );

      // R13: Multi-scene mixed export audio loudness must land between -18 and -14 LUFS and <= -1.5 dBTP
      const loudness1 = await measureAudioLoudness(ffmpegPath, out1);
      assert.ok(
        loudness1.integratedLufs >= -18 && loudness1.integratedLufs <= -14,
        `Expected integrated loudness between -18 and -14 LUFS, got ${loudness1.integratedLufs} LUFS`
      );
      assert.ok(
        loudness1.truePeakDb <= -1.5,
        `Expected true peak <= -1.5 dBTP, got ${loudness1.truePeakDb} dBTP`
      );

      // Replace scene 0 (s04-ch2 section) with rev=2 (still gated through live layout checker) and export again
      const replacementSpec = structuredClone(rawDemo.scenes[subsetIndices[0]]);
      replacementSpec.summary = 'Updated summary for incremental export check';
      const replaced = await gate.checkScene(replacementSpec, {
        id: film.scenes[0].id,
        rev: 2,
        audioDir,
        replaceId: film.scenes[0].id,
      });
      assert.equal(replaced.ok, true, `Replaced scene failed gate: ${JSON.stringify(replaced.errors)}`);
      film.scenes[0] = replaced.record;

      const out2 = path.join(tempDir, 'demo-2.mp4');
      const events2 = [];
      const res2 = await exportFilm({
        film,
        stageUrl,
        out: out2,
        fps: 30,
        captions: true,
        audioDir,
        exportDir,
        _preset: 'ultrafast',
        onProgress: (ev) => events2.push(ev),
        onResourcesChange: (res) => {
          for (const d of res.tempDirs) seenTempDirs.add(d);
        },
      });
      assert.equal(res2.hasAudio, true);

      const rendering2 = events2.filter((e) => e.type === 'scene-rendering').map((e) => e.sceneId);
      const rendered2 = events2.filter((e) => e.type === 'scene-rendered').map((e) => e.sceneId);
      const cached2 = events2.filter((e) => e.type === 'scene-cached').map((e) => e.sceneId);
      assert.deepEqual(rendering2, [film.scenes[0].id]);
      assert.deepEqual(rendered2, [film.scenes[0].id]);
      assert.equal(cached2.length, film.scenes.length - 1);
      assert.equal(cached2.includes(film.scenes[0].id), false);

      const sumDurationSec2 = film.scenes.reduce((acc, s) => acc + s.timing.durationMs, 0) / 1000;
      const probe2 = await probeVideo(out2);
      const probedDur2 = Number(probe2.format.duration);
      assert.ok(
        Math.abs(probedDur2 - sumDurationSec2) <= 0.5,
        `2nd export duration ${probedDur2}s should be within 0.5s of ${sumDurationSec2}s`
      );
    } finally {
      await layout.close().catch(() => {});
      await voice.close();
    }
  });

  it('invalidates segment cache when a removed scene id is reused with different content or when chapter meta changes (A2)', async () => {
    const cacheDir = path.join(tempDir, 'voice-a2-cache');
    const audioDir = path.join(tempDir, 'audio-a2');
    const exportDir = path.join(tempDir, 'export-a2');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.mkdir(audioDir, { recursive: true });
    await fs.mkdir(exportDir, { recursive: true });

    const voice = await createVoice({ engine: 'fake', cacheDir, homeDir: tempDir });
    const film = {
      id: 'a2-exp',
      title: 'Cache Invalidation Film',
      outline: [{ id: 'ch1', title: 'Original Chapter Name' }],
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout: { mode: 'static', async check() { return { issues: [] }; } },
      fs: fsSync,
    });

    try {
      // 1. Add scene under id="s01-reused" at rev=1 and export
      const first = await gate.checkScene(
        {
          chapter: 'ch1',
          type: 'title',
          title: 'First Title Card',
          subtitle: 'Before removal',
          beats: [{ say: 'First title scene before removal check.' }],
        },
        { id: 's01-reused', rev: 1, audioDir }
      );
      assert.equal(first.ok, true, `First A2 scene failed gate: ${JSON.stringify(first.errors)}`);
      film.scenes = [first.record];

      const outA = path.join(tempDir, 'a2-first.mp4');
      const eventsA = [];
      await exportFilm({
        film,
        stageUrl,
        out: outA,
        fps: 10,
        captions: true,
        audioDir,
        exportDir,
        _preset: 'ultrafast',
        onProgress: (ev) => eventsA.push(ev),
        onResourcesChange: (res) => {
          for (const d of res.tempDirs) seenTempDirs.add(d);
        },
      });
      assert.deepEqual(eventsA.filter((e) => e.type === 'scene-rendered').map((e) => e.sceneId), ['s01-reused']);

      // 2. Remove scene and add a DIFFERENT scene under the exact same id="s01-reused" (even at rev=1!)
      film.scenes = [];
      const second = await gate.checkScene(
        {
          chapter: 'ch1',
          type: 'callout',
          value: '99%',
          label: 'Replacement Scene',
          text: 'Different scene added under the same id.',
          beats: [{ say: 'Replacement callout scene with different visuals and length.' }],
        },
        { id: 's01-reused', rev: 1, audioDir }
      );
      assert.equal(second.ok, true, `Second A2 scene failed gate: ${JSON.stringify(second.errors)}`);
      film.scenes = [second.record];

      const outB = path.join(tempDir, 'a2-second.mp4');
      const eventsB = [];
      await exportFilm({
        film,
        stageUrl,
        out: outB,
        fps: 10,
        captions: true,
        audioDir,
        exportDir,
        _preset: 'ultrafast',
        onProgress: (ev) => eventsB.push(ev),
        onResourcesChange: (res) => {
          for (const d of res.tempDirs) seenTempDirs.add(d);
        },
      });
      assert.deepEqual(eventsB.filter((e) => e.type === 'scene-rendered').map((e) => e.sceneId), ['s01-reused']);
      assert.deepEqual(eventsB.filter((e) => e.type === 'scene-cached'), []);

      const probeA = await probeVideo(outA);
      const probeB = await probeVideo(outB);
      assert.ok(
        Math.abs(Number(probeA.format.duration) - first.record.timing.durationMs / 1000) <= 0.5,
        'First export duration must match first scene'
      );
      assert.ok(
        Math.abs(Number(probeB.format.duration) - second.record.timing.durationMs / 1000) <= 0.5,
        'Second export duration must match second scene'
      );

      const frameA = await extractMp4FramePng(ffmpegPath, outA, 15, path.join(tempDir, 'a2-frameA.png'));
      const frameB = await extractMp4FramePng(ffmpegPath, outB, 15, path.join(tempDir, 'a2-frameB.png'));
      assert.notEqual(
        Buffer.compare(frameA, frameB),
        0,
        'Exported frames must differ when a removed scene id is reused for a different scene'
      );

      // 3. Chapter rename (meta.chapterTitle changes while id/rev/spec/timing stay identical) must invalidate cache
      film.scenes[0] = {
        ...film.scenes[0],
        meta: { ...film.scenes[0].meta, chapterTitle: 'Renamed Chapter Title' },
      };
      const outC = path.join(tempDir, 'a2-renamed.mp4');
      const eventsC = [];
      await exportFilm({
        film,
        stageUrl,
        out: outC,
        fps: 10,
        captions: true,
        audioDir,
        exportDir,
        _preset: 'ultrafast',
        onProgress: (ev) => eventsC.push(ev),
        onResourcesChange: (res) => {
          for (const d of res.tempDirs) seenTempDirs.add(d);
        },
      });
      assert.deepEqual(
        eventsC.filter((e) => e.type === 'scene-rendered').map((e) => e.sceneId),
        ['s01-reused'],
        'Chapter rename in meta must invalidate segment cache'
      );
      assert.deepEqual(eventsC.filter((e) => e.type === 'scene-cached'), []);
    } finally {
      await voice.close();
    }
  });

  it('produces byte-identical captures for a sampled frame rendered twice', async () => {
    const cacheDir = path.join(tempDir, 'voice-det-cache');
    await fs.mkdir(cacheDir, { recursive: true });
    const voice = await createVoice({ engine: 'none', cacheDir, homeDir: tempDir });
    const film = {
      id: 'det-exp',
      title: 'Deterministic Frame Export',
      outline: [{ id: 'ch1', title: 'Overview' }],
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout: { mode: 'static', async check() { return { issues: [] }; } },
      fs: fsSync,
    });

    try {
      const res = await gate.checkScene(
        {
          chapter: 'ch1',
          type: 'bullets',
          heading: 'Deterministic export pipeline',
          items: [
            { text: 'Pure timeline seek', detail: 'Every pixel depends only on timestamp.' },
            { text: 'Byte-identical PNGs', detail: 'Two renders of the same frame match exactly.' },
          ],
          beats: [
            { say: 'First, every rendered frame depends solely on the scene timestamp.' },
            { say: 'Second, capturing the same timestamp twice produces identical PNG bytes.' },
          ],
        },
        { id: 's01-bullets', rev: 1 }
      );
      assert.equal(res.ok, true, `Scene failed gate: ${JSON.stringify(res.errors)}`);

      const sampleMs = res.record.timing.beats[1].endMs - 200;
      const [frameA, frameB] = await Promise.all([
        captureSceneFrame({ stageUrl, scene: res.record, timeMs: sampleMs, captions: true }),
        captureSceneFrame({ stageUrl, scene: res.record, timeMs: sampleMs, captions: true }),
      ]);

      assert.equal(frameA.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(Buffer.compare(frameA, frameB), 0, 'Expected byte-identical PNG captures across two renders');
    } finally {
      await voice.close();
    }
  });

  it('aborts an in-flight export cleanly on AbortSignal with zero leaked processes or temp dirs (A4)', async () => {
    const cacheDir = path.join(tempDir, 'voice-abort-cache');
    await fs.mkdir(cacheDir, { recursive: true });
    const voice = await createVoice({ engine: 'none', cacheDir, homeDir: tempDir });
    const film = {
      id: 'abort-exp',
      title: 'Aborted Export',
      outline: [{ id: 'ch1', title: 'Intro' }],
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout: { mode: 'static', async check() { return { issues: [] }; } },
      fs: fsSync,
    });

    const exportResources = new Set();
    let finalResourceState = null;

    try {
      const res = await gate.checkScene(
        {
          chapter: 'ch1',
          type: 'title',
          title: 'Abort Export Test',
          beats: [{ say: 'This export will be aborted mid-render to verify clean teardown.' }],
        },
        { id: 's01-abort', rev: 1 }
      );
      assert.equal(res.ok, true);
      film.scenes.push(res.record);

      const ac = new AbortController();
      await assert.rejects(
        () => exportFilm({
          film,
          stageUrl,
          out: path.join(tempDir, 'aborted.mp4'),
          fps: 30,
          captions: true,
          exportDir: path.join(tempDir, 'export-abort'),
          _preset: 'ultrafast',
          signal: ac.signal,
          onProgress: (ev) => {
            if (ev.type === 'scene-rendering') {
              setTimeout(() => ac.abort(), 150);
            }
          },
          onResourcesChange: (r) => {
            finalResourceState = r;
            for (const d of r.tempDirs) {
              exportResources.add(d);
              seenTempDirs.add(d);
            }
          },
        }),
        (err) => err && (err.code === 'EXPORT_ABORTED' || /abort/i.test(err.message))
      );

      assert.deepEqual(finalResourceState?.pids || [], []);
      assert.deepEqual(finalResourceState?.tempDirs || [], []);
      assertNoLeakedProcessesAndDirs({
        patterns: [...exportResources],
        tempDirs: [...exportResources],
      });
    } finally {
      await voice.close();
    }
  });

  it('exports video with no audio stream when voice is none and handles all-silence WAV without loudnorm failure', async () => {
    const cacheDir = path.join(tempDir, 'voice-none-cache');
    await fs.mkdir(cacheDir, { recursive: true });
    const voice = await createVoice({ engine: 'none', cacheDir, homeDir: tempDir });
    const film = {
      id: 'none-exp',
      title: 'Silent Export',
      outline: [{ id: 'ch1', title: 'Intro' }],
      scenes: [],
    };
    const gate = createGate({
      film,
      voice,
      layout: { mode: 'static', async check() { return { issues: [] }; } },
      fs: fsSync,
    });

    try {
      const res = await gate.checkScene(
        {
          chapter: 'ch1',
          type: 'title',
          title: 'Silent Film Title',
          beats: [{ say: 'Silent export with none voice engine.' }],
        },
        { id: 's01-title', rev: 1 }
      );
      assert.equal(res.ok, true, `Silent scene failed gate: ${JSON.stringify(res.errors)}`);
      film.scenes.push(res.record);

      const outSilent = path.join(tempDir, 'silent.mp4');
      const expRes = await exportFilm({
        film,
        stageUrl,
        out: outSilent,
        fps: 10,
        captions: false,
        exportDir: path.join(tempDir, 'export-none'),
        _preset: 'ultrafast',
        onResourcesChange: (r) => {
          for (const d of r.tempDirs) seenTempDirs.add(d);
        },
      });
      assert.equal(expRes.hasAudio, false);

      const probe = await probeVideo(outSilent);
      const videoStream = probe.streams.find((s) => s.codec_type === 'video');
      const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
      assert.ok(videoStream, 'Expected video stream in silent MP4');
      assert.equal(videoStream.codec_name, 'h264');
      assert.equal(videoStream.pix_fmt, 'yuv420p');
      assert.equal(videoStream.width, 1920);
      assert.equal(videoStream.height, 1080);
      assert.equal(audioStream, undefined, 'Expected no audio stream for voice=none');

      // Also verify all-silence WAV (loudnorm pass 1 returns -inf) skips loudnorm cleanly
      const silenceWav = path.join(tempDir, 'all-silence.wav');
      await writeWav(silenceWav, new Int16Array(24000 * 2), 24000);
      const silentAudioFilm = {
        ...film,
        scenes: [{ ...res.record, wavPath: silenceWav }],
      };
      const outSilentWav = path.join(tempDir, 'silent-wav.mp4');
      const expSilentWav = await exportFilm({
        film: silentAudioFilm,
        stageUrl,
        out: outSilentWav,
        fps: 10,
        captions: false,
        exportDir: path.join(tempDir, 'export-none'),
        _preset: 'ultrafast',
        onResourcesChange: (r) => {
          for (const d of r.tempDirs) seenTempDirs.add(d);
        },
      });
      assert.equal(expSilentWav.hasAudio, true);
      const probeSilentWav = await probeVideo(outSilentWav);
      const silentAudioStream = probeSilentWav.streams.find((s) => s.codec_type === 'audio');
      assert.ok(silentAudioStream, 'Expected stereo 48kHz AAC audio stream even for all-silence WAV');
      assert.equal(silentAudioStream.codec_name, 'aac');
      assert.equal(String(silentAudioStream.sample_rate), '48000');
      assert.equal(silentAudioStream.channels, 2);
    } finally {
      await voice.close();
    }
  });
});
