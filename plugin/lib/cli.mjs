import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getDemoDir,
  getHomeDir,
  getPlayerDir,
} from './paths.mjs';
import {
  createFilmRecord,
  findDefaultFilmId,
  isDaemonRecordAlive,
  listFilms,
  loadFilm,
  readDaemonInfo,
  readToken,
  safeSignalVerified,
  saveFilm,
  sweepAllStaleDaemons,
  sweepStaleDaemon,
  toPublicFilm,
} from './store.mjs';
import { createFilmServer } from './server.mjs';
import { buildProjectDigest } from './digest.mjs';
import { collectDoctorReport } from './doctor.mjs';
import {
  getSchemaOutput,
  isSensitiveRoot,
  validateFilmMetadata,
  validateOutline,
} from './gate/index.mjs';
import { VOICE_ENGINES, setupVoice } from './voice/index.mjs';
import { findChromeSync, findFfmpeg } from './chrome/find.mjs';
import { exportFilm } from './chrome/export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.join(__dirname, 'daemon.mjs');

const VOICE_FLAG_NOTE =
  '--voice auto (the default) uses the best voice that is set up: Phonon (live-explainer setup-voice --yes), then Kokoro, then macOS say, then none. --voice-name picks another Phonon voice (doctor --voices lists them).';

// add/replace wait for narration and layout checks; neural voices on a busy machine can take minutes,
// and the daemon keeps working after a client gives up, so a short timeout only hides the result.
const AUTHORING_TIMEOUT_MS = 900_000;

const COMMAND_SPECS = {
  start: {
    usage:
      'live-explainer start --title T [--subtitle S] [--root DIR] [--outline FILE|-] [--voice auto|phonon|kokoro|say|command|none|fake] [--voice-name N] [--rate R] [--no-open] [--port N]',
    description: `Opens the player. With --root, the result includes "project": an overview document, the manifest and a file list. ${VOICE_FLAG_NOTE}`,
    flags: {
      '--title': 'string',
      '--subtitle': 'string',
      '--root': 'string',
      '--outline': 'string',
      '--voice': 'string',
      '--voice-name': 'string',
      '--rate': 'number',
      '--no-open': 'bool',
      '--port': 'number',
    },
    minPositional: 0,
    maxPositional: 0,
  },
  outline: {
    usage: 'live-explainer outline [--film ID] FILE|-',
    flags: { '--film': 'string' },
    minPositional: 1,
    maxPositional: 1,
  },
  note: {
    usage: 'live-explainer note [--film ID] "text"',
    flags: { '--film': 'string' },
    minPositional: 1,
    maxPositional: 1,
  },
  add: {
    usage:
      'live-explainer add [--film ID] [--after SCENE_ID] FILE|-  (one scene, an array of scenes, or an envelope with "scenes")',
    description:
      'Envelope: { "title"?, "subtitle"?, "outline"?, "note"?, "scenes": [...] }. Title, subtitle and outline are applied before the scenes are checked; the note is set after them, so it should say what comes next. If any of these fields is invalid, nothing is applied.',
    flags: { '--film': 'string', '--after': 'string' },
    minPositional: 1,
    maxPositional: 1,
  },
  replace: {
    usage: 'live-explainer replace [--film ID] SCENE_ID FILE|-',
    flags: { '--film': 'string' },
    minPositional: 2,
    maxPositional: 2,
  },
  remove: {
    usage: 'live-explainer remove [--film ID] SCENE_ID',
    flags: { '--film': 'string' },
    minPositional: 1,
    maxPositional: 1,
  },
  status: {
    usage: 'live-explainer status [--film ID]',
    flags: { '--film': 'string' },
    minPositional: 0,
    maxPositional: 0,
  },
  finish: {
    usage: 'live-explainer finish [--film ID] [--force]',
    flags: { '--film': 'string', '--force': 'bool' },
    minPositional: 0,
    maxPositional: 0,
  },
  export: {
    usage:
      'live-explainer export [--film ID] [--out FILE.mp4] [--fps 30] [--captions on|off]',
    flags: {
      '--film': 'string',
      '--out': 'string',
      '--fps': 'number',
      '--captions': 'string',
    },
    minPositional: 0,
    maxPositional: 0,
  },
  stop: {
    usage: 'live-explainer stop [--film ID]',
    flags: { '--film': 'string' },
    minPositional: 0,
    maxPositional: 0,
  },
  list: {
    usage: 'live-explainer list',
    flags: {},
    minPositional: 0,
    maxPositional: 0,
  },
  doctor: {
    usage: 'live-explainer doctor [--voices]',
    flags: { '--voices': 'bool' },
    minPositional: 0,
    maxPositional: 0,
  },
  schema: {
    usage: 'live-explainer schema [TYPE]',
    flags: {},
    minPositional: 0,
    maxPositional: 1,
  },
  demo: {
    usage:
      'live-explainer demo [--gap SECONDS] [--voice auto|phonon|kokoro|say|command|none|fake] [--voice-name N] [--rate R] [--no-open] [--port N]',
    description: VOICE_FLAG_NOTE,
    flags: {
      '--gap': 'number',
      '--voice': 'string',
      '--voice-name': 'string',
      '--rate': 'number',
      '--no-open': 'bool',
      '--port': 'number',
    },
    minPositional: 0,
    maxPositional: 0,
  },
  'setup-voice': {
    usage: 'live-explainer setup-voice [--voice phonon|kokoro] [--yes]',
    description:
      'Installs the default narrator, Phonon: a small program, its model and 25 English voices (about 80 MB, no Python), then a test sentence. Machines without a Phonon build get Kokoro instead (about 340 MB, needs uv); --voice kokoro asks for it directly. Without --yes it only prints the plan (no downloads, no writes). Safe to re-run.',
    flags: { '--yes': 'bool', '--voice': 'string' },
    minPositional: 0,
    maxPositional: 0,
  },
};

export function getTopLevelHelp() {
  const lines = [
    'Usage: live-explainer <command> [options]',
    '',
    'Commands:',
  ];
  for (const [name, spec] of Object.entries(COMMAND_SPECS)) {
    lines.push(`  ${name.padEnd(14)} ${spec.usage}`);
  }
  lines.push('');
  lines.push('Run "live-explainer <command> --help" for command details.');
  return lines.join('\n') + '\n';
}

export function getCommandHelp(command) {
  const spec = Object.hasOwn(COMMAND_SPECS, command) ? COMMAND_SPECS[command] : null;
  if (!spec) return getTopLevelHelp();
  const flagList = Object.keys(spec.flags);
  const lines = [`Usage: ${spec.usage}`];
  if (spec.description) {
    lines.push('', spec.description);
  }
  if (flagList.length > 0) {
    lines.push('', `Options: ${flagList.join(', ')}`);
  }
  return lines.join('\n') + '\n';
}

export function parseCliArgs(argv) {
  const args = [...argv];
  if (args.length === 0) {
    return { help: true, command: null, flags: {}, positionals: [] };
  }

  let help = false;
  let command = null;
  const globalFlags = {};
  const rest = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (!command) {
      if (token === '--film' && i + 1 < args.length) {
        globalFlags['--film'] = args[++i];
        continue;
      }
      if (token.startsWith('-')) {
        throw new Error(`Unknown global option: ${token}`);
      }
      command = token;
    } else {
      rest.push(token);
    }
  }

  if (help) {
    return { help: true, command, flags: globalFlags, positionals: [] };
  }

  const spec = Object.hasOwn(COMMAND_SPECS, command) ? COMMAND_SPECS[command] : null;
  if (!spec) {
    throw new Error(`Unknown command: ${command}`);
  }
  for (const gFlag of Object.keys(globalFlags)) {
    if (!Object.hasOwn(spec.flags, gFlag)) {
      throw new Error(`Unknown option "${gFlag}" for "${command}"`);
    }
  }

  const flags = { ...globalFlags };
  const positionals = [];

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }

    let flagName = token;
    let inlineVal = null;
    if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=');
      flagName = token.slice(0, eq);
      inlineVal = token.slice(eq + 1);
    }

    if (token !== '-' && flagName.startsWith('-')) {
      const kind = Object.hasOwn(spec.flags, flagName) ? spec.flags[flagName] : null;
      if (!kind) {
        throw new Error(`Unknown option "${flagName}" for "${command}"`);
      }
      if (kind === 'bool') {
        flags[flagName] = inlineVal !== null ? inlineVal !== 'false' : true;
      } else {
        const val = inlineVal !== null ? inlineVal : rest[++i];
        if (val === undefined) {
          throw new Error(`Missing value for option "${flagName}"`);
        }
        if (kind === 'number') {
          const num = Number(val);
          if (!Number.isFinite(num)) {
            throw new Error(`Option "${flagName}" requires a number, got "${val}"`);
          }
          flags[flagName] = num;
        } else {
          flags[flagName] = val;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  if (positionals.length < spec.minPositional || positionals.length > spec.maxPositional) {
    throw new Error(
      `Invalid arguments for "${command}". Expected: ${spec.usage}`
    );
  }

  return { help: false, command, flags, positionals };
}


async function readInputFileOrStdin(source) {
  if (source === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  return fs.readFileSync(path.resolve(source), 'utf8');
}

function readJsonInput(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label}: ${err.message}`);
  }
}

function openBrowser(url) {
  if (process.env.LIVE_EXPLAINER_NO_OPEN === '1') return;
  const cmd =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args =
    process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    // non-fatal
  }
}

async function spawnDetachedDaemon({ homeDir, filmId, port = 0, logsDir }) {
  fs.mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, 'daemon.log');
  const logFd = fs.openSync(logPath, 'a');

  const args = [DAEMON_PATH, '--home', homeDir, '--film', filmId];
  if (port) args.push('--port', String(port));

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', logFd, logFd, 'ipc'],
    });

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      reject(new Error('Daemon startup timed out'));
    }, 30_000);

    child.on('message', (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.disconnect();
      } catch {
        // ignore
      }
      child.unref();
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      if (msg && msg.ok) {
        resolve(msg);
      } else {
        const err = new Error(msg?.error || 'Daemon failed to start');
        if (msg?.code) err.code = msg.code;
        reject(err);
      }
    });

    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      reject(new Error(`Daemon exited unexpectedly with code ${code}`));
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      reject(err);
    });
  });
}

const COMMANDS_THAT_CHANGE_THE_FILM = new Set(['add', 'replace', 'remove', 'outline', 'note', 'finish']);

function resolveFilmContext(homeDir, explicitFilmId, command) {
  const changesFilm = COMMANDS_THAT_CHANGE_THE_FILM.has(command);
  const filmId = explicitFilmId || findDefaultFilmId(homeDir, process.cwd(), { changesFilm });
  if (!filmId) {
    throw new Error('No film found. Run "live-explainer start" first or pass --film <id>.');
  }
  const loaded = loadFilm(homeDir, filmId);
  if (!loaded) {
    throw new Error(`Film "${filmId}" not found.`);
  }
  const daemon = readDaemonInfo(loaded.paths.daemonJson);
  const token = readToken(loaded.paths.tokenFile);
  return { ...loaded, daemon, token };
}

function requireRunningDaemon(ctx) {
  if (!ctx.daemon) {
    throw new Error(`Daemon for film "${ctx.film.id}" is not running.`);
  }
  if (!ctx.daemon.alive) {
    throw new Error(
      `Daemon for film "${ctx.film.id}" crashed (stale pid ${ctx.daemon.pid}).`
    );
  }
  return ctx.daemon;
}

function callDaemonControl(
  daemon,
  token,
  endpoint,
  { method = 'POST', body, timeoutMs = 30_000 } = {}
) {
  const url = new URL(endpoint, daemon.url);
  const payload = body !== undefined ? JSON.stringify(body) : null;
  const headers = {
    Authorization: `Bearer ${token}`,
  };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(payload));
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method, headers, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = { ok: false, error: text || `HTTP ${res.statusCode}` };
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', (err) => {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        reject(new Error(`Request to daemon (${endpoint}) timed out after ${timeoutMs}ms`));
        return;
      }
      reject(err);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function streamDaemonExport(daemon, token, body, { timeoutMs = 900_000 } = {}) {
  const url = new URL('/api/control/export', daemon.url);
  const payload = JSON.stringify(body);
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(payload)),
  };

  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: 'POST', headers, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const j = JSON.parse(text);
            reject(new Error(j.error || `Export failed (${res.statusCode})`));
          } catch {
            reject(new Error(text || `Export failed (${res.statusCode})`));
          }
        });
        return;
      }

      let buf = '';
      let finalResult = null;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.type === 'progress') {
            process.stderr.write(JSON.stringify(msg.event) + '\n');
          } else if (msg.type === 'result') {
            finalResult = msg;
          } else if (msg.type === 'error') {
            reject(new Error(msg.error || 'Export failed'));
          }
        }
      });
      res.on('end', () => {
        if (finalResult) resolve(finalResult);
        else reject(new Error('Export stream ended without a result'));
      });
    });
    req.on('error', (err) => {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        reject(new Error(`Export request timed out after ${timeoutMs}ms`));
        return;
      }
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

async function handleStart({ homeDir, flags }) {
  const sweepSummary = sweepAllStaleDaemons(homeDir);

  const rawTitle = flags['--title'];
  if (!rawTitle || typeof rawTitle !== 'string' || !rawTitle.trim()) {
    throw new Error('--title is required for "start"');
  }
  const title = rawTitle;
  const subtitle = flags['--subtitle'] ?? null;

  const metaCheck = validateFilmMetadata({ title, subtitle });
  if (!metaCheck.ok) {
    const err = new Error(metaCheck.errors[0]?.message || 'Invalid film title or subtitle');
    err.code = metaCheck.errors[0]?.code || 'schema.invalid-type';
    err.details = metaCheck.errors;
    throw err;
  }

  let outline = [];
  if (flags['--outline']) {
    const raw = await readInputFileOrStdin(flags['--outline']);
    const parsed = readJsonInput(raw, flags['--outline']);
    const outlineCheck = validateOutline(parsed);
    if (!outlineCheck.ok) {
      const err = new Error(
        outlineCheck.errors[0]?.message || 'Invalid outline'
      );
      err.code = outlineCheck.errors[0]?.code || 'schema.invalid-type';
      err.details = outlineCheck.errors;
      throw err;
    }
    outline = parsed;
  }

  const root = flags['--root'] ? path.resolve(flags['--root']) : null;
  if (root) {
    const sens = isSensitiveRoot(root, fs);
    if (sens.sensitive) {
      const err = new Error(sens.reason || `Refusing sensitive root directory: ${root}`);
      err.code = 'grounding.sensitive';
      err.details = [
        {
          code: 'grounding.sensitive',
          path: '/root',
          message: sens.reason || `Root "${root}" is a sensitive directory.`,
          hint: 'Pass a project repository root rather than a credential/SSH/config folder.',
        },
      ];
      throw err;
    }
    if (!fs.existsSync(root)) {
      throw new Error(`--root directory does not exist: ${root}`);
    }
  }

  const voiceEngine = flags['--voice'] || 'auto';
  if (!VOICE_ENGINES.includes(voiceEngine)) {
    throw new Error(`Unknown voice engine "${voiceEngine}"`);
  }

  const { film, paths } = createFilmRecord({
    homeDir,
    title,
    subtitle,
    root,
    cwd: process.cwd(),
    outline,
    voice: {
      engine: voiceEngine,
      voiceName: flags['--voice-name'] ?? null,
      rate: flags['--rate'] ?? 185,
    },
  });

  let started;
  try {
    started = await spawnDetachedDaemon({
      homeDir,
      filmId: film.id,
      port: flags['--port'] || 0,
      logsDir: paths.logsDir,
    });
  } catch (err) {
    sweepStaleDaemon(paths.dir, { force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
    throw err;
  }

  if (!flags['--no-open']) {
    openBrowser(started.url);
  }

  return {
    code: 0,
    out: {
      ok: true,
      film: film.id,
      url: started.url,
      port: started.port,
      capabilities: started.capabilities,
      ...(started.advice ? { advice: started.advice } : {}),
      ...(started.voiceSetup ? { voiceSetup: started.voiceSetup } : {}),
      ...(root ? { project: buildProjectDigest(root) } : {}),
      skippedDirs: sweepSummary.skippedDirs,
    },
  };
}

async function handleDemo({ homeDir, flags }) {
  const sweepSummary = sweepAllStaleDaemons(homeDir);

  const demoDir = getDemoDir();
  const demoFilmPath = path.join(demoDir, 'film.json');
  const sampleRepoDir = path.join(demoDir, 'sample-repo');

  if (!fs.existsSync(demoFilmPath)) {
    throw new Error(`Demo film not found at ${demoFilmPath}`);
  }

  const demoSpec = readJsonInput(fs.readFileSync(demoFilmPath, 'utf8'), demoFilmPath);
  const gapSec = flags['--gap'] !== undefined ? flags['--gap'] : 6;
  if (gapSec < 0) throw new Error('--gap must be >= 0');

  const voiceEngine = flags['--voice'] || 'auto';
  const { film, paths, token } = createFilmRecord({
    homeDir,
    title: demoSpec.title,
    subtitle: demoSpec.subtitle ?? null,
    root: sampleRepoDir,
    cwd: process.cwd(),
    outline: demoSpec.outline || [],
    voice: {
      engine: voiceEngine,
      voiceName: flags['--voice-name'] ?? null,
      rate: flags['--rate'] ?? 185,
    },
  });

  let started;
  try {
    started = await spawnDetachedDaemon({
      homeDir,
      filmId: film.id,
      port: flags['--port'] || 0,
      logsDir: paths.logsDir,
    });
  } catch (err) {
    sweepStaleDaemon(paths.dir, { force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
    throw err;
  }

  const daemon = { url: started.url };
  if (!flags['--no-open']) {
    openBrowser(started.url);
  }

  process.stderr.write(`Demo film ${film.id} live at ${started.url}\n`);

  const scenes = demoSpec.scenes || [];
  const results = [];
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    process.stderr.write(
      `Adding demo scene ${i + 1}/${scenes.length}: ${scene.id || scene.type}\n`
    );
    const { json } = await callDaemonControl(daemon, token, '/api/control/add', {
      body: { scenes: [scene] },
    });
    results.push(...(json.results || []));
    if (!json.ok) {
      return {
        code: 1,
        out: {
          ok: false,
          film: film.id,
          url: started.url,
          port: started.port,
          error: `Demo scene ${i + 1} failed gate`,
          results,
          buffer: json.buffer,
        },
      };
    }
    if (gapSec > 0 && i < scenes.length - 1) {
      await new Promise((r) => setTimeout(r, gapSec * 1000));
    }
  }

  const fin = await callDaemonControl(daemon, token, '/api/control/finish', {
    body: { force: false },
  });

  return {
    code: fin.json.ok ? 0 : 1,
    out: {
      ok: Boolean(fin.json.ok),
      film: film.id,
      url: started.url,
      port: started.port,
      capabilities: started.capabilities,
      ...(started.advice ? { advice: started.advice } : {}),
      skippedDirs: sweepSummary.skippedDirs,
      results,
      finish: fin.json,
      buffer: fin.json.buffer,
    },
  };
}

async function handleExport({ homeDir, flags }) {
  const ctx = resolveFilmContext(homeDir, flags['--film']);
  const fps = flags['--fps'] !== undefined ? flags['--fps'] : 30;
  const captionsArg = flags['--captions'];
  let captions = true;
  if (captionsArg !== undefined) {
    if (captionsArg === 'on' || captionsArg === 'true') captions = true;
    else if (captionsArg === 'off' || captionsArg === 'false') captions = false;
    else throw new Error('--captions must be "on" or "off"');
  }
  const out = flags['--out']
    ? path.resolve(flags['--out'])
    : path.join(ctx.paths.exportDir, `${ctx.film.id}.mp4`);

  if (ctx.daemon && ctx.daemon.alive) {
    const result = await streamDaemonExport(ctx.daemon, ctx.token, {
      out,
      fps,
      captions,
    });
    return {
      code: 0,
      out: {
        ok: true,
        film: ctx.film.id,
        out: result.out,
        durationMs: result.durationMs,
        frames: result.frames,
        bytes: result.bytes,
        hasAudio: result.hasAudio,
      },
    };
  }

  // Film daemon is stopped: sweep any stale daemon leftovers, then run ephemeral export server.
  if (ctx.daemon && !ctx.daemon.alive) {
    sweepStaleDaemon(ctx.paths.dir);
  }
  const chromeFound = findChromeSync().found;
  const ffmpegFound = (await findFfmpeg()).found;
  if (!chromeFound) {
    throw new Error('export.missing-chrome: Google Chrome is required to export MP4.');
  }
  if (!ffmpegFound) {
    throw new Error('export.missing-ffmpeg: ffmpeg is required to export MP4.');
  }

  const ephemeralServer = createFilmServer({
    film: ctx.film,
    saveFilm: (nextFilm) => saveFilm(homeDir, nextFilm),
    paths: ctx.paths,
    playerDir: getPlayerDir(),
    controlToken: ctx.token,
    port: 0,
    idleMinutes: 0,
  });

  const exportAbort = new AbortController();
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    exportAbort.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const bound = await ephemeralServer.start();
  try {
    const stageUrl = `http://127.0.0.1:${bound.port}/stage.html`;
    const exported = await exportFilm({
      film: ctx.film,
      stageUrl,
      out,
      fps,
      captions,
      audioDir: ctx.paths.audioDir,
      exportDir: ctx.paths.exportDir,
      signal: exportAbort.signal,
      onProgress: (ev) => process.stderr.write(JSON.stringify(ev) + '\n'),
    });

    const resolvedOut = path.resolve(exported.out || out);
    const resolvedExportDir = path.resolve(ctx.paths.exportDir);
    if (resolvedOut.startsWith(resolvedExportDir + path.sep)) {
      const relName = path.relative(resolvedExportDir, resolvedOut);
      if (!relName.includes(path.sep)) {
        ctx.film.hasExport = true;
        ctx.film.exportFile = relName;
        ctx.film.exportUrl = `/export/${encodeURIComponent(relName)}`;
      }
    } else {
      ctx.film.hasExport = true;
    }
    ctx.film.exportPath = resolvedOut;
    saveFilm(homeDir, ctx.film);

    return {
      code: 0,
      out: {
        ok: true,
        film: ctx.film.id,
        out: resolvedOut,
        durationMs: exported.durationMs,
        frames: exported.frames,
        bytes: exported.bytes,
        hasAudio: exported.hasAudio,
      },
    };
  } catch (err) {
    if (interrupted) {
      return {
        code: 130,
        out: {
          ok: false,
          error: 'Export interrupted',
          interrupted: true,
        },
      };
    }
    throw err;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await ephemeralServer.stop();
  }
}

async function waitForDaemonExit(daemonInfo, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isDaemonRecordAlive(daemonInfo)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isDaemonRecordAlive(daemonInfo);
}

async function handleStop({ ctx }) {
  if (!ctx.daemon) {
    return {
      code: 0,
      out: {
        ok: true,
        film: ctx.film.id,
        stopped: true,
        wasRunning: false,
        skippedDirs: [],
      },
    };
  }

  if (!ctx.daemon.alive) {
    const swept = sweepStaleDaemon(ctx.paths.dir);
    return {
      code: 0,
      out: {
        ok: true,
        film: ctx.film.id,
        stopped: true,
        staleCleaned: true,
        killedPids: swept.killedPids,
        skippedPids: swept.skippedPids,
        removedDirs: swept.removedDirs,
        skippedDirs: swept.skippedDirs,
      },
    };
  }

  let json = { ok: true, film: ctx.film.id, stopped: true };
  try {
    const resp = await callDaemonControl(
      ctx.daemon,
      ctx.token,
      '/api/control/stop',
      { body: {}, timeoutMs: 10_000 }
    );
    if (resp?.json) json = resp.json;
  } catch {
    // Fall through to verified signal escalation
  }

  let exited = await waitForDaemonExit(ctx.daemon, 8000);
  if (!exited) {
    safeSignalVerified(ctx.daemon, 'SIGTERM');
    exited = await waitForDaemonExit(ctx.daemon, 2000);
  }
  if (!exited) {
    safeSignalVerified(ctx.daemon, 'SIGKILL');
    exited = await waitForDaemonExit(ctx.daemon, 2000);
  }

  const swept = sweepStaleDaemon(ctx.paths.dir, { force: true });

  if (isDaemonRecordAlive(ctx.daemon)) {
    return {
      code: 1,
      out: {
        ok: false,
        film: ctx.film.id,
        error: `Daemon pid ${ctx.daemon.pid} could not be terminated`,
        skippedDirs: swept.skippedDirs,
      },
    };
  }

  return {
    code: json.ok ? 0 : 1,
    out: {
      ...json,
      ok: true,
      film: ctx.film.id,
      stopped: true,
      skippedDirs: swept.skippedDirs,
      ...(swept.killedPids.length > 0 ? { sweptPids: swept.killedPids } : {}),
    },
  };
}

function reportSetupProgress(ev) {
  // Progress goes to stderr so stdout stays a single JSON document.
  let line = null;
  if (ev?.step === 'download') {
    if (ev.phase === 'start') line = `Downloading ${ev.file}...`;
    else if (ev.phase === 'progress' && ev.sizeBytesApprox) {
      line = `  ${ev.file}: ${Math.min(100, Math.round((ev.bytes / ev.sizeBytesApprox) * 100))}%`;
    } else if (ev.phase === 'done') line = `Downloaded ${ev.file}.`;
  } else if (ev?.step === 'voices') {
    line = `Getting ${ev.count} voices ready...`;
  } else if (ev?.step === 'environment') {
    if (ev.phase === 'venv') line = `Creating the private Kokoro Python environment (Python ${ev.python})...`;
    else if (ev.phase === 'install') line = `Installing ${ev.packages.join(' ')}...`;
  } else if (ev?.step === 'verify') {
    const voice = ev.voice ?? 'Kokoro';
    if (ev.phase === 'start') line = `Testing ${voice} with a short sentence (the first time can take a while)...`;
    else if (ev.phase === 'done') {
      line = `${voice} works: ${ev.audioMs} ms of audio synthesized in ${ev.elapsedMs} ms${ev.loadMs !== undefined ? ` (model load ${ev.loadMs} ms)` : ''}.`;
    }
  } else if (ev?.step === 'gpu') {
    if (ev.phase === 'start') line = 'Preparing faster narration on the Apple GPU...';
    else if (ev.phase === 'done') {
      line = `GPU narration works: ${ev.audioMs} ms of audio in ${ev.gpuMs} ms (the CPU took ${ev.cpuMs} ms).`;
    } else if (ev.phase === 'skipped') line = `GPU narration is not available, using the CPU: ${ev.reason}`;
  }
  if (line) process.stderr.write(line + '\n');
}

export async function main(argv) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n'
    );
    return 1;
  }

  if (parsed.help) {
    process.stdout.write(
      parsed.command ? getCommandHelp(parsed.command) : getTopLevelHelp()
    );
    return 0;
  }

  const homeDir = getHomeDir();

  try {
    const { command, flags, positionals } = parsed;
    let res;

    if (command === 'start') {
      res = await handleStart({ homeDir, flags });
    } else if (command === 'demo') {
      res = await handleDemo({ homeDir, flags });
    } else if (command === 'doctor') {
      const report = await collectDoctorReport({
        homeDir,
        allVoices: Boolean(flags['--voices']),
      });
      res = { code: report.ok ? 0 : 1, out: report };
    } else if (command === 'schema') {
      const out = getSchemaOutput(positionals[0]);
      res = { code: out.ok ? 0 : 1, out };
    } else if (command === 'list') {
      const sweepSummary = sweepAllStaleDaemons(homeDir);
      const films = listFilms(homeDir);
      res = {
        code: 0,
        out: { ok: true, films, skippedDirs: sweepSummary.skippedDirs },
      };
    } else if (command === 'setup-voice') {
      const engine = flags['--voice'] ?? 'auto';
      if (!['auto', 'phonon', 'kokoro'].includes(engine)) {
        throw new Error(`setup-voice can install "phonon" or "kokoro", not "${engine}"`);
      }
      const out = await setupVoice({
        engine,
        homeDir,
        yes: Boolean(flags['--yes']),
        onProgress: reportSetupProgress,
      });
      res = { code: out.ok === false ? 1 : 0, out };
    } else if (command === 'export') {
      res = await handleExport({ homeDir, flags });
    } else {
      const ctx = resolveFilmContext(homeDir, flags['--film'], command);

      if (command === 'stop') {
        res = await handleStop({ ctx });
      } else if (command === 'status') {
        if (ctx.daemon && ctx.daemon.alive) {
          const { json } = await callDaemonControl(
            ctx.daemon,
            ctx.token,
            '/api/control/status',
            { method: 'GET' }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else {
          const readyMs = (ctx.film.scenes || []).reduce(
            (sum, s) => sum + (s.timing?.durationMs || 0),
            0
          );
          res = {
            code: 0,
            out: {
              ok: true,
              film: ctx.film.id,
              title: ctx.film.title,
              subtitle: ctx.film.subtitle ?? null,
              status: ctx.film.status,
              root: ctx.film.root,
              url: null,
              running: false,
              staleDaemon: Boolean(ctx.daemon && !ctx.daemon.alive),
              outline: ctx.film.outline,
              note: ctx.film.note,
              scenes: (ctx.film.scenes || []).map((s) => ({
                id: s.id,
                chapter: s.chapter,
                type: s.type,
                rev: s.rev,
                durationMs: s.timing?.durationMs || 0,
              })),
              buffer: {
                readyMs,
                playedMs: 0,
                aheadMs: readyMs,
                viewer: 'not-connected',
              },
              capabilities: {
                tts: ctx.film.voice?.resolvedEngine || ctx.film.voice?.engine || 'none',
                layoutCheck: findChromeSync().found ? 'chrome' : 'static',
                export: Boolean(findChromeSync().found && (await findFfmpeg()).found),
              },
            },
          };
        }
      } else {
        const daemon = requireRunningDaemon(ctx);
        if (command === 'outline') {
          const raw = await readInputFileOrStdin(positionals[0]);
          const outline = readJsonInput(raw, positionals[0]);
          const { json } = await callDaemonControl(
            daemon,
            ctx.token,
            '/api/control/outline',
            { body: { outline } }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else if (command === 'note') {
          const { json } = await callDaemonControl(
            daemon,
            ctx.token,
            '/api/control/note',
            { body: { text: positionals[0] } }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else if (command === 'add') {
          const raw = await readInputFileOrStdin(positionals[0]);
          const parsedInput = readJsonInput(raw, positionals[0]);
          const input = Array.isArray(parsedInput)
            ? { scenes: parsedInput }
            : Array.isArray(parsedInput?.scenes)
              ? { envelope: parsedInput }
              : { scenes: [parsedInput] };
          const { json } = await callDaemonControl(
            daemon,
            ctx.token,
            '/api/control/add',
            { body: { ...input, after: flags['--after'] ?? null }, timeoutMs: AUTHORING_TIMEOUT_MS }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else if (command === 'replace') {
          const raw = await readInputFileOrStdin(positionals[1]);
          const scene = readJsonInput(raw, positionals[1]);
          const { json } = await callDaemonControl(
            daemon,
            ctx.token,
            '/api/control/replace',
            { body: { sceneId: positionals[0], scene }, timeoutMs: AUTHORING_TIMEOUT_MS }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else if (command === 'remove') {
          const { json } = await callDaemonControl(
            daemon,
            ctx.token,
            '/api/control/remove',
            { body: { sceneId: positionals[0] } }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else if (command === 'finish') {
          const { json } = await callDaemonControl(
            daemon,
            ctx.token,
            '/api/control/finish',
            { body: { force: Boolean(flags['--force']) } }
          );
          res = { code: json.ok ? 0 : 1, out: json };
        } else {
          throw new Error(`Unhandled command: ${command}`);
        }
      }
    }

    process.stdout.write(JSON.stringify(res.out) + '\n');
    return res.code;
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || String(err),
        ...(err?.details ? { details: err.details } : {}),
      }) + '\n'
    );
    return 1;
  }
}

export { COMMAND_SPECS, toPublicFilm };
