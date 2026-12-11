import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { readWav } from './wav.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_WORKER_SCRIPT = path.join(__dirname, 'kokoro_worker.py');

/** Pinned Python packages for the private Kokoro environment. */
export const KOKORO_PACKAGES = ['kokoro-onnx==0.6.1', 'soundfile==0.14.0'];
/** Python versions the pinned packages support (onnxruntime wheels). */
export const KOKORO_PYTHON_SPEC = '>=3.10,<3.14';

/** Script that prepares and checks the Apple GPU version of Kokoro's decoder. */
export const GPU_SCRIPT = path.join(__dirname, 'kokoro_gpu.py');
/** Extra pinned packages for narrating on an Apple Silicon GPU. */
export const KOKORO_GPU_PACKAGES = ['mlx==0.32.5', 'onnx==1.23.2'];
/** Must match BUNDLE_VERSION in kokoro_gpu.py; a different version is rebuilt by setup. */
export const KOKORO_GPU_VERSION = 1;
const GPU_FILES = ['front.onnx', 'tail.onnx', 'decoder.json', 'decoder.safetensors'];
// Same-waveform check: the CPU model differs from itself by about 31 dB when its thread count changes.
const GPU_MIN_SNR_DB = 20;

export const DEFAULT_STARTUP_TIMEOUT_MS = 90_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

const SETUP_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const VERIFY_STARTUP_TIMEOUT_MS = 180_000;
const VERIFY_MIN_AUDIO_MS = 500;
const VERIFY_SENTENCE =
  'Live Explainer is ready to narrate your first film with the Kokoro voice.';
const SIZE_TOLERANCE = 0.1;
const STDERR_TAIL_CHARS = 4000;

export const KOKORO_FILES = [
  {
    name: 'kokoro-v1.0.onnx',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx',
    sizeBytesApprox: 325_500_000,
    sizeApproxLabel: '~310 MB',
  },
  {
    name: 'voices-v1.0.bin',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin',
    sizeBytesApprox: 28_200_000,
    sizeApproxLabel: '~27 MB',
  },
];

export function resolveHomeDir(homeDir) {
  return homeDir || process.env.LIVE_EXPLAINER_HOME || path.join(os.homedir(), '.live-explainer');
}

export function getKokoroDir(homeDir) {
  return path.join(resolveHomeDir(homeDir), 'voices', 'kokoro');
}

export function getVenvDir(kokoroDir) {
  return path.join(kokoroDir, 'venv');
}

export function getVenvPythonPath(kokoroDir, platform = process.platform) {
  return platform === 'win32'
    ? path.join(getVenvDir(kokoroDir), 'Scripts', 'python.exe')
    : path.join(getVenvDir(kokoroDir), 'bin', 'python');
}

function getRuntimeMarkerPath(kokoroDir) {
  return path.join(kokoroDir, 'runtime.json');
}

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const st = fsSync.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fsSync.accessSync(filePath, fsSync.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `uv` executable without spawning it.
 * Order: LIVE_EXPLAINER_UV, each PATH entry, then common install locations.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, fallbackDirs?: string[] }} [opts]
 * @returns {string | null} absolute path or null
 */
export function findUv({ env = process.env, home, fallbackDirs } = {}) {
  const exe = process.platform === 'win32' ? 'uv.exe' : 'uv';

  const override = typeof env.LIVE_EXPLAINER_UV === 'string' ? env.LIVE_EXPLAINER_UV.trim() : '';
  if (override && isExecutableFile(override)) {
    return path.resolve(override);
  }

  const envPath = env.PATH ?? env.Path ?? '';
  for (const dir of String(envPath).split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, exe);
    if (isExecutableFile(candidate)) return path.resolve(candidate);
  }

  const homeDir = home || env.HOME || (process.platform === 'win32' ? env.USERPROFILE : '') || os.homedir();
  const dirs = fallbackDirs ?? [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of dirs) {
    const candidate = path.join(dir, exe);
    if (isExecutableFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

function parseIntInRange(value, min, max) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) return null;
  return num;
}

function detectCpuCount() {
  try {
    if (typeof os.availableParallelism === 'function') return os.availableParallelism();
  } catch {
    // fall through
  }
  return Math.max(1, os.cpus()?.length || 1);
}

/**
 * Resolve worker-pool size and per-worker onnxruntime threads.
 * Precedence: explicit opts, then LIVE_EXPLAINER_KOKORO_WORKERS / _THREADS, then CPU-based defaults.
 * @param {{ workers?: number, threads?: number, env?: NodeJS.ProcessEnv, cpuCount?: number }} [opts]
 */
export function resolvePoolConfig({ workers, threads, env = process.env, cpuCount } = {}) {
  const cpus = Number.isInteger(cpuCount) && cpuCount > 0 ? cpuCount : detectCpuCount();
  const defaultWorkers = cpus >= 6 ? 2 : 1;
  const defaultThreads = Math.min(4, Math.max(2, Math.round(cpus / 3)));
  return {
    workers:
      parseIntInRange(workers, 1, 4) ??
      parseIntInRange(env.LIVE_EXPLAINER_KOKORO_WORKERS, 1, 4) ??
      defaultWorkers,
    threadsPerWorker:
      parseIntInRange(threads, 1, 16) ??
      parseIntInRange(env.LIVE_EXPLAINER_KOKORO_THREADS, 1, 16) ??
      defaultThreads,
  };
}

/** The GPU path needs Apple Silicon and macOS 14 (Darwin 23), the oldest system MLX supports. */
export function isGpuSupported({ platform = process.platform, arch = process.arch, release = os.release() } = {}) {
  return platform === 'darwin' && arch === 'arm64' && Number.parseInt(release, 10) >= 23;
}

export function getGpuDir(kokoroDir) {
  return path.join(kokoroDir, 'gpu');
}

/**
 * Decide whether narration runs on the GPU, from the files and the setup marker alone.
 * @returns {{ supported: boolean, ready: boolean, device: 'gpu' | 'cpu', reason: string | null }}
 */
function readGpuStatus(kokoroDir, marker, { env = process.env, supported = isGpuSupported() } = {}) {
  const gpu = marker?.gpu;
  const ready =
    supported &&
    gpu?.ok === true &&
    gpu.version === KOKORO_GPU_VERSION &&
    isExecutableFile(getVenvPythonPath(kokoroDir)) &&
    GPU_FILES.every((name) => fsSync.existsSync(path.join(getGpuDir(kokoroDir), name)));
  const forcedCpu = String(env.LIVE_EXPLAINER_KOKORO_DEVICE || '').trim().toLowerCase() === 'cpu';
  let reason = null;
  if (!supported) reason = 'no supported GPU (needs Apple Silicon and macOS 14 or newer)';
  else if (!ready) reason = gpu?.reason || 'not set up';
  else if (forcedCpu) reason = 'LIVE_EXPLAINER_KOKORO_DEVICE=cpu';
  return { supported, ready, device: ready && !forcedCpu ? 'gpu' : 'cpu', reason };
}

function readRuntimeMarker(kokoroDir) {
  try {
    const raw = fsSync.readFileSync(getRuntimeMarkerPath(kokoroDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Inspect Kokoro installation status in `$LIVE_EXPLAINER_HOME/voices/kokoro/`.
 * Never spawns processes or touches the network.
 * @param {{ homeDir?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export async function getKokoroStatus(opts = {}) {
  const env = opts.env || process.env;
  const dir = getKokoroDir(opts.homeDir);
  const files = [];
  for (const spec of KOKORO_FILES) {
    const filePath = path.join(dir, spec.name);
    let exists = false;
    let sizeBytes = 0;
    try {
      const st = await fs.stat(filePath);
      if (st.isFile() && st.size > 0) {
        exists = true;
        sizeBytes = st.size;
      }
    } catch {
      exists = false;
    }
    files.push({
      ...spec,
      path: filePath,
      exists,
      sizeBytes,
    });
  }
  const modelsPresent = files.every((f) => f.exists);
  const uvPath = findUv({ env });
  const venvPythonPath = getVenvPythonPath(dir);
  const venvPython = isExecutableFile(venvPythonPath) ? venvPythonPath : null;
  const runtime = venvPython ? 'venv' : uvPath ? 'uv' : null;
  const marker = readRuntimeMarker(dir);
  const verified = Boolean(marker && typeof marker.python === 'string' && isExecutableFile(marker.python));
  const pool = resolvePoolConfig({ env });
  const gpu = readGpuStatus(dir, marker, { env, supported: opts.gpuSupported });
  return {
    dir,
    modelsPresent,
    uvAvailable: uvPath !== null,
    uvPath,
    venvPython,
    runtime,
    verified,
    installed: modelsPresent && runtime !== null,
    files,
    totalBytesApprox: KOKORO_FILES.reduce((sum, f) => sum + f.sizeBytesApprox, 0),
    packages: [...KOKORO_PACKAGES],
    device: gpu.device,
    gpu: { supported: gpu.supported, ready: gpu.ready, reason: gpu.reason },
    // One GPU worker replaces the CPU pool.
    workers: gpu.device === 'gpu' ? 1 : pool.workers,
    threadsPerWorker: pool.threadsPerWorker,
  };
}

export function tail(text, max = STDERR_TAIL_CHARS) {
  const s = String(text || '');
  return s.length > max ? s.slice(s.length - max) : s;
}

/**
 * Run a command without a shell; never rejects.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
export function defaultRunFn(cmd, args, { timeoutMs = SETUP_COMMAND_TIMEOUT_MS, cwd, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let proc;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      proc = spawn(cmd, args, { cwd, env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err?.message || String(err) });
      return;
    }
    const timer = setTimeout(() => {
      stderr = tail(`${stderr}\n${cmd} timed out after ${timeoutMs} ms`);
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    proc.stdout.on('data', (chunk) => {
      stdout = tail(stdout + chunk.toString('utf8'));
    });
    proc.stderr.on('data', (chunk) => {
      stderr = tail(stderr + chunk.toString('utf8'));
    });
    proc.on('error', (err) => {
      finish({ code: -1, stdout, stderr: tail(`${stderr}\n${err?.message || err}`) });
    });
    proc.on('close', (code, signal) => {
      finish({ code: code ?? (signal ? -1 : null), stdout, stderr });
    });
  });
}

/**
 * Start the real worker once with `python`, synthesize a fixed sentence, and check the WAV.
 * `loadMs` is worker startup (model load); `elapsedMs` is the synthesis alone.
 * @returns {Promise<{ audioMs: number, elapsedMs: number, loadMs: number }>}
 */
export async function defaultVerifyFn({ python, homeDir, threads, workerScript = DEFAULT_WORKER_SCRIPT }) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-kokoro-verify-'));
  const engine = await createKokoroEngine({
    homeDir,
    workerCommand: [python, workerScript],
    workers: 1,
    threads,
    startupTimeoutMs: VERIFY_STARTUP_TIMEOUT_MS,
  });
  try {
    const loadStarted = Date.now();
    await engine.warmUp();
    const loadMs = Date.now() - loadStarted;
    const outPath = path.join(tmpDir, 'verify.wav');
    const started = Date.now();
    await engine.synthToRawWav(VERIFY_SENTENCE, outPath);
    const elapsedMs = Date.now() - started;
    let wav;
    try {
      wav = await readWav(outPath);
    } catch (err) {
      throw new Error(`Test synthesis did not produce a valid WAV file: ${err?.message || err}`);
    }
    const audioMs = Math.round(wav.durationMs);
    if (!(audioMs >= VERIFY_MIN_AUDIO_MS)) {
      throw new Error(`Test synthesis produced only ${audioMs} ms of audio (expected at least ${VERIFY_MIN_AUDIO_MS} ms)`);
    }
    return { audioMs, elapsedMs, loadMs };
  } finally {
    await engine.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function emitProgress(onProgress, event) {
  if (typeof onProgress !== 'function') return;
  try {
    onProgress(event);
  } catch {
    // ignore listener errors
  }
}

async function streamToFile(res, tmpPath, { maxBytes, onChunk }) {
  const fh = await fs.open(tmpPath, 'w');
  let written = 0;
  try {
    const body = res.body;
    if (body && (typeof body[Symbol.asyncIterator] === 'function' || typeof body.getReader === 'function')) {
      const iterable =
        typeof body[Symbol.asyncIterator] === 'function'
          ? body
          : (async function* readAll() {
              const reader = body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) return;
                yield value;
              }
            })();
      for await (const chunk of iterable) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        written += buf.length;
        if (written > maxBytes) {
          if (typeof body.cancel === 'function') body.cancel().catch?.(() => {});
          else if (typeof body.destroy === 'function') body.destroy();
          throw new Error(`download is larger than expected (over ${maxBytes} bytes)`);
        }
        await fh.write(buf);
        onChunk?.(written);
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      written = buf.length;
      if (written > maxBytes) {
        throw new Error(`download is larger than expected (over ${maxBytes} bytes)`);
      }
      await fh.write(buf);
      onChunk?.(written);
    }
  } finally {
    await fh.close();
  }
  return written;
}

export async function downloadModelFile(file, fetchFn, onProgress) {
  const minBytes = Math.floor(file.sizeBytesApprox * (1 - SIZE_TOLERANCE));
  const maxBytes = Math.ceil(file.sizeBytesApprox * (1 + SIZE_TOLERANCE));
  const tmpPath = `${file.path}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    emitProgress(onProgress, { step: 'download', file: file.name, phase: 'start', sizeBytesApprox: file.sizeBytesApprox });
    const res = await fetchFn(file.url);
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res?.status ?? '?'} ${res?.statusText || ''}`.trim());
    }
    let lastDecile = -1;
    const size = await streamToFile(res, tmpPath, {
      maxBytes,
      onChunk: (bytes) => {
        const decile = Math.floor((bytes / file.sizeBytesApprox) * 10);
        if (decile !== lastDecile) {
          lastDecile = decile;
          emitProgress(onProgress, { step: 'download', file: file.name, phase: 'progress', bytes, sizeBytesApprox: file.sizeBytesApprox });
        }
      },
    });
    if (size < minBytes || size > maxBytes) {
      throw new Error(`unexpected size ${size} bytes (expected about ${file.sizeBytesApprox} bytes)`);
    }
    await fs.rename(tmpPath, file.path);
    emitProgress(onProgress, { step: 'download', file: file.name, phase: 'done', bytes: size });
    return size;
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw new Error(`Failed to download ${file.name} from ${file.url}: ${err?.message || err}`);
  }
}

function describeFilesForPlan(files) {
  return files.map((f) => ({
    name: f.name,
    url: f.url,
    sizeBytesApprox: f.sizeBytesApprox,
    sizeApproxLabel: f.sizeApproxLabel,
    exists: f.exists,
  }));
}

function parseLastJsonLine(stdout) {
  const line = String(stdout || '').trim().split('\n').pop();
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Prepare narration on the Apple GPU: install MLX, split the model file that is already on disk,
 * and accept the result only if it matches the CPU voice and is faster. Never throws; the CPU
 * voice keeps working whatever happens here.
 * @returns {Promise<{ ok: boolean, version: number, reason?: string, snrDb?: number, audioMs?: number, cpuMs?: number, gpuMs?: number }>}
 */
async function prepareGpu({ dir, python, uvPath, runFn, files, threads, reuse, onProgress }) {
  const gpuDir = getGpuDir(dir);
  const tmpDir = `${gpuDir}.tmp-${process.pid}`;
  const result = (extra) => {
    emitProgress(onProgress, { step: 'gpu', phase: extra.ok ? 'done' : 'skipped', ...extra });
    return { version: KOKORO_GPU_VERSION, ...extra };
  };
  const run = async (what, cmd, args) => {
    const res = await runFn(cmd, args, { timeoutMs: SETUP_COMMAND_TIMEOUT_MS, cwd: dir });
    if (res?.code === 0) return res;
    const detail = parseLastJsonLine(res?.stdout)?.error || tail(res?.stderr || res?.stdout || '', 600).trim();
    throw new Error(`${what} failed (exit ${res?.code}): ${detail || 'no output'}`);
  };
  const [model, voices] = files.map((f) => f.path);
  try {
    emitProgress(onProgress, { step: 'gpu', phase: 'start' });
    let bundle = gpuDir;
    if (!reuse) {
      if (!uvPath) throw new Error('"uv" was not found, so the GPU packages could not be installed');
      await run('installing the GPU packages', uvPath, ['pip', 'install', '--python', python, ...KOKORO_GPU_PACKAGES]);
      await fs.rm(tmpDir, { recursive: true, force: true });
      await run('preparing the GPU model', python, [GPU_SCRIPT, 'build', '--model', model, '--out', tmpDir]);
      bundle = tmpDir;
    }
    const checkRun = await run('checking the GPU voice', python, [
      GPU_SCRIPT, 'check', '--model', model, '--voices', voices, '--bundle', bundle, '--threads', String(threads),
    ]);
    const { snrDb, audioMs, cpuMs, gpuMs } = parseLastJsonLine(checkRun.stdout) || {};
    if (!(snrDb >= GPU_MIN_SNR_DB)) {
      throw new Error(`the GPU voice did not match the CPU voice (${snrDb} dB, needs ${GPU_MIN_SNR_DB} dB)`);
    }
    if (!(gpuMs < cpuMs)) {
      throw new Error(`the GPU was not faster than the CPU (${gpuMs} ms against ${cpuMs} ms)`);
    }
    if (!reuse) {
      await fs.rm(gpuDir, { recursive: true, force: true });
      await fs.rename(tmpDir, gpuDir);
    }
    return result({ ok: true, snrDb, audioMs, cpuMs, gpuMs });
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    return result({ ok: false, reason: err?.message || String(err) });
  }
}

/**
 * Opt-in Kokoro setup: model files, a private Python environment, and a test synthesis.
 * Without `yes: true`, performs zero network requests and zero filesystem writes and
 * returns the plan. With `yes: true`, every step is skipped when already satisfied.
 * Never throws: failures come back as `{ ok: false, error: 'voice.setup-failed', step, message }`.
 * @param {{
 *   homeDir?: string,
 *   yes?: boolean,
 *   fetchFn?: typeof fetch,
 *   runFn?: (cmd: string, args: string[], opts?: object) => Promise<{ code: number|null, stdout: string, stderr: string }>,
 *   verifyFn?: (opts: { python: string, homeDir: string, modelPath: string, voicesPath: string, threads: number }) => Promise<{ audioMs: number, elapsedMs: number }>,
 *   onProgress?: (event: object) => void,
 *   env?: NodeJS.ProcessEnv,
 *   gpuSupported?: boolean,
 * }} [opts]
 */
export async function setupKokoro(opts = {}) {
  const {
    homeDir,
    yes = false,
    fetchFn = globalThis.fetch,
    runFn = defaultRunFn,
    verifyFn = defaultVerifyFn,
    onProgress,
    env = process.env,
    gpuSupported = isGpuSupported(),
  } = opts;

  let status;
  try {
    status = await getKokoroStatus({ homeDir, env, gpuSupported });
  } catch (err) {
    return {
      ok: false,
      error: 'voice.setup-failed',
      step: 'download',
      message: `Could not inspect the Kokoro install: ${err?.message || err}`,
    };
  }
  const dir = status.dir;
  const venvDir = getVenvDir(dir);
  const venvPythonPath = getVenvPythonPath(dir);

  if (!yes) {
    return {
      ok: true,
      installed: status.installed,
      verified: status.verified,
      downloaded: false,
      runtime: status.runtime,
      dir,
      uvAvailable: status.uvAvailable,
      totalBytesApprox: status.totalBytesApprox,
      files: describeFilesForPlan(status.files),
      packages: [...KOKORO_PACKAGES],
      pythonSpec: KOKORO_PYTHON_SPEC,
      environment: { path: venvDir, exists: status.venvPython !== null },
      device: status.device,
      gpu: { ...status.gpu, packages: gpuSupported ? [...KOKORO_GPU_PACKAGES] : [] },
    };
  }

  const fileResults = status.files.map((f) => ({
    name: f.name,
    url: f.url,
    sizeBytes: f.sizeBytes,
    downloaded: false,
  }));
  let downloaded = false;
  let environmentCreated = false;
  let step = 'download';

  const fail = (message, extra = {}) => ({
    ok: false,
    error: 'voice.setup-failed',
    step,
    message,
    installed: false,
    verified: false,
    downloaded,
    environmentCreated,
    dir,
    uvAvailable: findUv({ env }) !== null,
    totalBytesApprox: status.totalBytesApprox,
    files: fileResults,
    packages: [...KOKORO_PACKAGES],
    verify: null,
    ...extra,
  });

  try {
    // a. Model files
    await fs.mkdir(dir, { recursive: true });
    for (let i = 0; i < status.files.length; i++) {
      const file = status.files[i];
      if (file.exists) continue;
      if (typeof fetchFn !== 'function') {
        return fail('No fetch implementation is available to download the Kokoro model files.');
      }
      try {
        const size = await downloadModelFile(file, fetchFn, onProgress);
        fileResults[i] = { ...fileResults[i], sizeBytes: size, downloaded: true };
        downloaded = true;
      } catch (err) {
        return fail(err?.message || String(err));
      }
    }

    // b. Private Python environment
    step = 'environment';
    if (!isExecutableFile(venvPythonPath)) {
      const uvPath = findUv({ env });
      if (!uvPath) {
        return fail(
          'Kokoro needs "uv" (the Python package manager from Astral) to create its private Python environment, and it was not found on PATH, ~/.local/bin, ~/.cargo/bin, /opt/homebrew/bin or /usr/local/bin. Install it from https://docs.astral.sh/uv/ (or set LIVE_EXPLAINER_UV to its path), then run "live-explainer setup-voice --voice kokoro --yes" again.',
          { uvAvailable: false }
        );
      }
      await fs.rm(venvDir, { recursive: true, force: true });
      emitProgress(onProgress, { step: 'environment', phase: 'venv', python: KOKORO_PYTHON_SPEC });
      const venvRes = await runFn(uvPath, ['venv', '--python', KOKORO_PYTHON_SPEC, venvDir], {
        timeoutMs: SETUP_COMMAND_TIMEOUT_MS,
        cwd: dir,
      });
      if (venvRes?.code !== 0 || !isExecutableFile(venvPythonPath)) {
        await fs.rm(venvDir, { recursive: true, force: true }).catch(() => {});
        return fail(
          `"uv venv" failed to create the Kokoro Python environment (exit ${venvRes?.code}): ${tail(venvRes?.stderr || venvRes?.stdout || '', 1500).trim() || 'no output'}`
        );
      }
      emitProgress(onProgress, { step: 'environment', phase: 'install', packages: [...KOKORO_PACKAGES] });
      const pipRes = await runFn(uvPath, ['pip', 'install', '--python', venvPythonPath, ...KOKORO_PACKAGES], {
        timeoutMs: SETUP_COMMAND_TIMEOUT_MS,
        cwd: dir,
      });
      if (pipRes?.code !== 0) {
        await fs.rm(venvDir, { recursive: true, force: true }).catch(() => {});
        return fail(
          `"uv pip install" failed for ${KOKORO_PACKAGES.join(' ')} (exit ${pipRes?.code}): ${tail(pipRes?.stderr || pipRes?.stdout || '', 1500).trim() || 'no output'}`
        );
      }
      environmentCreated = true;
    }

    // c. Verify with a real test synthesis
    step = 'verify';
    await fs.rm(getRuntimeMarkerPath(dir), { force: true });
    const { threadsPerWorker } = resolvePoolConfig({ env });
    emitProgress(onProgress, { step: 'verify', phase: 'start', threads: threadsPerWorker });
    let verify;
    try {
      const res = await verifyFn({
        python: venvPythonPath,
        homeDir: resolveHomeDir(homeDir),
        modelPath: status.files[0].path,
        voicesPath: status.files[1].path,
        threads: threadsPerWorker,
      });
      verify = {
        audioMs: Math.round(Number(res?.audioMs) || 0),
        elapsedMs: Math.round(Number(res?.elapsedMs) || 0),
        ...(Number.isFinite(Number(res?.loadMs)) ? { loadMs: Math.round(Number(res.loadMs)) } : {}),
      };
    } catch (err) {
      return fail(`Kokoro test synthesis failed: ${err?.message || err}`);
    }
    if (!(verify.audioMs >= VERIFY_MIN_AUDIO_MS)) {
      return fail(`Kokoro test synthesis produced only ${verify.audioMs} ms of audio.`);
    }

    emitProgress(onProgress, { step: 'verify', phase: 'done', ...verify });

    // d. Faster narration on the Apple GPU (optional; the CPU voice above already works)
    step = 'gpu';
    const gpu = gpuSupported
      ? await prepareGpu({
          dir,
          python: venvPythonPath,
          uvPath: findUv({ env }),
          runFn,
          files: status.files,
          threads: threadsPerWorker,
          reuse: status.gpu.ready && !downloaded && !environmentCreated,
          onProgress,
        })
      : null;

    const marker = {
      python: venvPythonPath,
      packages: [...KOKORO_PACKAGES],
      pythonSpec: KOKORO_PYTHON_SPEC,
      threads: threadsPerWorker,
      verifiedAt: new Date().toISOString(),
      audioMs: verify.audioMs,
      elapsedMs: verify.elapsedMs,
      ...(verify.loadMs !== undefined ? { loadMs: verify.loadMs } : {}),
      ...(gpu ? { gpu } : {}),
    };
    const markerPath = getRuntimeMarkerPath(dir);
    const markerTmp = `${markerPath}.tmp-${process.pid}`;
    await fs.writeFile(markerTmp, JSON.stringify(marker, null, 2) + '\n', 'utf8');
    await fs.rename(markerTmp, markerPath);

    const after = await getKokoroStatus({ homeDir, env, gpuSupported });
    return {
      ok: true,
      installed: after.installed,
      verified: after.verified,
      downloaded,
      environmentCreated,
      runtime: after.runtime,
      dir,
      uvAvailable: after.uvAvailable,
      totalBytesApprox: after.totalBytesApprox,
      files: fileResults.map((f, i) => ({ ...f, sizeBytes: after.files[i]?.sizeBytes ?? f.sizeBytes })),
      packages: [...KOKORO_PACKAGES],
      verify,
      device: after.device,
      gpu: { ...after.gpu, ...(gpu || {}) },
    };
  } catch (err) {
    return fail(err?.message || String(err));
  }
}

function toKokoroSpeed(rate) {
  const num = Number(rate);
  if (!Number.isFinite(num) || num <= 0) return 1.0;
  // Support either speed multiplier (0.5..3.0) or WPM (e.g. 185)
  if (num <= 3.0) return Number(num.toFixed(2));
  return Math.max(0.5, Math.min(2.0, Number((num / 185).toFixed(2))));
}

function engineUnavailable(message) {
  const err = new Error(message);
  err.code = 'voice.engine-unavailable';
  return err;
}

/** A failure of the worker or GPU rather than of the text: worth retrying on another device. */
function workerFault(message) {
  return Object.assign(synthesisError(message), { workerFault: true });
}

function synthesisError(message) {
  const err = new Error(message);
  err.code = 'voice.synthesis-failed';
  return err;
}

/**
 * Create a Kokoro TTS engine backed by persistent python workers: one worker on the Apple GPU when
 * setup has verified it, otherwise a small CPU pool. If the GPU fails at any point, the sentence is
 * redone on the CPU pool, which then takes over for good.
 * Workers start lazily (or via warmUp()) and are all shut down by close().
 * @param {{
 *   homeDir?: string, voiceName?: string, rate?: number,
 *   workerCommand?: string[], workerScript?: string, skipModelCheck?: boolean,
 *   startupTimeoutMs?: number, requestTimeoutMs?: number,
 *   workers?: number, threads?: number, env?: NodeJS.ProcessEnv, uvPath?: string | null,
 *   gpuDir?: string, gpuSupported?: boolean,
 *   onResourcesChange?: (res: { pids: number[] }) => void,
 * }} [opts]
 */
export async function createKokoroEngine(opts = {}) {
  const env = opts.env || process.env;
  const voiceName = opts.voiceName || 'af_heart';
  const rate = Number.isFinite(Number(opts.rate)) && Number(opts.rate) > 0 ? Number(opts.rate) : 185;
  const speed = toKokoroSpeed(rate);
  const kokoroDir = getKokoroDir(opts.homeDir);
  const modelPath = path.join(kokoroDir, 'kokoro-v1.0.onnx');
  const voicesPath = path.join(kokoroDir, 'voices-v1.0.bin');
  const workerScript = opts.workerScript || DEFAULT_WORKER_SCRIPT;
  const startupTimeoutMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { workers: poolSize, threadsPerWorker } = resolvePoolConfig({
    workers: opts.workers,
    threads: opts.threads,
    env,
  });
  const workerArgs = ['--model', modelPath, '--voices', voicesPath, '--threads', String(threadsPerWorker)];

  let runtime;
  let baseCommand;
  let gpuDir = opts.gpuDir || null;
  if (opts.workerCommand) {
    runtime = 'command';
    baseCommand = [...opts.workerCommand];
  } else {
    const status = await getKokoroStatus({ homeDir: opts.homeDir, env, gpuSupported: opts.gpuSupported });
    if (!opts.skipModelCheck && !status.modelsPresent) {
      throw engineUnavailable(
        `Kokoro model files not found in ${kokoroDir}. Run "live-explainer setup-voice --voice kokoro --yes" to install it.`
      );
    }
    if (!gpuDir && status.device === 'gpu') gpuDir = getGpuDir(kokoroDir);
    const venvPythonPath = getVenvPythonPath(kokoroDir);
    const uvPath = opts.uvPath !== undefined ? opts.uvPath : findUv({ env });
    if (isExecutableFile(venvPythonPath)) {
      runtime = 'venv';
      baseCommand = [venvPythonPath, workerScript];
    } else if (uvPath) {
      runtime = 'uv';
      baseCommand = [uvPath, 'run', '--python', KOKORO_PYTHON_SPEC];
      for (const pkg of KOKORO_PACKAGES) baseCommand.push('--with', pkg);
      baseCommand.push('python', workerScript);
    } else {
      throw engineUnavailable(
        'Kokoro has no Python runtime on this machine (no private environment and no "uv" found). Run "live-explainer setup-voice --voice kokoro --yes" to set it up.'
      );
    }
  }
  const spawnCmd = baseCommand[0];
  const spawnArgs = [...baseCommand.slice(1), ...workerArgs];

  let device = gpuDir ? 'gpu' : 'cpu';
  let gpuError = null;
  let cpuSwitch = null;
  let closed = false;
  let nextId = 1;
  let lastPidsKey = '';
  const slots = Array.from({ length: poolSize }, (_, index) => ({
    index,
    child: null,
    rl: null,
    readyPromise: null,
    pending: new Map(),
    queue: Promise.resolve(),
    load: 0,
  }));

  function isLive(proc) {
    return Boolean(proc && proc.pid && proc.exitCode === null && proc.signalCode === null);
  }

  function getChildPids() {
    const pids = [];
    for (const slot of slots) {
      if (isLive(slot.child)) pids.push(slot.child.pid);
    }
    return pids;
  }

  function notifyResources() {
    const pids = getChildPids();
    const key = [...pids].sort((a, b) => a - b).join(',');
    if (key === lastPidsKey) return;
    lastPidsKey = key;
    if (typeof opts.onResourcesChange === 'function') {
      try {
        opts.onResourcesChange({ pids });
      } catch {
        // ignore listener errors
      }
    }
  }

  function terminateWorkerSync(proc, rlInstance) {
    if (rlInstance) {
      try {
        rlInstance.close();
      } catch {
        // ignore
      }
    }
    if (proc) {
      try {
        proc.stdin?.destroy();
        proc.stdout?.destroy();
        proc.stderr?.destroy();
      } catch {
        // ignore
      }
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  async function terminateAndWait(proc, rlInstance) {
    if (!proc) return;
    const exited = new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      const fallback = setTimeout(resolve, 500);
      fallback.unref?.();
      proc.once('exit', () => {
        clearTimeout(fallback);
        resolve();
      });
    });
    terminateWorkerSync(proc, rlInstance);
    await exited;
  }

  function rejectPending(slot, err) {
    for (const [, p] of slot.pending) {
      p.reject(err);
    }
    slot.pending.clear();
  }

  function spawnWorker(slot) {
    if (slot.readyPromise) return slot.readyPromise;
    if (closed) return Promise.reject(synthesisError('Kokoro worker has been closed'));
    const attemptPromise = new Promise((resolve, reject) => {
      let proc;
      try {
        const deviceArgs = device === 'gpu' ? ['--gpu', gpuDir] : [];
        proc = spawn(spawnCmd, [...spawnArgs, ...deviceArgs], { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(err);
        return;
      }
      slot.child = proc;
      notifyResources();
      let stderrBuf = '';
      let settled = false;

      proc.stdin.on('error', () => {
        // EPIPE when the worker dies; surfaced through the exit handler
      });

      const clearStateIfCurrent = () => {
        const current = slot.child === proc;
        if (current) {
          slot.child = null;
          slot.rl = null;
        }
        if (slot.readyPromise === attemptPromise) {
          slot.readyPromise = null;
        }
        if (current) notifyResources();
      };

      const timer = setTimeout(async () => {
        if (settled) return;
        settled = true;
        const procRl = slot.child === proc ? slot.rl : null;
        clearStateIfCurrent();
        await terminateAndWait(proc, procRl);
        reject(workerFault(`Kokoro worker startup timed out after ${startupTimeoutMs} ms`));
      }, startupTimeoutMs);

      proc.stderr.on('data', (chunk) => {
        stderrBuf = tail(stderrBuf + chunk.toString('utf8'));
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          clearStateIfCurrent();
          reject(err);
        }
        rejectPending(slot, err);
      });

      proc.on('exit', (code, signal) => {
        clearTimeout(timer);
        const exitErr = workerFault(
          `Kokoro worker exited unexpectedly (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`
        );
        if (!settled) {
          settled = true;
          clearStateIfCurrent();
          reject(exitErr);
        } else {
          clearStateIfCurrent();
        }
        rejectPending(slot, exitErr);
      });

      const procRl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      slot.rl = procRl;
      procRl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!settled && msg && typeof msg === 'object' && 'ready' in msg) {
          settled = true;
          clearTimeout(timer);
          if (msg.ready) {
            if (device === 'gpu' && msg.device !== 'gpu') {
              // The worker could not use the GPU and is already running on the CPU.
              device = 'cpu';
              gpuError = msg.gpuError || 'the GPU was not available';
            }
            resolve(msg);
          } else {
            clearStateIfCurrent();
            terminateWorkerSync(proc, procRl);
            reject(synthesisError(msg.error || 'Kokoro worker failed to initialize'));
          }
          return;
        }
        if (msg && msg.id != null && slot.pending.has(msg.id)) {
          const entry = slot.pending.get(msg.id);
          slot.pending.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg);
          } else {
            const makeError = msg.gpuFailed ? workerFault : synthesisError;
            entry.reject(makeError(msg.error || 'Kokoro synthesis error'));
          }
        }
      });
    });

    // A startup failure is reported to whoever awaits it; avoid unhandled-rejection noise otherwise.
    attemptPromise.catch(() => {});
    slot.readyPromise = attemptPromise;
    return attemptPromise;
  }

  function isStarted(slot) {
    // A slot with queued work is about to start even before its spawn microtask runs.
    return Boolean(slot.readyPromise || isLive(slot.child) || slot.load > 0);
  }

  function usableSlots() {
    return device === 'gpu' ? slots.slice(0, 1) : slots;
  }

  function pickSlot() {
    const usable = usableSlots();
    const started = usable.filter(isStarted);
    const idleStarted = started.find((s) => s.load === 0);
    if (idleStarted) return idleStarted;
    const unstarted = usable.find((s) => !isStarted(s));
    if (unstarted) return unstarted;
    let best = usable[0];
    for (const s of usable) {
      if (s.load < best.load) best = s;
    }
    return best;
  }

  /** Stop the GPU worker and use the CPU pool from now on. Safe to call more than once. */
  function switchToCpu(reason) {
    if (!cpuSwitch) {
      if (device === 'gpu') {
        device = 'cpu';
        gpuError = reason;
      }
      const slot = slots[0];
      cpuSwitch = terminateAndWait(slot.child, slot.rl);
    }
    return cpuSwitch;
  }

  async function sendRequest(payload) {
    const usedGpu = device === 'gpu';
    try {
      return await dispatch(payload, { pipelined: usedGpu });
    } catch (err) {
      if (!usedGpu || closed || !err?.workerFault) throw err;
      await switchToCpu(err.message);
      return dispatch(payload);
    }
  }

  function dispatch(payload, { pipelined = false } = {}) {
    if (closed) return Promise.reject(synthesisError('Kokoro worker has been closed'));
    const slot = pickSlot();
    slot.load++;
    const run = async () => {
      if (closed) throw synthesisError('Kokoro worker has been closed');
      await spawnWorker(slot);
      const proc = slot.child;
      if (!proc || !proc.stdin.writable) {
        throw synthesisError('Kokoro worker stdin is not writable');
      }
      const id = nextId++;
      const req = { id, ...payload };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          slot.pending.delete(id);
          reject(workerFault(`Kokoro synthesis timed out after ${requestTimeoutMs} ms`));
          // A worker that misses a request deadline is wedged: replace it on the next request.
          if (slot.child === proc) terminateWorkerSync(proc, slot.rl);
        }, requestTimeoutMs);

        slot.pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });

        try {
          proc.stdin.write(JSON.stringify(req) + '\n');
        } catch (err) {
          slot.pending.delete(id);
          clearTimeout(timer);
          reject(synthesisError(`Kokoro worker write failed: ${err?.message || err}`));
        }
      });
    };

    // The GPU worker overlaps two requests itself; CPU workers take one at a time.
    const result = pipelined ? run() : slot.queue.then(run, run);
    if (!pipelined) slot.queue = result.catch(() => {});
    return result.finally(() => {
      slot.load--;
    });
  }

  async function closeSlot(slot) {
    const proc = slot.child;
    if (!proc) {
      slot.readyPromise = null;
      return;
    }
    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };
      if (proc.exitCode !== null || proc.signalCode !== null) {
        finished = true;
        resolve();
        return;
      }
      proc.once('exit', done);
      try {
        if (proc.stdin.writable) {
          proc.stdin.write(JSON.stringify({ id: 0, cmd: 'quit' }) + '\n');
          proc.stdin.end();
        }
      } catch {
        // ignore
      }
      const termTimer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, 800);
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 1800);
    });
    if (slot.child === proc) {
      if (slot.rl) {
        slot.rl.close();
        slot.rl = null;
      }
      slot.child = null;
    }
    slot.readyPromise = null;
  }

  return {
    engine: 'kokoro',
    voiceName,
    rate,
    runtime,
    get workers() {
      return usableSlots().length;
    },
    threadsPerWorker,
    get device() {
      return device;
    },
    get gpuError() {
      return gpuError;
    },
    getChildPids,
    async warmUp() {
      if (closed) return { workers: 0, threadsPerWorker, device };
      if (device === 'gpu') {
        try {
          await spawnWorker(slots[0]);
        } catch (err) {
          if (closed) throw err;
          await switchToCpu(err.message);
        }
      }
      await Promise.all(usableSlots().map((slot) => spawnWorker(slot)));
      return { workers: usableSlots().length, threadsPerWorker, device };
    },
    async synthToRawWav(text, outPath) {
      await sendRequest({ text, voice: voiceName, speed, out: outPath });
      return outPath;
    },
    async close() {
      closed = true;
      await Promise.all(slots.map((slot) => closeSlot(slot)));
      notifyResources();
    },
  };
}
