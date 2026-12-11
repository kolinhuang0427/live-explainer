import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { getPluginRoot } from './paths.mjs';
import { createStaticHandler } from './static.mjs';
import { toPublicFilm } from './store.mjs';
import { computePace } from './pace.mjs';
import { validateAddEnvelope, validateNote, validateOutline } from './gate/index.mjs';

const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'";

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function setSecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', String(Buffer.byteLength(body)));
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        const err = new Error('Request body too large');
        err.status = 413;
        // Drain remaining body cleanly without destroying the socket so 413 JSON reaches client.
        req.resume();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function getOwnRevCounter(counters, id) {
  if (!counters || typeof counters !== 'object' || typeof id !== 'string') return 0;
  if (!Object.hasOwn(counters, id)) return 0;
  const val = counters[id];
  return Number.isInteger(val) && val > 0 ? val : 0;
}

function injectViewerToken(html, viewerToken) {
  const metaTag = `<meta name="lx-viewer-token" content="${viewerToken}">`;
  const existingRe = /<meta\s+name=["']lx-viewer-token["'][^>]*>/i;
  if (existingRe.test(html)) {
    return html.replace(existingRe, metaTag);
  }
  if (html.includes('</head>')) {
    return html.replace('</head>', `  ${metaTag}\n</head>`);
  }
  return `${metaTag}\n${html}`;
}

function isAllowedHost(hostHeader, port) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const lower = hostHeader.trim().toLowerCase();
  return lower === `127.0.0.1:${port}` || lower === `localhost:${port}`;
}

export { validateOutline };

export function createFilmServer({
  film,
  saveFilm,
  paths,
  playerDir,
  controlToken,
  viewerToken = crypto.randomBytes(24).toString('hex'),
  gate,
  voice,
  layout,
  exportFilmFn = null,
  capabilities = null,
  cliPath = path.join(getPluginRoot(), 'scripts', 'live-explainer'),
  port = 0,
  onStop = null,
  onBeforeStop = null,
  onExportResourcesChange = null,
  getExportSignal = null,
  idleMinutes = 30,
}) {
  const state = {
    film,
    port: 0,
    url: '',
    closed: false,
    busyCount: 0,
    lastActivityAt: Date.now(),
    viewer: {
      rawState: 'not-connected',
      sceneId: null,
      positionMs: 0,
      lastSeenAt: 0,
    },
    exportState: {
      status: film.hasExport && film.exportUrl ? 'done' : 'idle',
      progress: null,
      exportUrl: film.exportUrl || null,
      outPath: film.exportPath || null,
      error: null,
    },
  };

  if (!Number.isInteger(state.film.nextSceneNum) || state.film.nextSceneNum < 1) {
    state.film.nextSceneNum = (state.film.scenes?.length || 0) + 1;
  }
  if (!state.film.sceneRevCounters || typeof state.film.sceneRevCounters !== 'object') {
    state.film.sceneRevCounters = {};
  }

  const sseClients = new Set();

  // Serialize mutating control requests so film.json & layout-check never race.
  let opQueue = Promise.resolve();
  function enqueue(fn) {
    const run = opQueue.then(fn, fn);
    opQueue = run.catch(() => {});
    return run;
  }

  function persistFilm() {
    const saved = saveFilm(state.film);
    Object.assign(state.film, saved);
    return state.film;
  }

  function getPublicFilmState() {
    return toPublicFilm(state.film, {
      cliPath,
      exportState: { ...state.exportState },
    });
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function computeBuffer() {
    const scenes = state.film.scenes || [];
    const readyMs = scenes.reduce((sum, s) => sum + (s.timing?.durationMs || 0), 0);

    const viewerStale =
      state.viewer.lastSeenAt === 0 ||
      (sseClients.size === 0 && Date.now() - state.viewer.lastSeenAt > 10_000);

    let viewer = 'not-connected';
    let playedMs = 0;

    if (!viewerStale) {
      const raw = state.viewer.rawState;
      if (raw === 'waiting-first' || raw === 'connecting' || raw === 'needs-gesture') {
        viewer = 'waiting';
      } else if (
        raw === 'playing' ||
        raw === 'paused' ||
        raw === 'holding' ||
        raw === 'ended'
      ) {
        viewer = raw;
      } else {
        viewer = 'waiting';
      }

      if (viewer === 'ended') {
        playedMs = readyMs;
      } else if (state.viewer.sceneId) {
        let acc = 0;
        for (const s of scenes) {
          const d = s.timing?.durationMs || 0;
          if (s.id === state.viewer.sceneId) {
            const pos = Math.max(0, Math.min(d, Number(state.viewer.positionMs) || 0));
            playedMs = acc + pos;
            break;
          }
          acc += d;
        }
      }
    } else if (sseClients.size > 0) {
      viewer = 'waiting';
    }

    const aheadMs = Math.max(0, readyMs - playedMs);
    return { readyMs, playedMs, aheadMs, viewer };
  }

  function getPace(buffer, rejected = null) {
    const covered = new Set((state.film.scenes || []).map((s) => s.chapter));
    const outline = state.film.outline || [];
    return computePace({
      buffer,
      finished: state.film.status === 'finished',
      rejected,
      allChaptersCovered: outline.length > 0 && outline.every((c) => covered.has(c.id)),
    });
  }

  /**
   * A scene behind a rejected one is not published, but its content problems are reported now, so the
   * agent can fix everything in one resend. Narration starts in the background: the resend finds it
   * in the voice cache.
   */
  async function previewSkippedScene(spec) {
    const result = { id: spec?.id || null, status: 'skipped' };
    const check = await gate.checkScene(spec, { film: state.film, contentOnly: true, dryRun: true });
    if (!check.ok) return { ...result, errors: check.errors };
    if (typeof voice?.synthBeats === 'function') {
      Promise.resolve()
        .then(() => voice.synthBeats(spec.beats.map((b) => b.say)))
        .catch(() => {}); // a real failure is reported when the scene is sent again
    }
    return result;
  }

  /**
   * A viewer that was holding resumes the moment a scene arrives and reports it right away. Wait
   * briefly for that report, so the pace advice does not describe a viewer who is no longer waiting.
   */
  async function settleHoldingViewer() {
    const deadline = Date.now() + 500;
    while (
      state.viewer.rawState === 'holding' &&
      sseClients.size > 0 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /**
   * Check the film-level fields of an `add` envelope without changing anything.
   * Returns `{ apply }` or the failure as `{ status, payload }`.
   */
  async function prepareEnvelope(envelope) {
    const check = validateAddEnvelope(envelope, { filmTitle: state.film.title });
    if (!check.ok) {
      return {
        status: 400,
        payload: { ok: false, error: check.errors[0].code, details: check.errors },
      };
    }

    const title = envelope.title ?? state.film.title;
    const subtitle = Object.hasOwn(envelope, 'subtitle')
      ? envelope.subtitle
      : (state.film.subtitle ?? null);
    const titleChanged = title !== state.film.title;
    const subtitleChanged = subtitle !== (state.film.subtitle ?? null);
    if ((titleChanged || subtitleChanged) && (state.film.scenes || []).length > 0) {
      return {
        status: 400,
        payload: {
          ok: false,
          error: 'film.title-locked',
          details: [
            {
              code: 'film.title-locked',
              path: titleChanged ? '/title' : '/subtitle',
              message: 'The film title and subtitle cannot change once the film has ready scenes.',
              hint: `Leave "title" and "subtitle" out of the envelope and send it again (the film is called "${state.film.title}").`,
            },
          ],
        },
      };
    }

    let outlineUpdate = null;
    if (envelope.outline !== undefined) {
      outlineUpdate = await prepareOutlineUpdate(envelope.outline);
      if (!outlineUpdate.apply) return outlineUpdate;
    }

    return {
      apply() {
        state.film.title = title;
        state.film.subtitle = subtitle;
        if (outlineUpdate) {
          outlineUpdate.apply();
        } else if (titleChanged || subtitleChanged) {
          persistFilm();
          broadcast('film', getPublicFilmState());
        }
      },
    };
  }

  function setNote(text) {
    state.film.note = text;
    persistFilm();
    broadcast('note', { note: text });
  }

  /**
   * Check a new outline against the film without changing anything.
   * Returns `{ apply }`, which commits and broadcasts it, or the failure as `{ status, payload }`.
   */
  async function prepareOutlineUpdate(outline) {
    const validation = validateOutline(outline);
    if (!validation.ok) {
      return {
        status: 400,
        payload: {
          ok: false,
          error: validation.errors[0]?.message || 'Invalid outline',
          details: validation.errors,
        },
      };
    }

    const newIds = new Set(outline.map((c) => c.id));
    const usedChapters = new Set(
      (state.film.scenes || []).map((s) => s.chapter)
    );
    const missing = [...usedChapters].filter((id) => !newIds.has(id));
    if (missing.length > 0) {
      return {
        status: 400,
        payload: {
          ok: false,
          error: 'outline.chapter-in-use',
          details: missing.map((id) => ({
            code: 'outline.chapter-in-use',
            path: '/outline',
            message: `Chapter "${id}" already has ready scenes and cannot be removed.`,
            hint: `Keep chapter "${id}" in the outline or remove its scenes first.`,
          })),
        },
      };
    }

    const oldTitleMap = new Map(
      (state.film.outline || []).map((c) => [c.id, c.title])
    );
    const newTitleMap = new Map(outline.map((c) => [c.id, c.title]));
    const changedChapterIds = new Set();
    for (const ch of outline) {
      if (oldTitleMap.has(ch.id) && oldTitleMap.get(ch.id) !== ch.title) {
        changedChapterIds.add(ch.id);
      }
    }

    const affectedScenes = (state.film.scenes || []).filter((s) =>
      changedChapterIds.has(s.chapter)
    );

    if (affectedScenes.length > 0 && layout && typeof layout.check === 'function') {
      state.busyCount++;
      try {
        const layoutErrors = [];
        for (const s of affectedScenes) {
          const candidate = {
            ...s,
            meta: {
              ...(s.meta || {}),
              filmTitle: state.film.title,
              chapterTitle: newTitleMap.get(s.chapter) || s.chapter,
            },
          };
          let checkRes;
          try {
            checkRes = await layout.check(candidate);
          } catch (err) {
            return {
              status: 422,
              payload: {
                ok: false,
                error: 'layout.unavailable',
                details: [
                  {
                    code: 'layout.unavailable',
                    path: '/outline',
                    message: `Layout re-check failed on scene "${s.id}": ${err?.message || String(err)}`,
                    hint: 'Verify headless Chrome with `live-explainer doctor` and retry.',
                  },
                ],
              },
            };
          }
          const issues = Array.isArray(checkRes?.issues) ? checkRes.issues : [];
          for (const issue of issues) {
            const rawCode = String(issue.code || 'unknown');
            const code = rawCode.startsWith('layout.') ? rawCode : `layout.${rawCode}`;
            layoutErrors.push({
              code,
              path: issue.path || `/scenes/${s.id}`,
              sceneId: s.id,
              message: `${code} on scene "${s.id}" after chapter rename: ${issue.detail || issue.message || code}`,
              hint: 'Shorten the chapter title so existing scenes fit cleanly.',
            });
          }
        }

        if (layoutErrors.length > 0) {
          return {
            status: 422,
            payload: {
              ok: false,
              error: 'outline.layout-failed',
              details: layoutErrors.slice(0, 5),
            },
          };
        }
      } finally {
        state.busyCount--;
      }
    }

    return {
      apply() {
        state.film.outline = outline;
        for (const s of state.film.scenes || []) {
          if (s.meta) {
            s.meta.chapterTitle = newTitleMap.get(s.chapter) || s.chapter;
          }
        }
        persistFilm();
        broadcast('outline', { outline: state.film.outline });
        broadcast('film', getPublicFilmState());
      },
    };
  }

  function getCaps() {
    if (capabilities) return capabilities;
    return {
      tts: voice?.engine || state.film.voice?.resolvedEngine || 'none',
      layoutCheck: layout?.mode || 'static',
      export: Boolean(exportFilmFn),
    };
  }

  const staticHandler = createStaticHandler({
    playerDir,
    audioDir: paths?.audioDir || null,
    exportDir: paths?.exportDir || null,
    transformIndexHtml: (html) => injectViewerToken(html, viewerToken),
    isAllowedMediaFile: (baseName) =>
      (state.film.scenes || []).some(
        (s) =>
          s.audioFile === baseName ||
          (typeof s.audioUrl === 'string' && path.basename(s.audioUrl) === baseName)
      ),
    isAllowedExportFile: (baseName) =>
      Boolean(state.film.hasExport && state.film.exportFile && baseName === state.film.exportFile),
  });

  function checkBearer(req) {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return false;
    const token = auth.slice('Bearer '.length).trim();
    return timingSafeEqualStr(token, controlToken);
  }

  let exportInFlight = false;
  let activeExportPromise = null;

  async function executeExport({ out, fps = 30, captions = true, onProgress = null }) {
    const stageUrl = `http://127.0.0.1:${state.port}/stage.html`;
    const filmSnapshot = structuredClone(state.film);
    state.exportState = {
      status: 'running',
      progress: { type: 'start' },
      exportUrl: null,
      outPath: null,
      error: null,
    };
    state.busyCount++;
    try {
      const exported = await exportFilmFn({
        film: filmSnapshot,
        stageUrl,
        out,
        fps,
        captions,
        audioDir: paths.audioDir,
        exportDir: paths.exportDir,
        signal: typeof getExportSignal === 'function' ? getExportSignal() : undefined,
        onResourcesChange: onExportResourcesChange || undefined,
        onProgress: (ev) => {
          state.exportState.progress = ev;
          broadcast('export-progress', ev);
          if (onProgress) onProgress(ev);
        },
      });

      const resolvedOut = path.resolve(exported.out || out);
      const resolvedExportDir = paths?.exportDir
        ? path.resolve(paths.exportDir)
        : null;

      let exportUrl = null;
      await enqueue(() => {
        exportUrl = state.film.exportUrl || null;
        if (
          resolvedExportDir &&
          resolvedOut.startsWith(resolvedExportDir + path.sep)
        ) {
          const relName = path.relative(resolvedExportDir, resolvedOut);
          if (!relName.includes(path.sep)) {
            state.film.hasExport = true;
            state.film.exportFile = relName;
            exportUrl = `/export/${encodeURIComponent(relName)}`;
            state.film.exportUrl = exportUrl;
          }
        } else {
          state.film.hasExport = true;
        }
        state.film.exportPath = resolvedOut;
        persistFilm();
      });

      state.exportState = {
        status: 'done',
        progress: null,
        exportUrl,
        outPath: resolvedOut,
        error: null,
      };

      const readyPayload = {
        exportUrl,
        outPath: resolvedOut,
        durationMs: exported.durationMs,
        frames: exported.frames,
        bytes: exported.bytes,
        hasAudio: exported.hasAudio,
      };
      broadcast('export-ready', readyPayload);
      broadcast('film', getPublicFilmState());
      return readyPayload;
    } catch (err) {
      const msg = err?.message || String(err);
      state.exportState = {
        status: 'error',
        progress: null,
        exportUrl: state.film.exportUrl || null,
        outPath: state.film.exportPath || null,
        error: msg,
      };
      broadcast('export-error', { error: msg });
      throw err;
    } finally {
      state.busyCount--;
    }
  }

  async function handleRequest(req, res) {
    setSecurityHeaders(res);

    if (!isAllowedHost(req.headers.host, state.port)) {
      sendJson(res, 403, { ok: false, error: 'forbidden.host' });
      return;
    }

    let urlObj;
    if (typeof req.url !== 'string' || req.url.startsWith('//')) {
      sendJson(res, 400, { ok: false, error: 'bad-url' });
      return;
    }
    try {
      urlObj = new URL(req.url, `http://127.0.0.1:${state.port}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad-url' });
      return;
    }
    const rawPath = (req.url || '/').split('?')[0];
    try {
      const decodedRaw = decodeURIComponent(rawPath);
      if (
        decodedRaw.includes('\0') ||
        decodedRaw.includes('\\') ||
        decodedRaw.split('/').includes('..')
      ) {
        sendJson(res, 403, { ok: false, error: 'path-traversal' });
        return;
      }
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad-encoding' });
      return;
    }
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/api/film') {
      state.lastActivityAt = Date.now();
      sendJson(res, 200, getPublicFilmState());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      state.lastActivityAt = Date.now();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      sseClients.add(res);
      res.write(`event: film\ndata: ${JSON.stringify(getPublicFilmState())}\n\n`);

      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/viewer') {
      const provided = req.headers['x-viewer-token'];
      if (!timingSafeEqualStr(String(provided || ''), viewerToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      state.lastActivityAt = Date.now();
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(
          res,
          err.status || 400,
          { ok: false, error: err.message },
          err.status === 413 ? { Connection: 'close' } : {}
        );
        return;
      }
      state.viewer = {
        rawState: typeof body.state === 'string' ? body.state : 'waiting',
        sceneId: typeof body.sceneId === 'string' ? body.sceneId : null,
        positionMs: Number(body.positionMs) || 0,
        lastSeenAt: Date.now(),
      };
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/viewer/export') {
      const provided = req.headers['x-viewer-token'];
      if (!timingSafeEqualStr(String(provided || ''), viewerToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      state.lastActivityAt = Date.now();

      if (!exportFilmFn) {
        sendJson(res, 501, { ok: false, error: 'export.unavailable' });
        return;
      }
      if (exportInFlight || state.exportState.status === 'running') {
        sendJson(res, 409, { ok: false, error: 'export.already-running' });
        return;
      }
      if ((state.film.scenes || []).length === 0) {
        sendJson(res, 400, { ok: false, error: 'export.empty-film' });
        return;
      }

      // Claim export lock synchronously BEFORE the first await (R3)
      exportInFlight = true;
      const prevExportState = { ...state.exportState };
      state.exportState = {
        status: 'running',
        progress: { type: 'start' },
        exportUrl: null,
        outPath: null,
        error: null,
      };

      // Consume optional small JSON body cleanly
      try {
        await readJsonBody(req);
      } catch (err) {
        exportInFlight = false;
        state.exportState = prevExportState;
        sendJson(
          res,
          err.status || 400,
          { ok: false, error: err.message },
          err.status === 413 ? { Connection: 'close' } : {}
        );
        return;
      }

      const out = path.join(paths.exportDir, `${state.film.id}.mp4`);
      sendJson(res, 202, { ok: true, status: 'running' });

      const runPromise = executeExport({ out, fps: 30, captions: true })
        .catch(() => {
          // Error already captured in exportState and broadcast via SSE export-error
        })
        .finally(() => {
          exportInFlight = false;
          if (activeExportPromise === runPromise) {
            activeExportPromise = null;
          }
        });
      activeExportPromise = runPromise;
      return;
    }

    if (pathname.startsWith('/api/control/')) {
      if (!checkBearer(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      state.lastActivityAt = Date.now();

      if (req.method === 'GET' && pathname === '/api/control/status') {
        const buffer = computeBuffer();
        sendJson(res, 200, {
          ok: true,
          film: state.film.id,
          title: state.film.title,
          subtitle: state.film.subtitle ?? null,
          status: state.film.status,
          root: state.film.root,
          url: state.url,
          port: state.port,
          outline: state.film.outline,
          note: state.film.note,
          scenes: (state.film.scenes || []).map((s) => ({
            id: s.id,
            chapter: s.chapter,
            type: s.type,
            rev: s.rev,
            durationMs: s.timing?.durationMs || 0,
          })),
          buffer,
          pace: getPace(buffer),
          capabilities: getCaps(),
          exportState: { ...state.exportState },
        });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }

      let claimedControlExport = false;
      let prevControlExportState = null;
      if (pathname === '/api/control/export') {
        if (!exportFilmFn) {
          sendJson(res, 501, { ok: false, error: 'export.unavailable' });
          return;
        }
        if (exportInFlight || state.exportState.status === 'running') {
          sendJson(res, 409, { ok: false, error: 'export.already-running' });
          return;
        }
        if ((state.film.scenes || []).length === 0) {
          sendJson(res, 400, { ok: false, error: 'export.empty-film' });
          return;
        }
        exportInFlight = true;
        claimedControlExport = true;
        prevControlExportState = { ...state.exportState };
        state.exportState = {
          status: 'running',
          progress: { type: 'start' },
          exportUrl: null,
          outPath: null,
          error: null,
        };
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (claimedControlExport) {
          exportInFlight = false;
          state.exportState = prevControlExportState;
        }
        sendJson(
          res,
          err.status || 400,
          { ok: false, error: err.message },
          err.status === 413 ? { Connection: 'close' } : {}
        );
        return;
      }

      if (pathname === '/api/control/outline') {
        const result = await enqueue(async () => {
          if (state.film.status !== 'open') {
            return {
              status: 400,
              payload: { ok: false, error: 'film.already-finished' },
            };
          }
          const update = await prepareOutlineUpdate(body.outline);
          if (!update.apply) return update;
          update.apply();
          return { status: 200, payload: { ok: true, outline: state.film.outline } };
        });
        sendJson(res, result.status, result.payload);
        return;
      }

      if (pathname === '/api/control/note') {
        const result = await enqueue(async () => {
          if (state.film.status !== 'open') {
            return {
              status: 400,
              payload: { ok: false, error: 'film.already-finished' },
            };
          }
          const text = body.text;
          const noteCheck = validateNote(text);
          if (!noteCheck.ok) {
            const first = noteCheck.errors[0];
            return {
              status: 400,
              payload: {
                ok: false,
                error: first?.code || 'note.invalid',
                details: noteCheck.errors,
              },
            };
          }
          setNote(text);
          return { status: 200, payload: { ok: true, note: text } };
        });
        sendJson(res, result.status, result.payload);
        return;
      }

      if (pathname === '/api/control/add') {
        const result = await enqueue(async () => {
          state.busyCount++;
          try {
            if (state.film.status !== 'open') {
              return {
                status: 400,
                payload: { ok: false, error: 'film.already-finished' },
              };
            }
            const { envelope } = body;
            const envelopeUpdate = envelope === undefined ? null : await prepareEnvelope(envelope);
            if (envelopeUpdate && !envelopeUpdate.apply) return envelopeUpdate;

            const scenesInput = envelopeUpdate
              ? envelope.scenes
              : Array.isArray(body.scenes)
                ? body.scenes
                : body.scene
                  ? [body.scene]
                  : [];
            if (scenesInput.length === 0 && !envelopeUpdate) {
              return {
                status: 400,
                payload: { ok: false, error: 'add.empty-input' },
              };
            }

            let insertIndex = state.film.scenes.length;
            if (body.after !== undefined && body.after !== null) {
              const afterIdx = state.film.scenes.findIndex((s) => s.id === body.after);
              if (afterIdx === -1) {
                return {
                  status: 404,
                  payload: {
                    ok: false,
                    error: `Scene "${body.after}" not found for --after.`,
                  },
                };
              }
              insertIndex = afterIdx + 1;
            }

            envelopeUpdate?.apply();

            const results = [];
            let rejected = false;
            let addedCount = 0;

            for (const spec of scenesInput) {
              if (rejected) {
                results.push(await previewSkippedScene(spec));
                continue;
              }

              const nextRev =
                spec && typeof spec.id === 'string'
                  ? getOwnRevCounter(state.film.sceneRevCounters, spec.id) + 1
                  : undefined;

              const check = await gate.checkScene(spec, {
                ...(nextRev !== undefined ? { rev: nextRev } : {}),
                audioDir: paths?.audioDir || null,
                film: state.film,
              });

              if (!check.ok) {
                rejected = true;
                results.push({
                  id: spec?.id || null,
                  status: 'rejected',
                  errors: check.errors || [],
                  warnings: check.warnings || [],
                });
                continue;
              }

              const record = check.record;
              if (!state.film.sceneRevCounters || typeof state.film.sceneRevCounters !== 'object') {
                state.film.sceneRevCounters = {};
              }
              const prevTracked = getOwnRevCounter(state.film.sceneRevCounters, record.id);
              state.film.sceneRevCounters[record.id] = Math.max(
                prevTracked,
                Number(record.rev) || 1
              );

              // Ensure nextSceneNum monotonically advances past any auto-assigned sNN- ID
              const autoMatch = /^s(\d+)-/.exec(record.id);
              if (autoMatch) {
                const n = Number.parseInt(autoMatch[1], 10);
                if (Number.isInteger(n) && n >= (state.film.nextSceneNum || 1)) {
                  state.film.nextSceneNum = n + 1;
                }
              } else if (!spec?.id) {
                state.film.nextSceneNum = (state.film.nextSceneNum || 1) + 1;
              }

              state.film.scenes.splice(insertIndex, 0, record);
              const emittedIndex = insertIndex;
              insertIndex++;
              addedCount++;

              const hadNote = Boolean(state.film.note);
              state.film.note = '';
              persistFilm();

              if (hadNote) {
                broadcast('note', { note: '' });
              }
              broadcast('scene-ready', { scene: record, index: emittedIndex });

              results.push({
                id: record.id,
                status: 'ready',
                durationMs: record.timing.durationMs,
                warnings: check.warnings || [],
              });
            }

            // Accepted scenes clear the note; this one says what the agent does next.
            if (envelope?.note !== undefined) setNote(envelope.note);

            if (addedCount > 0) await settleHoldingViewer();
            const buffer = computeBuffer();
            return {
              status: rejected ? 422 : 200,
              payload: {
                ok: !rejected,
                results,
                addedCount,
                buffer,
                pace: getPace(buffer, results.find((r) => r.status === 'rejected')),
              },
            };
          } finally {
            state.busyCount--;
          }
        });
        sendJson(res, result.status, result.payload);
        return;
      }

      if (pathname === '/api/control/replace') {
        const result = await enqueue(async () => {
          state.busyCount++;
          try {
            if (state.film.status !== 'open') {
              return {
                status: 400,
                payload: { ok: false, error: 'film.already-finished' },
              };
            }
            const { sceneId, scene } = body;
            const idx = (state.film.scenes || []).findIndex((s) => s.id === sceneId);
            if (idx === -1) {
              return {
                status: 404,
                payload: { ok: false, error: `Scene "${sceneId}" not found.` },
              };
            }
            const prev = state.film.scenes[idx];
            const nextRev =
              Math.max(
                prev.rev || 1,
                getOwnRevCounter(state.film.sceneRevCounters, sceneId)
              ) + 1;
            const specToGate = { ...scene, id: sceneId };
            const check = await gate.checkScene(specToGate, {
              id: sceneId,
              rev: nextRev,
              audioDir: paths?.audioDir || null,
              replaceId: sceneId,
              film: state.film,
            });
            if (!check.ok) {
              const buffer = computeBuffer();
              return {
                status: 422,
                payload: {
                  ok: false,
                  id: sceneId,
                  status: 'rejected',
                  errors: check.errors || [],
                  warnings: check.warnings || [],
                  buffer,
                  pace: getPace(buffer),
                },
              };
            }
            if (!state.film.sceneRevCounters || typeof state.film.sceneRevCounters !== 'object') {
              state.film.sceneRevCounters = {};
            }
            state.film.sceneRevCounters[sceneId] = check.record.rev;
            state.film.scenes[idx] = check.record;
            persistFilm();
            broadcast('scene-replaced', {
              scene: check.record,
              index: idx,
              previousRev: prev.rev,
            });
            const buffer = computeBuffer();
            return {
              status: 200,
              payload: {
                ok: true,
                id: check.record.id,
                rev: check.record.rev,
                durationMs: check.record.timing.durationMs,
                warnings: check.warnings || [],
                buffer,
                pace: getPace(buffer),
              },
            };
          } finally {
            state.busyCount--;
          }
        });
        sendJson(res, result.status, result.payload);
        return;
      }

      if (pathname === '/api/control/remove') {
        const result = await enqueue(async () => {
          if (state.film.status !== 'open') {
            return {
              status: 400,
              payload: { ok: false, error: 'film.already-finished' },
            };
          }
          const { sceneId } = body;
          const idx = (state.film.scenes || []).findIndex((s) => s.id === sceneId);
          if (idx === -1) {
            return {
              status: 404,
              payload: { ok: false, error: `Scene "${sceneId}" not found.` },
            };
          }
          state.film.scenes.splice(idx, 1);
          persistFilm();
          broadcast('scene-removed', { id: sceneId, index: idx });
          return {
            status: 200,
            payload: { ok: true, id: sceneId, buffer: computeBuffer() },
          };
        });
        sendJson(res, result.status, result.payload);
        return;
      }

      if (pathname === '/api/control/finish') {
        const result = await enqueue(async () => {
          const force = Boolean(body.force);
          const check = gate.checkFinish(state.film);
          if (!check.ok && !force) {
            return {
              status: 422,
              payload: {
                ok: false,
                status: state.film.status,
                errors: check.errors || [],
                warnings: check.warnings || [],
                buffer: computeBuffer(),
              },
            };
          }
          state.film.status = 'finished';
          persistFilm();
          broadcast('finished', {
            status: 'finished',
            film: getPublicFilmState(),
          });
          return {
            status: 200,
            payload: {
              ok: true,
              status: 'finished',
              errors: check.errors || [],
              warnings: check.warnings || [],
              buffer: computeBuffer(),
            },
          };
        });
        sendJson(res, result.status, result.payload);
        return;
      }

      if (pathname === '/api/control/export') {
        const fps = body.fps === undefined ? 30 : Number(body.fps);
        if (!Number.isFinite(fps) || fps <= 0) {
          exportInFlight = false;
          state.exportState = prevControlExportState;
          sendJson(res, 400, { ok: false, error: 'export.invalid-fps' });
          return;
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.flushHeaders?.();

        const writeLine = (obj) => {
          try {
            res.write(JSON.stringify(obj) + '\n');
          } catch {
            // client closed
          }
        };

        const captions = body.captions !== false;
        const out =
          body.out ||
          path.join(paths.exportDir, `${state.film.id}.mp4`);

        const runPromise = (async () => {
          try {
            const readyPayload = await executeExport({
              out,
              fps,
              captions,
              onProgress: (ev) => writeLine({ type: 'progress', event: ev }),
            });

            writeLine({
              type: 'result',
              ok: true,
              out: readyPayload.outPath,
              durationMs: readyPayload.durationMs,
              frames: readyPayload.frames,
              bytes: readyPayload.bytes,
              hasAudio: readyPayload.hasAudio,
            });
          } catch (err) {
            writeLine({
              type: 'error',
              ok: false,
              error: err?.message || String(err),
            });
          } finally {
            exportInFlight = false;
            if (activeExportPromise === runPromise) {
              activeExportPromise = null;
            }
            res.end();
          }
        })();
        activeExportPromise = runPromise;
        await runPromise;
        return;
      }

      if (pathname === '/api/control/stop') {
        sendJson(res, 200, { ok: true, film: state.film.id, stopped: true });
        setImmediate(() => {
          stopServer();
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'unknown-control-endpoint' });
      return;
    }

    if (staticHandler(req, res, pathname)) {
      state.lastActivityAt = Date.now();
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not-found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      try {
        setSecurityHeaders(res);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: err?.message || 'internal-error' });
        } else {
          res.end();
        }
      } catch {
        // ignore
      }
    });
  });

  const pingInterval = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15_000);
  pingInterval.unref();

  let idleInterval = null;
  if (idleMinutes > 0) {
    const idleMs = idleMinutes * 60_000;
    idleInterval = setInterval(() => {
      if (
        !state.closed &&
        sseClients.size === 0 &&
        state.busyCount === 0 &&
        state.exportState.status !== 'running' &&
        Date.now() - state.lastActivityAt > idleMs
      ) {
        stopServer();
      }
    }, Math.min(30_000, Math.max(1000, Math.floor(idleMs / 2))));
    idleInterval.unref();
  }

  let stopPromise = null;
  function stopServer() {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      state.closed = true;
      clearInterval(pingInterval);
      if (idleInterval) clearInterval(idleInterval);

      if (typeof onBeforeStop === 'function') {
        try {
          onBeforeStop();
        } catch {
          // ignore
        }
      }

      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();

      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });

      if (onStop) {
        await onStop();
      }
    })();
    return stopPromise;
  }

  return {
    state,
    viewerToken,
    setServices(next = {}) {
      if (next.gate !== undefined) gate = next.gate;
      if (next.voice !== undefined) voice = next.voice;
      if (next.layout !== undefined) layout = next.layout;
      if (next.exportFilmFn !== undefined) exportFilmFn = next.exportFilmFn;
      if (next.capabilities !== undefined) capabilities = next.capabilities;
    },
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          const addr = server.address();
          state.port = addr.port;
          state.url = `http://127.0.0.1:${state.port}/`;
          resolve();
        });
      });
      return { port: state.port, url: state.url };
    },
    stop: stopServer,
    broadcast,
    getActiveExportPromise: () => activeExportPromise,
  };
}
