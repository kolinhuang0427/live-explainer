import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getHomeDir, getPlayerDir } from './paths.mjs';
import {
  loadFilm,
  saveFilm,
  readToken,
  atomicWriteJson,
  inspectProcess,
} from './store.mjs';
import { createFilmServer } from './server.mjs';
import { createGate } from './gate/index.mjs';
import { isSensitiveRoot } from './gate/grounding.mjs';
import {
  createVoice,
  buildVoiceAdvice,
  getKokoroStatus,
  getPhononStatus,
  getVoiceSetupPlan,
} from './voice/index.mjs';
import { findChromeSync, findFfmpeg } from './chrome/find.mjs';
import { createLayoutChecker } from './chrome/layout-check.mjs';
import { exportFilm } from './chrome/export.mjs';

/**
 * Describe the voice to set up when `auto` had to settle for a robotic or silent one, or return null.
 * @param {{ requestedEngine?: string, engine: string, machine?: { platform?: string, arch?: string, release?: string } }} opts
 */
export function buildVoiceSetup({ requestedEngine = 'auto', engine, machine }) {
  const isFallback = engine === 'say' || engine === 'none';
  if (requestedEngine !== 'auto' || !isFallback) return null;
  const { label, command, sizeLabel } = getVoiceSetupPlan(machine);
  return { needed: true, voice: label, command, sizeLabel };
}

export async function startDaemonProcess({
  homeDir,
  filmId,
  port = 0,
  idleMinutes,
  isAborted = () => false,
  onShutdownComplete = null,
}) {
  const loaded = loadFilm(homeDir, filmId);
  if (!loaded) {
    throw new Error(`Film "${filmId}" not found in ${homeDir}`);
  }

  let { film, paths } = loaded;
  if (film.root) {
    const sens = isSensitiveRoot(film.root, fs);
    if (sens.sensitive) {
      const err = new Error(sens.reason || `Sensitive root directory refused: ${film.root}`);
      err.code = 'grounding.sensitive';
      throw err;
    }
  }

  const controlToken = readToken(paths.tokenFile);

  const exportAbortController = new AbortController();
  const startedAt = new Date().toISOString();
  let boundPort = 0;
  let boundUrl = '';
  let layout = null;
  let server = null;
  let shutdownPromise = null;
  let isCleanedUp = false;
  let voice = null;
  let selfProcInfo = null;
  const procMetaCache = new Map();

  let layoutResState = { pids: [], tempDirs: [] };
  let exportResState = { pids: [], tempDirs: [] };

  // Narration and audio staging write short-lived files here. Being listed in daemon.json, the folder
  // is removed on stop and swept after a crash, even when a film is stopped mid-narration.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-work-'));

  function getCachedProcMeta(pid) {
    if (procMetaCache.has(pid)) return procMetaCache.get(pid);
    const meta = inspectProcess(pid);
    if (meta) procMetaCache.set(pid, meta);
    return meta;
  }

  function collectResources() {
    const children = [];
    const seenPids = new Set();
    const tempDirs = new Set();

    const addChild = (entry) => {
      const pid = typeof entry === 'number' ? entry : entry?.pid;
      if (!Number.isInteger(pid) || pid <= 0 || seenPids.has(pid)) return;
      seenPids.add(pid);
      const meta = getCachedProcMeta(pid);
      if (typeof entry === 'object') {
        children.push({
          pid,
          kind: entry.kind || 'child',
          lstart: entry.lstart ?? meta?.lstart ?? null,
          pgid: entry.pgid ?? meta?.pgid ?? null,
          command: entry.command ?? meta?.command ?? null,
          ...(entry.userDataDir ? { userDataDir: entry.userDataDir } : {}),
        });
        if (entry.userDataDir) tempDirs.add(entry.userDataDir);
      } else {
        children.push({
          pid,
          kind: 'child',
          lstart: meta?.lstart ?? null,
          pgid: meta?.pgid ?? null,
          command: meta?.command ?? null,
        });
      }
    };

    tempDirs.add(workDir);

    for (const c of layoutResState.pids || []) addChild(c);
    for (const d of layoutResState.tempDirs || []) if (d) tempDirs.add(d);

    const voicePids =
      voice && typeof voice.getChildPids === 'function' ? voice.getChildPids() : [];
    for (const vp of voicePids) {
      addChild({ pid: vp, kind: 'voice' });
    }

    for (const c of exportResState.pids || []) addChild(c);
    for (const d of exportResState.tempDirs || []) if (d) tempDirs.add(d);

    return {
      children,
      tempDirs: [...tempDirs],
    };
  }

  function writeDaemonState() {
    if (!boundPort || isCleanedUp) return;
    try {
      if (!selfProcInfo) {
        selfProcInfo = inspectProcess(process.pid);
      }
      const { children, tempDirs } = collectResources();
      atomicWriteJson(paths.daemonJson, {
        pid: process.pid,
        lstart: selfProcInfo?.lstart ?? null,
        pgid: selfProcInfo?.pgid ?? null,
        command: selfProcInfo?.command ?? null,
        port: boundPort,
        url: boundUrl,
        startedAt,
        children,
        tempDirs,
      });
    } catch {
      // ignore if directory was removed during teardown
    }
  }

  const dropWorkDir = () => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    voice = await createVoice({
      engine: film.voice?.engine || 'auto',
      voiceName: film.voice?.voiceName || undefined,
      rate: film.voice?.rate || undefined,
      cacheDir: paths.voiceCacheDir,
      tmpDir: workDir,
      homeDir,
      onResourcesChange: () => {
        writeDaemonState();
      },
    });
  } catch (err) {
    dropWorkDir();
    throw err;
  }

  if (
    film.voice?.resolvedEngine !== voice.engine ||
    film.voice?.voiceName !== voice.voiceName
  ) {
    film.voice = {
      ...film.voice,
      resolvedEngine: voice.engine,
      voiceName: voice.voiceName ?? null,
      rate: voice.rate ?? film.voice?.rate ?? 185,
    };
    film = saveFilm(homeDir, film);
  }

  function cleanupRemainingResources() {
    const { tempDirs } = collectResources();
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(paths.daemonJson)) {
        const current = JSON.parse(fs.readFileSync(paths.daemonJson, 'utf8'));
        if (current?.pid === process.pid) {
          fs.unlinkSync(paths.daemonJson);
        }
      }
    } catch {
      // ignore
    }
  }

  async function cleanup() {
    exportAbortController.abort();
    const activeExp = server?.getActiveExportPromise?.();
    if (activeExp) {
      await Promise.race([
        activeExp.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 8000)),
      ]);
    }
    try {
      if (layout) await layout.close();
    } catch {
      // ignore
    }
    try {
      await voice.close();
    } catch {
      // ignore
    }
    isCleanedUp = true;
    cleanupRemainingResources();
  }

  function requestShutdown(exitCode = 0) {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      exportAbortController.abort();
      if (server) {
        await server.stop().catch(() => {});
      } else {
        await cleanup();
      }
      if (typeof onShutdownComplete === 'function') {
        onShutdownComplete(exitCode);
      }
    })();
    return shutdownPromise;
  }

  const parsedIdle =
    idleMinutes !== undefined
      ? idleMinutes
      : Number(process.env.LIVE_EXPLAINER_IDLE_MINUTES ?? 30);

  server = createFilmServer({
    film,
    saveFilm: (nextFilm) => saveFilm(homeDir, nextFilm),
    paths,
    playerDir: getPlayerDir(),
    controlToken,
    voice,
    exportFilmFn: exportFilm,
    port,
    idleMinutes: Number.isFinite(parsedIdle) ? parsedIdle : 30,
    getExportSignal: () => exportAbortController.signal,
    onExportResourcesChange: (res) => {
      exportResState = res || { pids: [], tempDirs: [] };
      writeDaemonState();
    },
    onBeforeStop: () => {
      exportAbortController.abort();
    },
    onStop: async () => {
      await cleanup();
      if (typeof onShutdownComplete === 'function') {
        onShutdownComplete(0);
      }
    },
  });

  let bound;
  try {
    bound = await server.start();
  } catch (err) {
    dropWorkDir();
    throw err;
  }
  boundPort = bound.port;
  boundUrl = bound.url;

  const stageUrl = `http://127.0.0.1:${bound.port}/stage.html`;
  layout = createLayoutChecker({
    stageUrl,
    startupTimeoutMs: 30_000,
    timeoutMs: 8000,
    onResourcesChange: (res) => {
      layoutResState = res || { pids: [], tempDirs: [] };
      writeDaemonState();
    },
  });

  const chromeFound = findChromeSync().found;
  const ffmpegFound = (await findFfmpeg()).found;

  const gate = createGate({
    film: server.state.film,
    voice,
    layout,
    fs,
    stagingDir: workDir,
  });

  const capabilities = {
    tts: voice.engine,
    layoutCheck: layout.mode,
    export: Boolean(chromeFound && ffmpegFound),
  };

  server.setServices({
    gate,
    layout,
    capabilities,
  });

  writeDaemonState();

  // Eagerly warm up headless Chrome in the background with the 30s startup budget (A5)
  if (!isAborted() && typeof layout.warmUp === 'function') {
    layout.warmUp().catch(() => {
      // Errors during warmUp are surfaced on the first check() if Chrome stays unavailable
    });
  }

  // Get the neural voice ready in the background while the agent writes its first scenes
  if (!isAborted()) {
    voice.warmUp().catch(() => {
      // Worker startup failures are retried and surfaced on the first synthesized beat
    });
  }

  const kokoroInstalled =
    voice.engine === 'kokoro' ||
    (await getKokoroStatus({ homeDir }).then(
      (status) => status.installed,
      () => false
    ));

  const advice = buildVoiceAdvice({
    engine: voice.engine,
    voiceName: voice.voiceName,
    phononInstalled: getPhononStatus({ homeDir }).installed,
    kokoroInstalled,
  });
  const voiceSetup = buildVoiceSetup({
    requestedEngine: film.voice?.engine,
    engine: voice.engine,
  });

  return {
    server,
    port: bound.port,
    url: bound.url,
    capabilities,
    advice,
    voiceSetup,
    voice: {
      engine: voice.engine,
      voiceName: voice.voiceName ?? null,
    },
    stop: (exitCode = 0) => requestShutdown(exitCode),
  };
}

function parseDaemonArgs(argv) {
  const opts = { homeDir: null, filmId: null, port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--home' && i + 1 < argv.length) {
      opts.homeDir = argv[++i];
    } else if (a === '--film' && i + 1 < argv.length) {
      opts.filmId = argv[++i];
    } else if (a === '--port' && i + 1 < argv.length) {
      opts.port = Number.parseInt(argv[++i], 10) || 0;
    }
  }
  return opts;
}

async function runCliDaemon() {
  const opts = parseDaemonArgs(process.argv.slice(2));
  const homeDir = getHomeDir(opts.homeDir);
  if (!opts.filmId) {
    throw new Error('--film <id> is required');
  }

  let activeInstance = null;
  let signalReceived = false;
  const handleSignal = () => {
    signalReceived = true;
    if (activeInstance) {
      activeInstance.stop(0).catch(() => process.exit(1));
    }
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
  process.on('SIGHUP', handleSignal);

  const instance = await startDaemonProcess({
    homeDir,
    filmId: opts.filmId,
    port: opts.port,
    isAborted: () => signalReceived,
    onShutdownComplete: (code = 0) => {
      process.exit(code);
    },
  });
  activeInstance = instance;

  if (signalReceived) {
    await instance.stop(0);
    return;
  }

  if (typeof process.send === 'function') {
    process.send({
      ok: true,
      port: instance.port,
      url: instance.url,
      capabilities: instance.capabilities,
      advice: instance.advice,
      voiceSetup: instance.voiceSetup,
      voice: instance.voice,
    });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  runCliDaemon().catch((err) => {
    if (typeof process.send === 'function') {
      process.send({
        ok: false,
        code: err?.code || undefined,
        error: err?.message || String(err),
      });
    }
    process.stderr.write(`Daemon startup error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
