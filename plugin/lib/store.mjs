import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  ensureDir,
  generateFilmId,
  getFilmPaths,
  getFilmsDir,
} from './paths.mjs';

export function atomicWriteFile(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpName = `.tmp.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, options);
    if (options.mode !== undefined) {
      fs.chmodSync(tmpPath, options.mode);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function atomicWriteJson(filePath, data, options = {}) {
  const serialized = JSON.stringify(data, null, 2) + '\n';
  atomicWriteFile(filePath, serialized, { encoding: 'utf8', ...options });
}

export function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Inspect live process metadata `{ pid, lstart, pgid, command }` via `ps` with no shell.
 * Returns `null` if the process does not exist or cannot be inspected.
 */
export function inspectProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === 'win32') {
    return null;
  }
  try {
    const stdout = execFileSync(
      'ps',
      ['-o', 'lstart=,pgid=,command=', '-p', String(pid)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const line = stdout.split('\n').map((l) => l.trimEnd()).find((l) => l.trim().length > 0);
    if (!line) return null;
    const match =
      /^\s*([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\d+)\s+(.+)$/.exec(
        line
      );
    if (!match) return null;
    return {
      pid,
      lstart: match[1].trim(),
      pgid: Number.parseInt(match[2], 10),
      command: match[3].trim(),
    };
  } catch {
    return null;
  }
}

export function verifyProcessIdentity(recorded, live = null) {
  const pid = recorded?.pid;
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) {
    return { match: false, live: null, canSignalGroup: false, reason: 'protected-pid' };
  }
  if (
    typeof recorded?.lstart !== 'string' ||
    !recorded.lstart.trim() ||
    typeof recorded?.command !== 'string' ||
    !recorded.command.trim()
  ) {
    return { match: false, live: null, canSignalGroup: false, reason: 'missing-identity' };
  }
  const actual = live || inspectProcess(pid);
  if (!actual) {
    return { match: false, live: null, canSignalGroup: false, reason: 'not-running' };
  }
  if (actual.lstart !== recorded.lstart || actual.command !== recorded.command) {
    return { match: false, live: actual, canSignalGroup: false, reason: 'identity-mismatch' };
  }
  return {
    match: true,
    live: actual,
    canSignalGroup: Number.isInteger(actual.pgid) && actual.pgid === pid,
    reason: null,
  };
}

export function safeSignalVerified(recorded, signal = 'SIGKILL') {
  const check = verifyProcessIdentity(recorded);
  if (!check.match) {
    return { signalled: false, reason: check.reason };
  }
  const pid = recorded.pid;
  if (check.canSignalGroup) {
    try {
      process.kill(-pid, signal);
    } catch {
      // ignore ESRCH or EPERM on group
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
  return { signalled: true, reason: null };
}

function checkSafeTempDir(dirPath, filmDir) {
  if (!dirPath || typeof dirPath !== 'string') {
    return { exists: false, safe: false, reason: 'invalid-path' };
  }
  let lst;
  try {
    lst = fs.lstatSync(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, safe: false, reason: 'missing' };
    }
    return { exists: true, safe: false, reason: 'lstat-failed' };
  }
  if (lst.isSymbolicLink()) {
    return { exists: true, safe: false, reason: 'symlink' };
  }
  if (!path.basename(dirPath).startsWith('lx-')) {
    return { exists: true, safe: false, reason: 'missing-lx-prefix' };
  }

  let realTarget;
  let realTmp;
  let realFilm = null;
  try {
    realTarget = fs.realpathSync(dirPath);
    realTmp = fs.realpathSync(os.tmpdir());
    if (filmDir && fs.existsSync(filmDir)) {
      realFilm = fs.realpathSync(filmDir);
    }
  } catch {
    return { exists: true, safe: false, reason: 'realpath-failed' };
  }

  if (!path.basename(realTarget).startsWith('lx-')) {
    return { exists: true, safe: false, reason: 'missing-lx-prefix' };
  }

  const inTmp =
    realTarget !== realTmp && realTarget.startsWith(realTmp + path.sep);
  const inFilm =
    realFilm !== null &&
    realTarget !== realFilm &&
    realTarget.startsWith(realFilm + path.sep);

  if (!inTmp && !inFilm) {
    return { exists: true, safe: false, reason: 'outside-allowed-root' };
  }

  return { exists: true, safe: true, realTarget };
}

export function isDaemonRecordAlive(info) {
  if (!info || !Number.isInteger(info.pid) || !isPidAlive(info.pid)) {
    return false;
  }
  if (
    typeof info.lstart === 'string' &&
    info.lstart.trim() &&
    typeof info.command === 'string' &&
    info.command.trim()
  ) {
    const live = inspectProcess(info.pid);
    if (!live) return false;
    return live.lstart === info.lstart && live.command === info.command;
  }
  return true;
}

/**
 * Sweep orphaned child processes and temp dirs recorded in `<filmDir>/daemon.json`.
 * Only signals processes whose live `(lstart, command)` strictly match recorded metadata,
 * and only deletes non-symlink `lx-*` directories inside `os.tmpdir()` or `filmDir`.
 */
export function sweepStaleDaemon(filmDir, { force = false } = {}) {
  const daemonJsonPath = path.join(filmDir, 'daemon.json');
  const info = readJsonSafe(daemonJsonPath);
  if (!info) {
    return {
      swept: false,
      killedPids: [],
      skippedPids: [],
      removedDirs: [],
      skippedDirs: [],
    };
  }

  const alive = isDaemonRecordAlive(info);
  if (alive && !force) {
    return {
      swept: false,
      killedPids: [],
      skippedPids: [],
      removedDirs: [],
      skippedDirs: [],
    };
  }

  const killedPids = [];
  const skippedPids = [];
  const removedDirs = [];
  const skippedDirs = [];

  if (alive && force) {
    const res = safeSignalVerified(info, 'SIGKILL');
    if (res.signalled) killedPids.push(info.pid);
    else if (isPidAlive(info.pid)) skippedPids.push(info.pid);
  } else if (isPidAlive(info.pid) && !alive) {
    // PID was reused by an unrelated process — never signal it.
    skippedPids.push(info.pid);
  }

  const children = Array.isArray(info.children) ? info.children : [];
  const seenDirs = new Set();

  for (const child of children) {
    const cRec = typeof child === 'object' && child !== null ? child : { pid: child };
    const cpid = cRec?.pid;
    if (Number.isInteger(cpid) && isPidAlive(cpid)) {
      const sigRes = safeSignalVerified(cRec, 'SIGKILL');
      if (sigRes.signalled) {
        killedPids.push(cpid);
      } else {
        skippedPids.push(cpid);
      }
    }
    const udir = cRec?.userDataDir;
    if (udir && !seenDirs.has(udir)) {
      seenDirs.add(udir);
      const dirCheck = checkSafeTempDir(udir, filmDir);
      if (dirCheck.exists) {
        if (dirCheck.safe) {
          try {
            fs.rmSync(dirCheck.realTarget, { recursive: true, force: true });
            removedDirs.push(udir);
          } catch {
            skippedDirs.push(udir);
          }
        } else {
          skippedDirs.push(udir);
        }
      }
    }
  }

  const tempDirs = Array.isArray(info.tempDirs) ? info.tempDirs : [];
  for (const dir of tempDirs) {
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    const dirCheck = checkSafeTempDir(dir, filmDir);
    if (dirCheck.exists) {
      if (dirCheck.safe) {
        try {
          fs.rmSync(dirCheck.realTarget, { recursive: true, force: true });
          removedDirs.push(dir);
        } catch {
          skippedDirs.push(dir);
        }
      } else {
        skippedDirs.push(dir);
      }
    }
  }

  try {
    fs.unlinkSync(daemonJsonPath);
  } catch {
    // ignore
  }

  return { swept: true, killedPids, skippedPids, removedDirs, skippedDirs };
}

/**
 * Sweep all stale daemons across all film directories under `homeDir`.
 */
export function sweepAllStaleDaemons(homeDir) {
  const filmsDir = getFilmsDir(homeDir);
  if (!fs.existsSync(filmsDir)) {
    return { swept: [], skippedDirs: [], skippedPids: [] };
  }
  const swept = [];
  const skippedDirs = [];
  const skippedPids = [];
  for (const entry of fs.readdirSync(filmsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const filmDir = path.join(filmsDir, entry.name);
    const res = sweepStaleDaemon(filmDir);
    if (res.swept) {
      swept.push({ filmId: entry.name, ...res });
      skippedDirs.push(...res.skippedDirs);
      skippedPids.push(...res.skippedPids);
    }
  }
  return { swept, skippedDirs, skippedPids };
}

export function createFilmRecord({
  homeDir,
  id,
  title,
  subtitle = null,
  root = null,
  cwd = process.cwd(),
  outline = [],
  voice = { engine: 'auto', resolvedEngine: null, voiceName: null, rate: 185 },
}) {
  const filmId = id || generateFilmId();
  const paths = getFilmPaths(homeDir, filmId);
  ensureDir(paths.dir);
  ensureDir(paths.audioDir);
  ensureDir(paths.exportDir);
  ensureDir(paths.logsDir);
  ensureDir(paths.voiceCacheDir);

  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteFile(paths.tokenFile, token + '\n', { encoding: 'utf8', mode: 0o600 });

  const now = new Date().toISOString();
  const film = {
    id: filmId,
    title,
    subtitle: subtitle ?? null,
    root: root ? path.resolve(root) : null,
    cwd: path.resolve(cwd),
    status: 'open',
    voice: {
      engine: voice.engine || 'auto',
      resolvedEngine: voice.resolvedEngine || null,
      voiceName: voice.voiceName ?? null,
      rate: voice.rate ?? 185,
    },
    outline: Array.isArray(outline) ? outline : [],
    note: '',
    scenes: [],
    nextSceneNum: 1,
    sceneRevCounters: {},
    hasExport: false,
    exportUrl: null,
    exportFile: null,
    exportPath: null,
    createdAt: now,
    updatedAt: now,
  };

  atomicWriteJson(paths.filmJson, film);
  return { film, paths, token };
}

export function loadFilm(homeDir, filmId) {
  const paths = getFilmPaths(homeDir, filmId);
  const film = readJsonSafe(paths.filmJson);
  if (!film) return null;
  if (!Number.isInteger(film.nextSceneNum) || film.nextSceneNum < 1) {
    film.nextSceneNum = (film.scenes?.length || 0) + 1;
  }
  if (!film.sceneRevCounters || typeof film.sceneRevCounters !== 'object') {
    film.sceneRevCounters = {};
    for (const s of film.scenes || []) {
      if (s?.id) {
        const prev = Object.hasOwn(film.sceneRevCounters, s.id)
          ? film.sceneRevCounters[s.id]
          : 0;
        film.sceneRevCounters[s.id] = Math.max(prev, Number(s.rev) || 1);
      }
    }
  }
  return { film, paths };
}

export function saveFilm(homeDir, film) {
  const paths = getFilmPaths(homeDir, film.id);
  const next = {
    ...film,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(paths.filmJson, next);
  return next;
}

export function toPublicFilm(film, extras = {}) {
  return {
    id: film.id,
    title: film.title,
    subtitle: film.subtitle ?? null,
    status: film.status,
    outline: film.outline || [],
    note: film.note || '',
    scenes: (film.scenes || []).map((s) => ({
      id: s.id,
      rev: s.rev,
      chapter: s.chapter,
      type: s.type,
      spec: s.spec,
      meta: s.meta || {
        filmTitle: film.title,
        chapterTitle:
          (film.outline || []).find((c) => c.id === s.chapter)?.title || s.chapter,
      },
      timing: s.timing,
      audioUrl: s.audioUrl ?? null,
      audioFile: s.audioFile ?? null,
    })),
    hasExport: Boolean(film.hasExport),
    exportUrl: film.exportUrl ?? null,
    ...(extras.cliPath !== undefined ? { cliPath: extras.cliPath } : {}),
    ...(extras.exportState !== undefined ? { exportState: extras.exportState } : {}),
  };
}

export function readToken(tokenFile) {
  const raw = fs.readFileSync(tokenFile, 'utf8');
  return raw.trim();
}

export function readDaemonInfo(daemonJsonPath) {
  const info = readJsonSafe(daemonJsonPath);
  if (!info) return null;
  return {
    ...info,
    alive: isDaemonRecordAlive(info),
  };
}

export function listFilms(homeDir) {
  const filmsDir = getFilmsDir(homeDir);
  if (!fs.existsSync(filmsDir)) return [];

  const entries = fs.readdirSync(filmsDir, { withFileTypes: true });
  const films = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const filmId = entry.name;
    const paths = getFilmPaths(homeDir, filmId);
    const film = readJsonSafe(paths.filmJson);
    if (!film) continue;
    const daemon = readDaemonInfo(paths.daemonJson);
    const durationMs = (film.scenes || []).reduce(
      (sum, s) => sum + (s.timing?.durationMs || 0),
      0
    );
    films.push({
      id: film.id,
      title: film.title,
      status: film.status,
      cwd: film.cwd,
      root: film.root,
      scenesCount: (film.scenes || []).length,
      durationMs,
      running: Boolean(daemon && daemon.alive),
      staleDaemon: Boolean(daemon && !daemon.alive),
      port: daemon?.port ?? null,
      url: daemon?.url ?? null,
      createdAt: film.createdAt,
      updatedAt: film.updatedAt,
    });
  }

  films.sort((a, b) => {
    const ta = Date.parse(a.createdAt || 0);
    const tb = Date.parse(b.createdAt || 0);
    return tb - ta;
  });

  return films;
}

/**
 * The film a command means when it has no --film: the newest one started in this folder whose player
 * is running, else the newest one started here, else the newest running one, else the newest.
 * Films abandoned halfway stay "open" for ever, so being open says nothing by itself; it only decides
 * between running players, for commands that change the film.
 * @param {{ changesFilm?: boolean }} [opts]
 */
export function findDefaultFilmId(homeDir, cwd = process.cwd(), { changesFilm = false } = {}) {
  const films = listFilms(homeDir); // newest first
  const resolvedCwd = path.resolve(cwd);
  const here = films.filter((f) => f.cwd && path.resolve(f.cwd) === resolvedCwd);
  const chosen =
    (changesFilm && here.find((f) => f.running && f.status === 'open')) ||
    here.find((f) => f.running) ||
    here[0] ||
    films.find((f) => f.running) ||
    films[0];
  return chosen?.id ?? null;
}
