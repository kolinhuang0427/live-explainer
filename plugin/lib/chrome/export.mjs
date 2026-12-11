import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findChrome, findFfmpeg, findFfprobe } from './find.mjs';
import { launchChrome } from './session.mjs';
import { getPlayerDir } from '../paths.mjs';
import { joinSceneAudio } from '../voice/wav.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_X264_PRESET = 'medium';
const ALLOWED_X264_PRESETS = new Set([
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
]);
const INTERNAL_TEST_PRESET_ENV = 'LIVE_EXPLAINER_INTERNAL_TEST_PRESET';
const LOUDNORM_TARGET = 'I=-16:TP=-1.5:LRA=11';

function resolveEncodePreset(_preset) {
  const raw = typeof _preset === 'string' && _preset.trim()
    ? _preset.trim()
    : (typeof process.env[INTERNAL_TEST_PRESET_ENV] === 'string' &&
        process.env[INTERNAL_TEST_PRESET_ENV].trim()
      ? process.env[INTERNAL_TEST_PRESET_ENV].trim()
      : DEFAULT_X264_PRESET);
  return ALLOWED_X264_PRESETS.has(raw) ? raw : DEFAULT_X264_PRESET;
}

function buildEncodeProfile(preset = DEFAULT_X264_PRESET) {
  const aqTag = preset === 'ultrafast' ? 'noaq' : 'aq3';
  return `libx264-yuv420p-crf16-${preset}-${aqTag}`;
}

function parseLoudnormStats(stderrText) {
  const text = String(stderrText || '');
  const start = text.lastIndexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const required = ['input_i', 'input_lra', 'input_tp', 'input_thresh', 'target_offset'];
  for (const key of required) {
    const num = Number(parsed?.[key]);
    if (!Number.isFinite(num)) return null;
  }
  if (Number(parsed.input_i) <= -70) {
    return null;
  }
  return {
    input_i: String(parsed.input_i),
    input_lra: String(parsed.input_lra),
    input_tp: String(parsed.input_tp),
    input_thresh: String(parsed.input_thresh),
    target_offset: String(parsed.target_offset),
  };
}

function safeSlug(id) {
  return String(id || 'scene').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function normalizeCaptions(captions) {
  if (typeof captions === 'string') {
    const lower = captions.trim().toLowerCase();
    return lower !== 'off' && lower !== 'false' && lower !== '0';
  }
  return captions !== false;
}

function buildStageUrl(stageUrl, captions) {
  const url = new URL(stageUrl);
  url.searchParams.set('captions', captions ? '1' : '0');
  return url.toString();
}

function escapeConcatPath(filePath) {
  return filePath.replace(/'/g, "'\\''");
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(k)}:${stableStringify(v)}`);
  }
  return `{${pairs.join(',')}}`;
}

async function collectFilesSorted(rootDir, baseRel = '') {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = [];
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await collectFilesSorted(full, rel)));
    } else if (entry.isFile()) {
      files.push({ rel, full });
    }
  }
  return files;
}

/**
 * Compute a deterministic SHA-256 hash covering stage.html, stage/, and vendor/ source files.
 */
export async function computeStageSourceHash(playerDir = getPlayerDir()) {
  const hash = crypto.createHash('sha256');
  const stageHtmlPath = path.join(playerDir, 'stage.html');
  const targets = [];

  try {
    const st = await fs.stat(stageHtmlPath);
    if (st.isFile()) {
      targets.push({ rel: 'stage.html', full: stageHtmlPath });
    }
  } catch {
    // ignore
  }

  const stageFiles = await collectFilesSorted(path.join(playerDir, 'stage'), 'stage');
  const vendorFiles = await collectFilesSorted(path.join(playerDir, 'vendor'), 'vendor');
  targets.push(...stageFiles, ...vendorFiles);
  targets.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  for (const item of targets) {
    hash.update(item.rel);
    hash.update('\0');
    hash.update(await fs.readFile(item.full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Compute a content-addressed cache key from everything that affects rendered pixels.
 */
export function computeSegmentCacheKey({
  scene,
  fps,
  captions,
  stageHash,
  encodeProfile = buildEncodeProfile(DEFAULT_X264_PRESET),
}) {
  const payload = {
    encodeProfile,
    stageHash: stageHash || '',
    type: scene?.type ?? null,
    spec: scene?.spec ?? null,
    timing: scene?.timing ?? null,
    meta: scene?.meta ?? null,
    fps,
    captions: normalizeCaptions(captions),
  };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

async function moveFile(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fs.copyFile(src, dest);
    await fs.unlink(src).catch(() => {});
  }
}

async function waitForStageReady(sess, timeoutMs = 15000) {
  const ready = await sess.evaluate(
    `(async () => {
      const deadline = performance.now() + ${timeoutMs};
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
    })()`,
    { timeoutMs: timeoutMs + 5000 }
  );
  if (!ready) {
    throw new Error('Stage page did not become ready for export');
  }
}

async function resolveSceneAudioPath({ scene, idx, audioDir, stageUrl, tempDir }) {
  const directCandidates = [scene.audioPath, scene.wavPath].filter(Boolean);
  for (const candidate of directCandidates) {
    try {
      const st = await fs.stat(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
      // try next
    }
  }

  const fileName = scene.audioFile || (scene.audioUrl ? path.basename(scene.audioUrl) : null);
  if (fileName && audioDir) {
    const candidate = path.join(audioDir, fileName);
    try {
      const st = await fs.stat(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
      // try HTTP fallback
    }
  }

  if (scene.audioUrl && stageUrl) {
    const stageOrigin = new URL(stageUrl).origin;
    const resolvedUrl = new URL(scene.audioUrl, stageUrl);
    if (resolvedUrl.origin === stageOrigin) {
      const resp = await fetch(resolvedUrl);
      if (resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > 0) {
          const dlPath = path.join(tempDir, `scene-audio-${idx}.wav`);
          await fs.writeFile(dlPath, buf);
          return dlPath;
        }
      }
    }
  }

  return null;
}

function makeAbortError(message = 'Export aborted') {
  const err = new Error(message);
  err.code = 'EXPORT_ABORTED';
  return err;
}

async function captureSceneFrames({
  session,
  scene,
  fps,
  tempDir,
  sceneIndex,
  onFrame,
  shouldAbort,
}) {
  if (shouldAbort && shouldAbort()) {
    throw makeAbortError();
  }

  const durationMs = Math.max(0, Number(scene?.timing?.durationMs || 0));
  const frameCount = Math.max(1, Math.round((durationMs / 1000) * fps));
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const segFramesDir = path.join(tempDir, `seg-${sceneIndex}-${nonce}`);
  await fs.mkdir(segFramesDir, { recursive: true });

  try {
    await session.evaluate(
      `(async () => {
        await window.__lx.load(${JSON.stringify(scene)});
      })()`
    );

    if (shouldAbort && shouldAbort()) {
      throw makeAbortError();
    }

    await session.evaluate(
      `(async () => {
        window.__lxSnapDom = () => {
          const root = document.getElementById('stage-root') || document.body;
          const out = [];
          const stack = [root];
          while (stack.length > 0) {
            const node = stack.pop();
            if (node.nodeType === 3) {
              out.push('#', node.nodeValue || '');
            } else if (node.nodeType === 1) {
              out.push('<', node.tagName);
              const attrs = node.attributes;
              for (let a = 0; a < attrs.length; a++) {
                out.push(attrs[a].name, '=', attrs[a].value);
              }
              const children = node.childNodes;
              for (let c = children.length - 1; c >= 0; c--) {
                stack.push(children[c]);
              }
            }
          }
          return out.join('\\x01');
        };
        window.__lx.seek(0);
        window.__lxPrevSig = window.__lxSnapDom();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`
    );

    let frameIdx = 0;
    let uniqueIdx = 0;
    let currentPng = await session.screenshot({ format: 'png', optimizeForSpeed: true });
    const runs = [];

    while (frameIdx < frameCount) {
      if (shouldAbort && shouldAbort()) {
        throw makeAbortError();
      }

      const fileName = `f${String(uniqueIdx++).padStart(5, '0')}.png`;
      const pngPath = path.join(segFramesDir, fileName);
      const writePromise = fs.writeFile(pngPath, currentPng);

      const nextFrame = await session.evaluate(
        `(async () => {
          const prev = window.__lxPrevSig;
          for (let j = ${frameIdx + 1}; j < ${frameCount}; j++) {
            window.__lx.seek((j * 1000) / ${fps});
            const sig = window.__lxSnapDom();
            if (sig !== prev) {
              window.__lxPrevSig = sig;
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              return j;
            }
          }
          return ${frameCount};
        })()`
      );

      await writePromise;

      const repeatCount = nextFrame - frameIdx;
      runs.push({ fileName, repeatCount });
      if (onFrame) {
        onFrame(nextFrame, frameCount);
      }

      frameIdx = nextFrame;
      if (frameIdx < frameCount) {
        if (shouldAbort && shouldAbort()) {
          throw makeAbortError();
        }
        currentPng = await session.screenshot({ format: 'png', optimizeForSpeed: true });
      }
    }

    if (shouldAbort && shouldAbort()) {
      throw makeAbortError();
    }

    const lines = ['ffconcat version 1.0'];
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      const isLast = i === runs.length - 1;
      // Pad the final entry slightly so -frames:v stops cleanly on exact CFR tick boundaries
      const durSec = (run.repeatCount / fps + (isLast ? 0.1 : 0)).toFixed(9);
      lines.push(`file '${escapeConcatPath(run.fileName)}'`);
      lines.push(`duration ${durSec}`);
    }
    if (runs.length > 0) {
      lines.push(`file '${escapeConcatPath(runs[runs.length - 1].fileName)}'`);
    }
    const listPath = path.join(segFramesDir, 'frames.txt');
    await fs.writeFile(listPath, `${lines.join('\n')}\n`, 'utf8');

    return { segFramesDir, listPath, frameCount, nonce };
  } catch (err) {
    await fs.rm(segFramesDir, { recursive: true, force: true }).catch(() => {});
    if (shouldAbort && shouldAbort() && err?.code !== 'EXPORT_ABORTED') {
      throw makeAbortError();
    }
    throw err;
  }
}

async function encodeSceneSegment({
  ffmpegPath,
  fps,
  outSegmentPath,
  segFramesDir,
  listPath,
  frameCount,
  nonce,
  threads,
  preset = DEFAULT_X264_PRESET,
  shouldAbort,
  runFfmpeg,
}) {
  const tmpSegmentPath = `${outSegmentPath}.tmp.${nonce}.mp4`;
  try {
    if (shouldAbort && shouldAbort()) {
      throw makeAbortError();
    }

    const timescale = Math.max(1000, Math.round(fps * 1000));
    const ffmpegArgs = [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-vf', `format=yuv420p,fps=${fps}:round=near`,
      '-fps_mode', 'cfr',
      '-frames:v', String(frameCount),
      '-c:v', 'libx264',
      '-preset', preset,
      '-pix_fmt', 'yuv420p',
      '-crf', '16',
    ];
    if (preset !== 'ultrafast') {
      ffmpegArgs.push('-x264-params', 'aq-mode=3');
    }
    ffmpegArgs.push(
      '-threads', String(threads),
      '-r', String(fps),
      '-video_track_timescale', String(timescale),
      '-movie_timescale', String(timescale),
      '-movflags', '+faststart',
      '-an',
      tmpSegmentPath
    );

    await runFfmpeg(ffmpegPath, ffmpegArgs);

    if (shouldAbort && shouldAbort()) {
      throw makeAbortError();
    }

    await moveFile(tmpSegmentPath, outSegmentPath);
    return frameCount;
  } catch (err) {
    await fs.rm(tmpSegmentPath, { force: true }).catch(() => {});
    if (shouldAbort && shouldAbort() && err?.code !== 'EXPORT_ABORTED') {
      throw makeAbortError();
    }
    throw err;
  } finally {
    await fs.rm(segFramesDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Capture a single 1920x1080 PNG frame of a scene at `timeMs` using the exact
 * export capture pipeline (for determinism checks and QA verification).
 */
export async function captureSceneFrame({
  stageUrl,
  scene,
  timeMs = 0,
  captions = true,
  chromePath,
  signal,
} = {}) {
  if (!stageUrl) {
    throw new Error('stageUrl is required to capture a scene frame');
  }
  if (!scene || typeof scene !== 'object') {
    throw new Error('scene record is required to capture a scene frame');
  }
  const captionsEnabled = normalizeCaptions(captions);
  const targetStageUrl = buildStageUrl(stageUrl, captionsEnabled);
  const sess = await launchChrome({
    chromePath,
    width: 1920,
    height: 1080,
    autoplay: false,
    launchTimeoutMs: 30000,
    commandTimeoutMs: 60000,
    signal,
  });
  try {
    await sess.navigate(targetStageUrl, { waitForLoad: true, timeoutMs: 60000 });
    await waitForStageReady(sess, 30000);
    await sess.evaluate(
      `(async () => {
        await window.__lx.load(${JSON.stringify(scene)});
        window.__lx.seek(${Number(timeMs) || 0});
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`
    );
    return await sess.screenshot({ format: 'png', optimizeForSpeed: true });
  } finally {
    await sess.close().catch(() => {});
  }
}

/**
 * Export a film to MP4 using headless Chrome frame capture + ffmpeg H.264/AAC muxing.
 * Segment cache keys cover everything affecting pixels (spec, timing, meta, fps, captions, stageHash).
 */
export async function exportFilm({
  film,
  stageUrl,
  out,
  fps = 30,
  captions = true,
  audioDir,
  exportDir,
  signal,
  onProgress,
  onResourcesChange,
  _preset,
} = {}) {
  if (signal?.aborted) {
    throw makeAbortError();
  }
  if (!film || !Array.isArray(film.scenes) || film.scenes.length === 0) {
    const err = new Error('Cannot export an empty film with no ready scenes');
    err.code = 'EXPORT_EMPTY_FILM';
    throw err;
  }
  if (!out) {
    const err = new Error('Output path "out" is required');
    err.code = 'EXPORT_INVALID_ARGS';
    throw err;
  }
  if (!stageUrl) {
    const err = new Error('stageUrl is required for export');
    err.code = 'EXPORT_INVALID_ARGS';
    throw err;
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    const err = new Error(`Invalid fps: ${fps}`);
    err.code = 'EXPORT_INVALID_ARGS';
    throw err;
  }

  const [chromeInfo, ffmpegInfo, stageHash] = await Promise.all([
    findChrome(),
    findFfmpeg(),
    computeStageSourceHash(),
  ]);

  if (signal?.aborted) {
    throw makeAbortError();
  }
  if (!chromeInfo.found || !chromeInfo.path) {
    const err = new Error('Chrome/Chromium is required to export video');
    err.code = 'EXPORT_MISSING_CHROME';
    throw err;
  }
  if (!ffmpegInfo.found || !ffmpegInfo.path) {
    const err = new Error('ffmpeg is required to export video');
    err.code = 'EXPORT_MISSING_FFMPEG';
    throw err;
  }

  const emit = (event) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(event);
      } catch {
        // ignore observer errors
      }
    }
  };

  const captionsEnabled = normalizeCaptions(captions);
  const resolvedPreset = resolveEncodePreset(_preset);
  const encodeProfile = buildEncodeProfile(resolvedPreset);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-export-'));
  const cacheBaseDir = exportDir || film.exportDir || path.join(tempDir, 'cache');
  const resolvedAudioDir = audioDir || film.audioDir || null;
  const segmentsDir = path.join(cacheBaseDir, 'segments');
  await fs.mkdir(segmentsDir, { recursive: true });

  const trackedResources = new Map();
  const trackedTempDirs = new Set([tempDir]);
  const activeFfmpegProcs = new Set();

  function getResources() {
    const children = [...trackedResources.values()];
    const pids = [...new Set(children.map((c) => c.pid).filter((p) => Number.isInteger(p) && p > 0))];
    const tempDirs = [
      ...new Set([
        ...trackedTempDirs,
        ...children.map((c) => c.userDataDir).filter(Boolean),
      ]),
    ];
    return { pids, tempDirs, children };
  }

  function notifyResources() {
    if (typeof onResourcesChange === 'function') {
      try {
        onResourcesChange(getResources());
      } catch {
        // ignore
      }
    }
  }

  function trackChild(key, info) {
    trackedResources.set(key, info);
    notifyResources();
  }

  function untrackChild(key) {
    if (trackedResources.delete(key)) {
      notifyResources();
    }
  }

  function registerFfmpegProc(proc) {
    activeFfmpegProcs.add(proc);
    if (proc.pid) {
      trackChild(`ffmpeg:${proc.pid}`, { pid: proc.pid, kind: 'ffmpeg', userDataDir: null });
    }
  }

  function unregisterFfmpegProc(proc) {
    activeFfmpegProcs.delete(proc);
    if (proc.pid) {
      untrackChild(`ffmpeg:${proc.pid}`);
    }
  }

  function killActiveFfmpeg() {
    for (const proc of [...activeFfmpegProcs]) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }

  function runTrackedFfmpeg(ffmpegPath, args) {
    if (aborted || signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    return new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      registerFfmpegProc(proc);

      let stderrText = '';
      proc.stderr.on('data', (chunk) => {
        stderrText += chunk.toString('utf8');
      });

      proc.once('error', (err) => {
        unregisterFfmpegProc(proc);
        reject(err);
      });
      proc.once('exit', (code, sig) => {
        unregisterFfmpegProc(proc);
        if (aborted || signal?.aborted) {
          reject(makeAbortError());
        } else if (code === 0) {
          resolve({ stderr: stderrText });
        } else {
          const err = new Error(
            `ffmpeg failed (code=${code}, signal=${sig}): ${stderrText.trim().slice(-800)}`
          );
          err.code = 'EXPORT_FFMPEG_FAILED';
          reject(err);
        }
      });
    });
  }

  notifyResources();

  const targetStageUrl = buildStageUrl(stageUrl, captionsEnabled);
  const totalScenes = film.scenes.length;

  emit({
    type: 'start',
    scenes: totalScenes,
    fps,
    captions: captionsEnabled,
    out,
  });

  const sessions = new Set();
  const abortController = new AbortController();
  let aborted = false;

  const onExternalAbort = () => {
    aborted = true;
    abortController.abort();
    killActiveFfmpeg();
    for (const sess of [...sessions]) {
      sess.close().catch(() => {});
    }
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const onExportProcessExit = () => {
    killActiveFfmpeg();
    try {
      fsSync.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };
  process.once('exit', onExportProcessExit);

  let totalFrames = 0;
  const segmentPaths = new Array(totalScenes);
  const sceneFrameCounts = new Array(totalScenes);
  const uncachedTasks = [];

  async function openStageSession() {
    if (aborted || signal?.aborted) {
      throw makeAbortError();
    }
    const sess = await launchChrome({
      chromePath: chromeInfo.path,
      width: 1920,
      height: 1080,
      autoplay: false,
      launchTimeoutMs: 30000,
      commandTimeoutMs: 60000,
      signal: abortController.signal,
      onSpawn: (info) => {
        trackChild(`chrome:${info.pid}:${info.userDataDir}`, {
          pid: info.pid,
          kind: 'chrome',
          userDataDir: info.userDataDir,
        });
      },
      onClose: (info) => {
        untrackChild(`chrome:${info.pid}:${info.userDataDir}`);
      },
    });
    if (aborted || signal?.aborted) {
      await sess.close().catch(() => {});
      throw makeAbortError();
    }
    sessions.add(sess);
    try {
      await sess.navigate(targetStageUrl, { waitForLoad: true, timeoutMs: 60000 });
      await waitForStageReady(sess, 30000);
      return sess;
    } catch (err) {
      sessions.delete(sess);
      await sess.close().catch(() => {});
      throw err;
    }
  }

  try {
    for (let idx = 0; idx < totalScenes; idx++) {
      const scene = film.scenes[idx];
      const rev = scene.rev ?? 1;
      const cacheKey = computeSegmentCacheKey({
        scene,
        fps,
        captions: captionsEnabled,
        stageHash,
        encodeProfile,
      });
      const segName = `${safeSlug(scene.id)}.${cacheKey.slice(0, 24)}.mp4`;
      const segPath = path.join(segmentsDir, segName);
      const durationMs = Math.max(0, Number(scene?.timing?.durationMs || 0));
      const frameCount = Math.max(1, Math.round((durationMs / 1000) * fps));

      segmentPaths[idx] = segPath;
      sceneFrameCounts[idx] = frameCount;
      totalFrames += frameCount;

      let cached = false;
      try {
        const st = await fs.stat(segPath);
        if (st.isFile() && st.size > 0) {
          cached = true;
        }
      } catch {
        cached = false;
      }

      if (cached) {
        emit({
          type: 'scene-cached',
          index: idx,
          total: totalScenes,
          sceneId: scene.id,
          rev,
          cacheKey,
          frames: frameCount,
          segment: segPath,
        });
      } else {
        uncachedTasks.push({ idx, scene, rev, cacheKey, segPath, frameCount });
      }
    }

    if (uncachedTasks.length > 0) {
      const cpuCount = Math.max(2, os.cpus()?.length || 4);
      const captureWorkerCount = Math.min(3, uncachedTasks.length);
      const encodeWorkerCount = Math.min(2, uncachedTasks.length);
      const encodeThreads = Math.max(
        2,
        Math.min(3, Math.floor(cpuCount / 3))
      );

      const encodeQueue = [];
      let captureDone = false;
      const encodeWaiters = [];

      function wakeEncoders() {
        while (encodeWaiters.length > 0) {
          const resolve = encodeWaiters.shift();
          resolve();
        }
      }

      async function dequeueEncodeJob() {
        while (encodeQueue.length === 0) {
          if (captureDone || aborted || signal?.aborted) return null;
          await new Promise((resolve) => encodeWaiters.push(resolve));
        }
        return encodeQueue.shift();
      }

      const onAbortWake = () => wakeEncoders();
      abortController.signal.addEventListener('abort', onAbortWake, { once: true });

      let cursor = 0;
      const captureWorkers = Array.from({ length: captureWorkerCount }, async () => {
        if (aborted || signal?.aborted) return;
        const sess = await openStageSession();
        try {
          while (!aborted && !signal?.aborted) {
            const pos = cursor++;
            if (pos >= uncachedTasks.length) break;
            const task = uncachedTasks[pos];
            emit({
              type: 'scene-rendering',
              index: task.idx,
              total: totalScenes,
              sceneId: task.scene.id,
              rev: task.rev,
              cacheKey: task.cacheKey,
              frames: task.frameCount,
            });
            const captured = await captureSceneFrames({
              session: sess,
              scene: task.scene,
              fps,
              tempDir,
              sceneIndex: task.idx,
              shouldAbort: () => aborted || Boolean(signal?.aborted),
            });
            if (aborted || signal?.aborted) {
              await fs.rm(captured.segFramesDir, { recursive: true, force: true }).catch(() => {});
              throw makeAbortError();
            }
            encodeQueue.push({ task, ...captured });
            wakeEncoders();
          }
        } catch (err) {
          aborted = true;
          abortController.abort();
          killActiveFfmpeg();
          wakeEncoders();
          throw err;
        } finally {
          sessions.delete(sess);
          await sess.close().catch(() => {});
        }
      });

      const encodeWorkers = Array.from({ length: encodeWorkerCount }, async () => {
        while (true) {
          const job = await dequeueEncodeJob();
          if (!job) break;
          try {
            await encodeSceneSegment({
              ffmpegPath: ffmpegInfo.path,
              fps,
              outSegmentPath: job.task.segPath,
              segFramesDir: job.segFramesDir,
              listPath: job.listPath,
              frameCount: job.frameCount,
              nonce: job.nonce,
              threads: encodeThreads,
              preset: resolvedPreset,
              shouldAbort: () => aborted || Boolean(signal?.aborted),
              runFfmpeg: runTrackedFfmpeg,
            });
            emit({
              type: 'scene-rendered',
              index: job.task.idx,
              total: totalScenes,
              sceneId: job.task.scene.id,
              rev: job.task.rev,
              cacheKey: job.task.cacheKey,
              frames: job.task.frameCount,
              segment: job.task.segPath,
            });
          } catch (err) {
            aborted = true;
            abortController.abort();
            killActiveFfmpeg();
            wakeEncoders();
            throw err;
          }
        }
      });

      const captureResults = await Promise.allSettled(captureWorkers);
      captureDone = true;
      wakeEncoders();
      const encodeResults = await Promise.allSettled(encodeWorkers);
      abortController.signal.removeEventListener('abort', onAbortWake);

      // Clean up any unconsumed queued frame dirs if aborted early
      while (encodeQueue.length > 0) {
        const leftover = encodeQueue.shift();
        await fs.rm(leftover.segFramesDir, { recursive: true, force: true }).catch(() => {});
      }

      const firstFailure = [...captureResults, ...encodeResults].find((r) => r.status === 'rejected');
      if (firstFailure) {
        throw firstFailure.reason;
      }
    }

    if (aborted || signal?.aborted) {
      throw makeAbortError();
    }

    emit({ type: 'muxing', scenes: totalScenes, frames: totalFrames });

    const concatListPath = path.join(tempDir, 'concat.txt');
    const concatContent = segmentPaths
      .map((p, idx) => `file '${escapeConcatPath(p)}'\nduration ${(sceneFrameCounts[idx] / fps).toFixed(9)}`)
      .join('\n') + '\n';
    await fs.writeFile(concatListPath, concatContent, 'utf8');

    const movieTimescale = String(Math.max(1000, Math.round(fps * 1000)));
    const hasAudio = film.scenes.some((s) => Boolean(s.audioUrl || s.audioFile || s.audioPath || s.wavPath));
    const tmpOutPath = path.join(tempDir, 'out.mp4');

    if (!hasAudio) {
      await runTrackedFfmpeg(ffmpegInfo.path, [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', concatListPath,
        '-c', 'copy',
        '-an',
        '-movie_timescale', movieTimescale,
        '-movflags', '+faststart',
        tmpOutPath,
      ]);
    } else {
      const tmpVideoPath = path.join(tempDir, 'video-only.mp4');
      await runTrackedFfmpeg(ffmpegInfo.path, [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', concatListPath,
        '-c', 'copy',
        '-an',
        '-movie_timescale', movieTimescale,
        tmpVideoPath,
      ]);

      const audioItems = await Promise.all(
        film.scenes.map(async (scene, idx) => {
          const segmentDurationMs = (sceneFrameCounts[idx] / fps) * 1000;
          const expectsAudio = Boolean(scene.audioUrl || scene.audioFile || scene.audioPath || scene.wavPath);
          if (!expectsAudio) {
            return { wavPath: null, durationMs: segmentDurationMs };
          }
          const wavPath = await resolveSceneAudioPath({
            scene,
            idx,
            audioDir: resolvedAudioDir,
            stageUrl,
            tempDir,
          });
          if (!wavPath) {
            const err = new Error(
              `Missing audio file for scene "${scene.id}" (${scene.audioFile || scene.audioUrl})`
            );
            err.code = 'EXPORT_MISSING_AUDIO';
            throw err;
          }
          return { wavPath, durationMs: segmentDurationMs };
        })
      );

      if (aborted || signal?.aborted) {
        throw makeAbortError();
      }

      const combinedWavPath = path.join(tempDir, 'combined.wav');
      await joinSceneAudio(audioItems, combinedWavPath);

      if (aborted || signal?.aborted) {
        throw makeAbortError();
      }

      // Two-pass EBU R128 loudness normalization for export mux only (~ -16 LUFS, <= -1.5 dBTP)
      const pass1 = await runTrackedFfmpeg(ffmpegInfo.path, [
        '-y',
        '-i', combinedWavPath,
        '-vn',
        '-af', `loudnorm=${LOUDNORM_TARGET}:print_format=json`,
        '-f', 'null',
        '-',
      ]);

      if (aborted || signal?.aborted) {
        throw makeAbortError();
      }

      const loudStats = parseLoudnormStats(pass1?.stderr);
      const muxArgs = [
        '-y',
        '-i', tmpVideoPath,
        '-i', combinedWavPath,
        '-c:v', 'copy',
      ];
      if (loudStats) {
        const af = [
          `loudnorm=${LOUDNORM_TARGET}`,
          `measured_I=${loudStats.input_i}`,
          `measured_LRA=${loudStats.input_lra}`,
          `measured_TP=${loudStats.input_tp}`,
          `measured_thresh=${loudStats.input_thresh}`,
          `offset=${loudStats.target_offset}`,
          'linear=true',
        ].join(':') + ',aresample=48000';
        muxArgs.push('-af', af);
      }
      muxArgs.push(
        '-c:a', 'aac',
        '-ar', '48000',
        '-ac', '2',
        '-b:a', '160k',
        '-shortest',
        '-movie_timescale', movieTimescale,
        '-movflags', '+faststart',
        tmpOutPath
      );

      await runTrackedFfmpeg(ffmpegInfo.path, muxArgs);
    }

    if (aborted || signal?.aborted) {
      throw makeAbortError();
    }

    await moveFile(tmpOutPath, out);
    const outStat = await fs.stat(out);
    const durationMs = Math.round((totalFrames / fps) * 1000);

    const result = {
      out,
      durationMs,
      frames: totalFrames,
      bytes: outStat.size,
      hasAudio,
    };

    emit({ type: 'done', ...result });
    return result;
  } finally {
    aborted = true;
    abortController.abort();
    signal?.removeEventListener('abort', onExternalAbort);
    killActiveFfmpeg();
    for (const sess of [...sessions]) {
      sessions.delete(sess);
      await sess.close().catch(() => {});
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    process.off('exit', onExportProcessExit);
    trackedTempDirs.clear();
    trackedResources.clear();
    notifyResources();
  }
}

/**
 * Inspect an exported video with ffprobe.
 */
export async function probeVideo(filePath) {
  const ffprobeInfo = await findFfprobe();
  if (!ffprobeInfo.found || !ffprobeInfo.path) {
    const err = new Error('ffprobe not found');
    err.code = 'EXPORT_MISSING_FFPROBE';
    throw err;
  }
  const { stdout } = await execFileAsync(ffprobeInfo.path, [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    filePath,
  ]);
  return JSON.parse(stdout);
}
