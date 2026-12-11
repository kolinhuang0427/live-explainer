import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { defaultRunFn, downloadModelFile, emitProgress, resolveHomeDir, tail } from './kokoro.mjs';
import { PHONON_MODEL_FILES, PHONON_PROGRAMS, PHONON_VOICE_FILES, PHONON_VOICES } from './phonon-assets.mjs';
import { pronounce } from './pronounce.mjs';
import { readWav } from './wav.mjs';

export { PHONON_VOICES };

export const DEFAULT_PHONON_VOICE = 'trevor';
/** Bump when the pinned downloads change, so setup fetches them again. */
export const PHONON_VERSION = 1;

const PINNED = { programs: PHONON_PROGRAMS, model: PHONON_MODEL_FILES, voices: PHONON_VOICE_FILES };
const VERIFY_SENTENCE = 'Live Explainer is ready to narrate your first film with the Phonon voice.';
const VERIFY_MIN_AUDIO_MS = 500;
const REQUEST_TIMEOUT_MS = 120_000;
const VOICE_DOWNLOADS_AT_ONCE = 6;
const SEED = 4242424242424242n; // the program's own default

// Measured on real narration: the duration setting and how many times faster than normal it speaks.
const SPEEDS = [
  [0.6, 0.85],
  [0.3, 0.88],
  [0.15, 0.92],
  [0, 1],
  [-0.15, 1.14],
  [-0.3, 1.26],
  [-0.6, 1.42],
];

export function getPhononDir(homeDir) {
  return path.join(resolveHomeDir(homeDir), 'voices', 'phonon');
}

function getPaths(dir, platform = process.platform) {
  return {
    program: path.join(dir, 'bin', platform === 'win32' ? 'ptts.exe' : 'ptts'),
    model: path.join(dir, 'model'),
    marker: path.join(dir, 'runtime.json'),
  };
}

/** The download for this machine, or why there is none. */
export function findPhononProgram(
  { platform = process.platform, arch = process.arch, release = os.release() } = {},
  programs = PHONON_PROGRAMS
) {
  const program = programs[`${platform}-${arch}`];
  if (!program) return { program: null, reason: `there is no Phonon build for ${platform} ${arch}` };
  if (platform === 'darwin' && Number.parseInt(release, 10) < 24) {
    return { program: null, reason: 'Phonon needs macOS 15 or newer' };
  }
  return { program, reason: null };
}

function hasSize(filePath, sizeBytes) {
  try {
    const st = fsSync.statSync(filePath);
    return st.isFile() && st.size === sizeBytes;
  } catch {
    return false;
  }
}

const sum = (files) => files.reduce((total, f) => total + f.sizeBytes, 0);

/**
 * Inspect the Phonon install without running it or using the network.
 * @param {{ homeDir?: string, machine?: { platform?: string, arch?: string, release?: string }, assets?: typeof PINNED }} [opts]
 */
export function getPhononStatus({ homeDir, machine, assets = PINNED } = {}) {
  const files = [...assets.model, ...assets.voices];
  const dir = getPhononDir(homeDir);
  const paths = getPaths(dir);
  const { program, reason } = findPhononProgram(machine, assets.programs);
  let marker = null;
  try {
    marker = JSON.parse(fsSync.readFileSync(paths.marker, 'utf8'));
  } catch {
    // not set up
  }
  const filesPresent =
    fsSync.existsSync(paths.program) && files.every((f) => hasSize(path.join(paths.model, f.name), f.sizeBytes));
  return {
    supported: program !== null,
    ...(reason ? { reason } : {}),
    installed: program !== null && marker?.version === PHONON_VERSION && filesPresent,
    dir,
    totalBytes: program ? program.sizeBytes + sum(files) : 0,
  };
}

async function sha256(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fsSync.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

/** Download a pinned file unless it is already there with the right contents. Returns true if it was fetched. */
async function fetchPinned(file, target, fetchFn, onProgress) {
  if (hasSize(target, file.sizeBytes) && (await sha256(target)) === file.sha256) return false;
  await fs.mkdir(path.dirname(target), { recursive: true });
  await downloadModelFile({ ...file, path: target, sizeBytesApprox: file.sizeBytes }, fetchFn, onProgress);
  const actual = await sha256(target);
  if (actual !== file.sha256) {
    await fs.rm(target, { force: true });
    throw new Error(`${file.name} does not match its published checksum (got ${actual}), so it was deleted`);
  }
  return true;
}

async function installProgram(program, dir, paths, { fetchFn, runFn, onProgress }) {
  const staging = path.join(dir, `unpack-${process.pid}`);
  try {
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(staging, { recursive: true });
    const archive = path.join(staging, program.name);
    await fetchPinned(program, archive, fetchFn, onProgress);
    // Windows 10 and newer include tar, which also opens .zip files
    const res = await runFn('tar', ['-xf', program.name], { cwd: staging, timeoutMs: 120_000 });
    const folder = path.join(staging, program.name.replace(/\.(?:tar\.gz|zip)$/, ''));
    const unpacked = [folder, staging]
      .map((parent) => path.join(parent, path.basename(paths.program)))
      .find((candidate) => fsSync.existsSync(candidate));
    if (res?.code !== 0 || !unpacked) {
      throw new Error(`could not unpack ${program.name}: ${tail(res?.stderr || 'no program inside', 500).trim()}`);
    }
    await fs.chmod(unpacked, 0o755);
    await fs.mkdir(path.dirname(paths.program), { recursive: true });
    await fs.rename(unpacked, paths.program);
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Opt-in Phonon setup: the program, the model, the voices, and a test synthesis.
 * Without `yes: true` it only returns the plan: no network, no writes. Never throws.
 * @param {{
 *   homeDir?: string, yes?: boolean, fetchFn?: typeof fetch, onProgress?: (event: object) => void,
 *   runFn?: (cmd: string, args: string[], opts?: object) => Promise<{ code: number|null, stdout: string, stderr: string }>,
 *   machine?: { platform?: string, arch?: string, release?: string }, assets?: typeof PINNED,
 * }} [opts]
 */
export async function setupPhonon(opts = {}) {
  const { homeDir, yes = false, fetchFn = globalThis.fetch, runFn = defaultRunFn, onProgress, machine } = opts;
  const { assets = PINNED } = opts;
  const status = getPhononStatus({ homeDir, machine, assets });
  const { dir } = status;
  const paths = getPaths(dir);
  const { program, reason } = findPhononProgram(machine, assets.programs);
  const base = {
    voice: 'phonon',
    dir,
    totalBytes: status.totalBytes,
    files: program ? [program, ...assets.model, ...assets.voices].map(({ name, url, sizeBytes }) => ({ name, url, sizeBytes })) : [],
  };
  let step = 'download';
  let downloaded = false;
  const fail = (message) => ({
    ...base,
    ok: false,
    error: 'voice.setup-failed',
    step,
    message,
    hint: 'The older Kokoro voice may still work here: live-explainer setup-voice --voice kokoro --yes',
    installed: false,
    downloaded,
  });

  if (!program) return fail(`The Phonon voice cannot run on this machine: ${reason}.`);
  if (!yes) return { ...base, ok: true, installed: status.installed, downloaded: false };

  try {
    await fs.mkdir(dir, { recursive: true });
    if (!status.installed) await fs.rm(paths.program, { force: true });
    if (!fsSync.existsSync(paths.program)) {
      await installProgram(program, dir, paths, { fetchFn, runFn, onProgress });
      downloaded = true;
    }
    for (const file of assets.model) {
      if (await fetchPinned(file, path.join(paths.model, file.name), fetchFn, onProgress)) downloaded = true;
    }
    emitProgress(onProgress, { step: 'voices', phase: 'start', count: assets.voices.length });
    const queue = [...assets.voices];
    // Let every download finish before reporting a failure, so nothing is written after setup returns
    const downloads = await Promise.allSettled(
      Array.from({ length: VOICE_DOWNLOADS_AT_ONCE }, async () => {
        for (let file = queue.shift(); file; file = queue.shift()) {
          if (await fetchPinned(file, path.join(paths.model, file.name), fetchFn)) downloaded = true;
        }
      })
    );
    const failedDownload = downloads.find((d) => d.status === 'rejected');
    if (failedDownload) throw failedDownload.reason;

    step = 'verify';
    emitProgress(onProgress, { step: 'verify', phase: 'start', voice: 'Phonon' });
    await fs.rm(paths.marker, { force: true });
    const testWav = path.join(dir, `verify-${process.pid}.wav`);
    let verify;
    try {
      const started = Date.now();
      const res = await runFn(
        paths.program,
        buildArgs({ paths, voiceName: DEFAULT_PHONON_VOICE, text: VERIFY_SENTENCE, outPath: testWav }),
        { cwd: dir, env: buildEnv(), timeoutMs: REQUEST_TIMEOUT_MS }
      );
      if (res?.code !== 0) {
        return fail(`The Phonon test sentence failed: ${tail(res?.stderr || `exit ${res?.code}`, 800).trim()}`);
      }
      verify = { audioMs: Math.round((await readWav(testWav)).durationMs), elapsedMs: Date.now() - started };
    } finally {
      await fs.rm(testWav, { force: true }).catch(() => {});
    }
    if (!(verify.audioMs >= VERIFY_MIN_AUDIO_MS)) {
      return fail(`The Phonon test sentence produced only ${verify.audioMs} ms of audio.`);
    }
    emitProgress(onProgress, { step: 'verify', phase: 'done', voice: 'Phonon', ...verify });

    const tmp = `${paths.marker}.tmp-${process.pid}`;
    const marker = { version: PHONON_VERSION, program: program.name, verifiedAt: new Date().toISOString(), ...verify };
    await fs.writeFile(tmp, JSON.stringify(marker, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, paths.marker);
    return { ...base, ok: true, installed: getPhononStatus({ homeDir, machine, assets }).installed, downloaded, verify };
  } catch (err) {
    return fail(err?.message || String(err));
  }
}

/** Accepts a multiplier (0.5–3) or words per minute, where 185 is the normal pace. */
function toSpeed(rate) {
  const num = Number(rate);
  if (!Number.isFinite(num) || num <= 0) return 1;
  return Math.max(SPEEDS[0][1], Math.min(SPEEDS.at(-1)[1], num <= 3 ? num : num / 185));
}

export function toDurationDelta(rate) {
  const speed = toSpeed(rate);
  if (speed <= SPEEDS[0][1]) return SPEEDS[0][0];
  for (let i = 1; i < SPEEDS.length; i++) {
    const [delta, upTo] = SPEEDS[i];
    if (speed > upTo) continue;
    const [prevDelta, from] = SPEEDS[i - 1];
    return Number((prevDelta + ((speed - from) / (upTo - from)) * (delta - prevDelta)).toFixed(3));
  }
  return SPEEDS.at(-1)[0];
}

function buildArgs({ paths, voiceName, text, outPath, delta = 0, seed = SEED }) {
  return [
    ...['--model', paths.model, '--weights', 'model.q8.gguf', '--quant', 'q8'],
    // A path, not a name: an unknown name would be looked up online
    ...['--voice', path.join(paths.model, 'voices', `${voiceName}.safetensors`)],
    // One core is already many times faster than real time; lines are narrated side by side instead
    ...['--device', 'cpu', '--threads', '1', '--lang', 'en', '--seed', String(seed)],
    ...(delta === 0 ? [] : ['--condition', `duration_delta=${delta}`]),
    ...['--output', outPath, '--', text],
  ];
}

function buildEnv() {
  const env = { HF_HUB_OFFLINE: '1', NO_COLOR: '1' };
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * Create the Phonon engine. It starts one short-lived process per line (about 0.1 s each, no Python),
 * and the same text always gives the same audio.
 * @param {{ homeDir?: string, voiceName?: string, rate?: number }} [opts]
 */
export function createPhononEngine(opts = {}) {
  const status = getPhononStatus({ homeDir: opts.homeDir });
  if (!status.installed) {
    const err = new Error(
      status.supported
        ? 'The Phonon voice is not set up. Run "live-explainer setup-voice --yes" once.'
        : `The Phonon voice cannot run on this machine: ${status.reason}.`
    );
    err.code = 'voice.engine-unavailable';
    throw err;
  }
  const voiceName = String(opts.voiceName || DEFAULT_PHONON_VOICE).toLowerCase();
  if (!PHONON_VOICES.some((v) => v.name === voiceName)) {
    const err = new Error(
      `Unknown Phonon voice "${opts.voiceName}". Choose one of: ${PHONON_VOICES.map((v) => v.name).join(', ')}.`
    );
    err.code = 'voice.engine-unavailable';
    throw err;
  }

  const paths = getPaths(status.dir);
  const rate = Number.isFinite(Number(opts.rate)) && Number(opts.rate) > 0 ? Number(opts.rate) : 185;
  const speed = toSpeed(rate);
  const delta = toDurationDelta(rate);
  const cpus = os.availableParallelism?.() ?? os.cpus().length;
  const children = new Set();
  let closed = false;

  function run(text, outPath, seed) {
    return new Promise((resolve, reject) => {
      const failed = (message) => {
        const err = new Error(`Phonon could not narrate this line: ${message}`);
        err.code = 'voice.synthesis-failed';
        reject(err);
      };
      if (closed) return failed('the voice engine is closed');
      const child = spawn(paths.program, buildArgs({ paths, voiceName, text, outPath, delta, seed }), {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: buildEnv(),
        windowsHide: true,
      });
      children.add(child);
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, REQUEST_TIMEOUT_MS);
      const settle = (done) => {
        clearTimeout(timer);
        children.delete(child);
        done();
      };
      child.stderr.on('data', (chunk) => {
        stderr = tail(stderr + chunk);
      });
      child.once('error', (err) => settle(() => failed(err.message)));
      child.once('close', (code, signal) =>
        settle(() => {
          if (code === 0) resolve(outPath);
          else if (timedOut) failed(`no answer after ${REQUEST_TIMEOUT_MS / 1000} seconds`);
          else failed(tail(stderr, 600).trim() || `it exited with ${signal ?? `code ${code}`}`);
        })
      );
    });
  }

  return {
    engine: 'phonon',
    voiceName,
    rate,
    version: PHONON_VERSION,
    maxAtOnce: cpus < 4 ? 1 : cpus < 8 ? 2 : 3, // each line keeps one core busy
    usualMsPerChar: { min: 32 / speed, max: 110 / speed }, // real narration measured 46–79
    prepareText: pronounce,
    // A different seed gives another take, so a retry is worth making
    synthToRawWav: (text, outPath, { attempt = 1 } = {}) => run(text, outPath, SEED + BigInt(attempt - 1)),
    getChildPids: () => [...children].map((c) => c.pid).filter(Boolean),
    /** Read the program and model into the disk cache before the first line is needed. */
    async warmUp() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-phonon-'));
      try {
        await run('Ready.', path.join(dir, 'ready.wav'), SEED);
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async close() {
      closed = true;
      const exits = [...children].map((c) => new Promise((resolve) => c.once('close', resolve)));
      for (const child of children) child.kill('SIGKILL');
      await Promise.all(exits);
    },
  };
}
