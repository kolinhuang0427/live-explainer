import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';

import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';
import { createTempDir, createTempHome } from './helpers/temp-home.mjs';
import { getFilmPaths } from '../plugin/lib/paths.mjs';
import { readDaemonInfo } from '../plugin/lib/store.mjs';

import { collectDoctorReport } from '../plugin/lib/doctor.mjs';
import {
  buildVoiceAdvice,
  createVoice,
  detectVoiceCapabilities,
} from '../plugin/lib/voice/index.mjs';
import {
  DEFAULT_WORKER_SCRIPT,
  GPU_SCRIPT,
  KOKORO_FILES,
  KOKORO_GPU_PACKAGES,
  KOKORO_GPU_VERSION,
  KOKORO_PACKAGES,
  KOKORO_PYTHON_SPEC,
  createKokoroEngine,
  findUv,
  getKokoroStatus,
  isGpuSupported,
  resolvePoolConfig,
  setupKokoro,
} from '../plugin/lib/voice/kokoro.mjs';

const tempDirs = [];
const cleanups = [];

async function makeTempDir(prefix = 'lx-kokoro-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function writeExecutable(filePath, content = '#!/bin/sh\nexit 0\n') {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  await fs.chmod(filePath, 0o755);
  return filePath;
}

/**
 * Python worker stub speaking the kokoro_worker.py protocol.
 * Logs argv per process and pid/start/end per request; sleeps `delayMs` per request;
 * exits abruptly (no reply) when the text contains CRASH, and refuses text that contains BADTEXT.
 * With --gpu, `gpu` picks the behaviour: "ok", "unavailable" (reports the CPU), "fail" (every request
 * reports gpuFailed), "crash" (dies on the first request) or "pair" (answers only once two requests
 * have arrived, which hangs unless the engine sends them without waiting).
 */
function workerStubSource({ argvLog, requestLog, delayMs = 0, gpu = 'ok' }) {
  return `#!/usr/bin/env python3
import argparse, json, math, os, struct, sys, time, wave

parser = argparse.ArgumentParser()
parser.add_argument("--model", required=True)
parser.add_argument("--voices", required=True)
parser.add_argument("--threads", type=int, default=0)
parser.add_argument("--gpu")
args, _extra = parser.parse_known_args()
gpu_mode = ${JSON.stringify(gpu)} if args.gpu else None

with open(${JSON.stringify(argvLog)}, "a") as f:
    f.write(json.dumps({"pid": os.getpid(), "argv": sys.argv[1:]}) + "\\n")

ready = {"ready": True, "voices": ["af_heart"], "threads": args.threads, "device": "gpu" if gpu_mode else "cpu"}
if gpu_mode == "unavailable":
    ready.update(device="cpu", gpuError="no Metal device")
sys.stdout.write(json.dumps(ready) + "\\n")
sys.stdout.flush()

PERIOD = b"".join(struct.pack("<h", int(math.sin(2 * math.pi * i / 75) * 7000)) for i in range(75))

def answer(req):
    text = req["text"]
    start = time.time()
    time.sleep(${delayMs / 1000})
    sr = 24000
    n = int(len(text) * 0.06 * sr)
    frames = (PERIOD * (n // 75 + 1))[: n * 2]
    with wave.open(req["out"], "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(frames)
    with open(${JSON.stringify(requestLog)}, "a") as f:
        f.write(json.dumps({"pid": os.getpid(), "start": start, "end": time.time()}) + "\\n")
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "out": req["out"], "sampleRate": sr}) + "\\n")
    sys.stdout.flush()

held = []
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    if req.get("cmd") == "quit":
        sys.stdout.write(json.dumps({"id": req.get("id", 0), "ok": True, "quit": True}) + "\\n")
        sys.stdout.flush()
        break
    text = req["text"]
    if "CRASH" in text or gpu_mode == "crash":
        os._exit(3)
    if gpu_mode == "fail":
        sys.stdout.write(json.dumps({"id": req["id"], "ok": False, "error": "GPU narration failed: out of memory", "gpuFailed": True}) + "\\n")
        sys.stdout.flush()
        continue
    if "BADTEXT" in text:
        sys.stdout.write(json.dumps({"id": req["id"], "ok": False, "error": "no phonemes"}) + "\\n")
        sys.stdout.flush()
        continue
    if gpu_mode == "pair":
        held.append(req)
        if len(held) < 2:
            continue
    else:
        held = [req]
    for req in held:
        answer(req)
    held = []
`;
}

async function readJsonLines(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function makeStub(dir, { delayMs = 0, executablePath = null, gpu } = {}) {
  const argvLog = path.join(dir, 'argv.log');
  const requestLog = path.join(dir, 'requests.log');
  const stubPath = executablePath || path.join(dir, 'stub_worker.py');
  await writeExecutable(stubPath, workerStubSource({ argvLog, requestLog, delayMs, gpu }));
  return { stubPath, argvLog, requestLog };
}

async function makeFakeModels(homeDir) {
  const kokoroDir = path.join(homeDir, 'voices', 'kokoro');
  await fs.mkdir(kokoroDir, { recursive: true });
  for (const f of KOKORO_FILES) {
    await fs.writeFile(path.join(kokoroDir, f.name), 'fake-model-bytes');
  }
  return kokoroDir;
}

function bytesStream(totalBytes, chunkBytes = 1 << 20) {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const n = Math.min(chunkBytes, totalBytes - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n));
    },
  });
}

/** fetch stand-in that streams a body of `sizeFor(name)` bytes and never buffers. */
function makeFetch(sizeFor, { status = 200 } = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const name = url.split('/').pop();
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Not Found',
      body: status === 200 ? bytesStream(sizeFor(name)) : null,
      arrayBuffer: async () => {
        throw new Error('setupKokoro must stream downloads, not buffer them');
      },
    };
  };
  return { fetchFn, calls };
}

/** runFn stand-in: records calls; `uv venv` creates an executable venv python. */
function makeRunFn({ venvResult = { code: 0, stdout: '', stderr: '' }, pipResult = { code: 0, stdout: '', stderr: '' } } = {}) {
  const calls = [];
  const runFn = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'venv') {
      const venvDir = args[args.length - 1];
      await fs.mkdir(path.join(venvDir, 'lib'), { recursive: true });
      if (venvResult.code === 0) {
        await writeExecutable(path.join(venvDir, 'bin', 'python'));
      }
      return venvResult;
    }
    if (args[0] === 'pip') return pipResult;
    return { code: 1, stdout: '', stderr: `unexpected command ${args.join(' ')}` };
  };
  return { runFn, calls };
}

async function listDir(dir) {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

describe('kokoro: findUv', () => {
  it('finds uv on PATH, honours LIVE_EXPLAINER_UV, falls back to home install dirs, and returns null when absent', async () => {
    const dir = await makeTempDir('lx-finduv-');
    const pathDir = path.join(dir, 'pathbin');
    const emptyDir = path.join(dir, 'empty');
    const home = path.join(dir, 'home');
    await fs.mkdir(emptyDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const onPath = await writeExecutable(path.join(pathDir, 'uv'));

    // PATH hit (a non-executable uv earlier on PATH is skipped)
    const nonExecDir = path.join(dir, 'nonexec');
    await fs.mkdir(nonExecDir, { recursive: true });
    await fs.writeFile(path.join(nonExecDir, 'uv'), 'not executable', { mode: 0o644 });
    assert.equal(
      findUv({ env: { PATH: [nonExecDir, pathDir].join(path.delimiter), HOME: home }, fallbackDirs: [] }),
      onPath
    );

    // LIVE_EXPLAINER_UV wins over PATH when executable; ignored when not executable
    const override = await writeExecutable(path.join(dir, 'custom', 'my-uv'));
    assert.equal(
      findUv({ env: { PATH: pathDir, HOME: home, LIVE_EXPLAINER_UV: override }, fallbackDirs: [] }),
      override
    );
    assert.equal(
      findUv({ env: { PATH: pathDir, HOME: home, LIVE_EXPLAINER_UV: path.join(nonExecDir, 'uv') }, fallbackDirs: [] }),
      onPath
    );

    // Fallback: ~/.local/bin then ~/.cargo/bin, derived from env.HOME (GUI hosts with a short PATH)
    const cargoUv = await writeExecutable(path.join(home, '.cargo', 'bin', 'uv'));
    assert.equal(findUv({ env: { PATH: emptyDir, HOME: home } }), cargoUv);
    const localUv = await writeExecutable(path.join(home, '.local', 'bin', 'uv'));
    assert.equal(findUv({ env: { PATH: emptyDir, HOME: home } }), localUv);

    // None found
    const bareHome = path.join(dir, 'bare-home');
    await fs.mkdir(bareHome, { recursive: true });
    assert.equal(
      findUv({
        env: { PATH: emptyDir, HOME: bareHome },
        fallbackDirs: [path.join(bareHome, '.local', 'bin'), path.join(bareHome, '.cargo', 'bin')],
      }),
      null
    );
  });
});

describe('kokoro: pool configuration and status', () => {
  it('derives worker/thread defaults from CPU count and honours opts then env overrides', () => {
    assert.deepEqual(resolvePoolConfig({ cpuCount: 10, env: {} }), { workers: 2, threadsPerWorker: 3 });
    assert.deepEqual(resolvePoolConfig({ cpuCount: 4, env: {} }), { workers: 1, threadsPerWorker: 2 });
    assert.deepEqual(resolvePoolConfig({ cpuCount: 6, env: {} }), { workers: 2, threadsPerWorker: 2 });
    assert.deepEqual(resolvePoolConfig({ cpuCount: 16, env: {} }), { workers: 2, threadsPerWorker: 4 });
    assert.deepEqual(
      resolvePoolConfig({
        cpuCount: 10,
        env: { LIVE_EXPLAINER_KOKORO_WORKERS: '3', LIVE_EXPLAINER_KOKORO_THREADS: '5' },
      }),
      { workers: 3, threadsPerWorker: 5 }
    );
    assert.deepEqual(
      resolvePoolConfig({
        cpuCount: 10,
        workers: 1,
        threads: 2,
        env: { LIVE_EXPLAINER_KOKORO_WORKERS: '3', LIVE_EXPLAINER_KOKORO_THREADS: '5' },
      }),
      { workers: 1, threadsPerWorker: 2 }
    );
    // Out-of-range values are ignored
    assert.deepEqual(
      resolvePoolConfig({
        cpuCount: 10,
        env: { LIVE_EXPLAINER_KOKORO_WORKERS: '9', LIVE_EXPLAINER_KOKORO_THREADS: '0' },
      }),
      { workers: 2, threadsPerWorker: 3 }
    );
  });

  it('getKokoroStatus reports runtime, venv python and verification marker', async () => {
    const homeDir = await makeTempDir('lx-kstatus-');
    const fakeUv = await writeExecutable(path.join(homeDir, 'tools', 'uv'));
    const env = { PATH: '', HOME: homeDir, LIVE_EXPLAINER_UV: fakeUv };

    const empty = await getKokoroStatus({ homeDir, env });
    assert.equal(empty.modelsPresent, false);
    assert.equal(empty.uvAvailable, true);
    assert.equal(empty.uvPath, fakeUv);
    assert.equal(empty.venvPython, null);
    assert.equal(empty.runtime, 'uv');
    assert.equal(empty.verified, false);
    assert.equal(empty.installed, false);
    assert.deepEqual(empty.packages, KOKORO_PACKAGES);
    assert.ok(empty.workers >= 1 && empty.threadsPerWorker >= 1);

    const kokoroDir = await makeFakeModels(homeDir);
    const venvPython = await writeExecutable(path.join(kokoroDir, 'venv', 'bin', 'python'));
    const withVenv = await getKokoroStatus({ homeDir, env });
    assert.equal(withVenv.installed, true);
    assert.equal(withVenv.runtime, 'venv');
    assert.equal(withVenv.venvPython, venvPython);
    assert.equal(withVenv.verified, false);

    await fs.writeFile(path.join(kokoroDir, 'runtime.json'), JSON.stringify({ python: venvPython }));
    assert.equal((await getKokoroStatus({ homeDir, env })).verified, true);

    // Marker whose python vanished is not "verified"
    await fs.rm(path.join(kokoroDir, 'venv'), { recursive: true });
    const gone = await getKokoroStatus({ homeDir, env });
    assert.equal(gone.verified, false);
    assert.equal(gone.runtime, 'uv');
  });
});

describe('kokoro: runtime choice', () => {
  it('prefers the private venv python over uv', async () => {
    const dir = await makeTempDir('lx-kruntime-venv-');
    const homeDir = path.join(dir, 'home');
    const kokoroDir = await makeFakeModels(homeDir);
    const venvStub = await makeStub(dir, { executablePath: path.join(kokoroDir, 'venv', 'bin', 'python') });
    await fs.mkdir(path.join(dir, 'uvlogs'), { recursive: true });
    const uvStub = await makeStub(path.join(dir, 'uvlogs'), { executablePath: path.join(dir, 'uvbin', 'uv') });

    const engine = await createKokoroEngine({
      homeDir,
      workers: 1,
      threads: 3,
      env: { ...process.env, LIVE_EXPLAINER_UV: uvStub.stubPath },
    });
    cleanups.push(() => engine.close());
    assert.equal(engine.runtime, 'venv');

    const out = path.join(dir, 'a.wav');
    await engine.synthToRawWav('Venv runtime beat.', out);
    await engine.close();

    const procs = await readJsonLines(venvStub.argvLog);
    assert.equal(procs.length, 1);
    assert.deepEqual(procs[0].argv, [
      DEFAULT_WORKER_SCRIPT,
      '--model',
      path.join(kokoroDir, 'kokoro-v1.0.onnx'),
      '--voices',
      path.join(kokoroDir, 'voices-v1.0.bin'),
      '--threads',
      '3',
    ]);
    assert.deepEqual(await readJsonLines(uvStub.argvLog), []);
  });

  it('falls back to uv run with the pinned packages and python spec', async () => {
    const dir = await makeTempDir('lx-kruntime-uv-');
    const homeDir = path.join(dir, 'home');
    const kokoroDir = await makeFakeModels(homeDir);
    const uvStub = await makeStub(dir, { executablePath: path.join(dir, 'uvbin', 'uv') });

    const engine = await createKokoroEngine({
      homeDir,
      workers: 1,
      threads: 2,
      env: { PATH: '', HOME: dir, LIVE_EXPLAINER_UV: uvStub.stubPath },
    });
    cleanups.push(() => engine.close());
    assert.equal(engine.runtime, 'uv');
    await engine.synthToRawWav('Uv runtime beat.', path.join(dir, 'b.wav'));
    await engine.close();

    const procs = await readJsonLines(uvStub.argvLog);
    assert.equal(procs.length, 1);
    assert.deepEqual(procs[0].argv, [
      'run',
      '--python',
      KOKORO_PYTHON_SPEC,
      '--with',
      'kokoro-onnx==0.6.1',
      '--with',
      'soundfile==0.14.0',
      'python',
      DEFAULT_WORKER_SCRIPT,
      '--model',
      path.join(kokoroDir, 'kokoro-v1.0.onnx'),
      '--voices',
      path.join(kokoroDir, 'voices-v1.0.bin'),
      '--threads',
      '2',
    ]);
  });

  it('fails with voice.engine-unavailable when there is neither a venv nor uv', async () => {
    const dir = await makeTempDir('lx-kruntime-none-');
    const homeDir = path.join(dir, 'home');
    await makeFakeModels(homeDir);
    await assert.rejects(
      () => createKokoroEngine({ homeDir, uvPath: null, env: { PATH: '', HOME: dir } }),
      (err) => err.code === 'voice.engine-unavailable' && /setup-voice/.test(err.message)
    );
    // Missing models are reported the same way, and name the command that installs Kokoro (not the default voice)
    await assert.rejects(
      () => createKokoroEngine({ homeDir: path.join(dir, 'other-home') }),
      (err) => err.code === 'voice.engine-unavailable' && /setup-voice --voice kokoro --yes/.test(err.message)
    );
  });

  it('says how to install Kokoro, not Phonon, when it has no Python runtime', async () => {
    const dir = await makeTempDir('lx-kruntime-hint-');
    const homeDir = path.join(dir, 'home');
    await makeFakeModels(homeDir);
    await assert.rejects(
      () => createKokoroEngine({ homeDir, uvPath: null, env: { PATH: '', HOME: dir } }),
      (err) => /setup-voice --voice kokoro --yes/.test(err.message)
    );
  });
});

describe('kokoro: worker pool', () => {
  it('spreads concurrent beats over two workers, passes --threads, lists both pids, and close() kills all', async () => {
    const dir = await makeTempDir('lx-kpool-');
    const stub = await makeStub(dir, { delayMs: 300 });
    const resourceEvents = [];

    const voice = await createVoice({
      engine: 'kokoro',
      homeDir: path.join(dir, 'home'),
      cacheDir: path.join(dir, 'cache'),
      workerCommand: ['python3', stub.stubPath],
      skipModelCheck: true,
      workers: 2,
      threads: 3,
      concurrency: 1, // must be raised to the pool size
      onResourcesChange: ({ pids }) => resourceEvents.push(pids),
    });
    cleanups.push(() => voice.close());

    await voice.warmUp();
    const pids = voice.getChildPids();
    assert.equal(pids.length, 2);

    const beats = Array.from({ length: 8 }, (_, i) => `Pool beat number ${i + 1} narrates something useful.`);
    const t0 = Date.now();
    const results = await voice.synthBeats(beats);
    const elapsed = Date.now() - t0;
    assert.equal(results.length, 8);
    for (const r of results) assert.ok(r.durationMs > 1000);

    const serialMs = beats.length * 300;
    assert.ok(elapsed < serialMs * 0.8, `Expected parallel speed-up: ${elapsed} ms vs serial ${serialMs} ms`);

    const requests = await readJsonLines(stub.requestLog);
    assert.equal(requests.length, 8);
    const usedPids = new Set(requests.map((r) => r.pid));
    assert.equal(usedPids.size, 2, 'both workers should serve requests');
    assert.deepEqual([...usedPids].sort(), [...pids].sort());

    const procs = await readJsonLines(stub.argvLog);
    assert.equal(procs.length, 2);
    for (const p of procs) {
      const i = p.argv.indexOf('--threads');
      assert.ok(i >= 0, 'worker must receive --threads');
      assert.equal(p.argv[i + 1], '3');
    }

    assert.ok(resourceEvents.some((e) => e.length === 2));
    await voice.close();
    assert.deepEqual(voice.getChildPids(), []);
    assert.deepEqual(resourceEvents[resourceEvents.length - 1], []);
    for (const pid of pids) assert.equal(isAlive(pid), false, `worker ${pid} should be gone after close()`);
  });

  it('a crashed worker only fails its own in-flight request and the next request recovers', async () => {
    const dir = await makeTempDir('lx-kcrash-');
    const stub = await makeStub(dir, { delayMs: 300 });
    const engine = await createKokoroEngine({
      homeDir: path.join(dir, 'home'),
      workerCommand: ['python3', stub.stubPath],
      skipModelCheck: true,
      workers: 2,
    });
    cleanups.push(() => engine.close());

    const ok = engine.synthToRawWav('Healthy request on the first worker.', path.join(dir, 'ok.wav'));
    const crash = engine.synthToRawWav('CRASH this worker now.', path.join(dir, 'crash.wav'));
    const [okRes, crashRes] = await Promise.allSettled([ok, crash]);
    assert.equal(okRes.status, 'fulfilled');
    assert.equal(crashRes.status, 'rejected');
    assert.match(crashRes.reason.message, /exited unexpectedly/);

    const procsAfterCrash = await readJsonLines(stub.argvLog);
    assert.equal(procsAfterCrash.length, 2);
    const remaining = engine.getChildPids();
    assert.equal(remaining.length, 1, 'the healthy worker stays up');

    // Two concurrent requests: one reuses the healthy worker, the other restarts the crashed slot
    await Promise.all([
      engine.synthToRawWav('Recovery request one.', path.join(dir, 'r1.wav')),
      engine.synthToRawWav('Recovery request two.', path.join(dir, 'r2.wav')),
    ]);
    assert.equal(engine.getChildPids().length, 2);
    assert.ok(engine.getChildPids().includes(remaining[0]));
    assert.equal((await readJsonLines(stub.argvLog)).length, 3);

    const live = engine.getChildPids();
    await engine.close();
    for (const pid of live) assert.equal(isAlive(pid), false);
  });

  it('warmUp() starts every worker before synthesis, is idempotent, and is a no-op after close()', async () => {
    const dir = await makeTempDir('lx-kwarm-');
    const stub = await makeStub(dir);
    const voice = await createVoice({
      engine: 'kokoro',
      homeDir: path.join(dir, 'home'),
      cacheDir: path.join(dir, 'cache'),
      workerCommand: ['python3', stub.stubPath],
      skipModelCheck: true,
      workers: 2,
    });
    cleanups.push(() => voice.close());

    assert.deepEqual(voice.getChildPids(), []);
    const first = voice.warmUp();
    assert.ok(first instanceof Promise);
    await Promise.all([first, voice.warmUp()]);
    const pids = voice.getChildPids();
    assert.equal(pids.length, 2);
    assert.deepEqual(await readJsonLines(stub.requestLog), []);

    await voice.warmUp();
    assert.deepEqual(voice.getChildPids().sort(), [...pids].sort());
    assert.equal((await readJsonLines(stub.argvLog)).length, 2, 'repeat warmUp must not spawn more workers');

    await voice.close();
    await voice.warmUp();
    assert.deepEqual(voice.getChildPids(), []);
    assert.equal((await readJsonLines(stub.argvLog)).length, 2);
    for (const pid of pids) assert.equal(isAlive(pid), false);

    // Engines without workers resolve immediately
    const fake = await createVoice({ engine: 'fake', cacheDir: path.join(dir, 'fake-cache') });
    await fake.warmUp();
    await fake.close();
  });
});

describe('kokoro: setupKokoro', () => {
  const sizeOk = (name) => KOKORO_FILES.find((f) => f.name === name).sizeBytesApprox;

  it('dry run lists the plan without fetching or writing anything', async () => {
    const homeDir = await makeTempDir('lx-ksetup-dry-');
    const { fetchFn, calls } = makeFetch(sizeOk);
    const { runFn, calls: runCalls } = makeRunFn();
    const plan = await setupKokoro({ homeDir, yes: false, fetchFn, runFn, verifyFn: async () => assert.fail('no verify') });
    assert.equal(plan.ok, true);
    assert.equal(plan.installed, false);
    assert.equal(plan.verified, false);
    assert.equal(plan.downloaded, false);
    assert.equal(plan.files.length, 2);
    assert.deepEqual(plan.packages, KOKORO_PACKAGES);
    assert.equal(plan.pythonSpec, KOKORO_PYTHON_SPEC);
    assert.deepEqual(plan.environment, { path: path.join(homeDir, 'voices', 'kokoro', 'venv'), exists: false });
    assert.equal(typeof plan.uvAvailable, 'boolean');
    assert.deepEqual(calls, []);
    assert.deepEqual(runCalls, []);
    assert.deepEqual(await listDir(homeDir), []);
  });

  it('--yes streams missing files, creates the environment with exact uv commands, verifies, then writes runtime.json; re-run only re-verifies', async () => {
    const dir = await makeTempDir('lx-ksetup-yes-');
    const homeDir = path.join(dir, 'home');
    const kokoroDir = path.join(homeDir, 'voices', 'kokoro');
    const fakeUv = await writeExecutable(path.join(dir, 'bin', 'uv'));
    const env = { PATH: '', HOME: dir, LIVE_EXPLAINER_UV: fakeUv };
    // The big model is already present (any non-empty file counts); only voices-v1.0.bin downloads.
    await fs.mkdir(kokoroDir, { recursive: true });
    await fs.writeFile(path.join(kokoroDir, 'kokoro-v1.0.onnx'), 'existing-model');

    const { fetchFn, calls } = makeFetch(sizeOk);
    const { runFn, calls: runCalls } = makeRunFn();
    const venvDir = path.join(kokoroDir, 'venv');
    const venvPython = path.join(venvDir, 'bin', 'python');
    const verifyCalls = [];
    const verifyFn = async (args) => {
      verifyCalls.push(args);
      assert.equal(fsSync.existsSync(path.join(kokoroDir, 'runtime.json')), false, 'marker only after verification');
      return { audioMs: 3200, elapsedMs: 1400 };
    };
    const progress = [];

    const res = await setupKokoro({ homeDir, gpuSupported: false, yes: true, fetchFn, runFn, verifyFn, env, onProgress: (e) => progress.push(e) });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.installed, true);
    assert.equal(res.verified, true);
    assert.equal(res.downloaded, true);
    assert.equal(res.environmentCreated, true);
    assert.equal(res.runtime, 'venv');
    assert.equal(res.dir, kokoroDir);
    assert.deepEqual(res.packages, KOKORO_PACKAGES);
    assert.deepEqual(res.verify, { audioMs: 3200, elapsedMs: 1400 });
    assert.deepEqual(calls, [KOKORO_FILES[1].url]);
    assert.deepEqual(
      res.files.map((f) => [f.name, f.downloaded]),
      [
        ['kokoro-v1.0.onnx', false],
        ['voices-v1.0.bin', true],
      ]
    );

    const st = await fs.stat(path.join(kokoroDir, 'voices-v1.0.bin'));
    assert.equal(st.size, KOKORO_FILES[1].sizeBytesApprox);
    assert.deepEqual((await listDir(kokoroDir)).filter((n) => n.includes('.part')), []);

    assert.deepEqual(runCalls, [
      [fakeUv, 'venv', '--python', '>=3.10,<3.14', venvDir],
      [fakeUv, 'pip', 'install', '--python', venvPython, 'kokoro-onnx==0.6.1', 'soundfile==0.14.0'],
    ]);
    assert.equal(verifyCalls.length, 1);
    assert.equal(verifyCalls[0].python, venvPython);
    assert.ok(verifyCalls[0].threads >= 1);

    const marker = JSON.parse(await fs.readFile(path.join(kokoroDir, 'runtime.json'), 'utf8'));
    assert.equal(marker.python, venvPython);
    assert.deepEqual(marker.packages, KOKORO_PACKAGES);
    assert.equal(marker.audioMs, 3200);
    assert.equal(marker.elapsedMs, 1400);
    assert.ok(!Number.isNaN(Date.parse(marker.verifiedAt)));
    assert.ok(progress.some((e) => e.step === 'download'));
    assert.ok(progress.some((e) => e.step === 'environment'));
    assert.ok(progress.some((e) => e.step === 'verify'));

    // Idempotent re-run: no downloads, no environment work, one more verification
    const again = await setupKokoro({ homeDir, gpuSupported: false, yes: true, fetchFn, runFn, verifyFn, env });
    assert.equal(again.ok, true);
    assert.equal(again.downloaded, false);
    assert.equal(again.environmentCreated, false);
    assert.equal(again.verified, true);
    assert.equal(calls.length, 1);
    assert.equal(runCalls.length, 2);
    assert.equal(verifyCalls.length, 2);
  });

  it('rejects a failed or wrong-size download and leaves no partial file', async () => {
    const dir = await makeTempDir('lx-ksetup-dl-');
    const homeDir = path.join(dir, 'home');
    const kokoroDir = path.join(homeDir, 'voices', 'kokoro');
    const env = { PATH: '', HOME: dir };
    await fs.mkdir(kokoroDir, { recursive: true });
    await fs.writeFile(path.join(kokoroDir, 'kokoro-v1.0.onnx'), 'existing-model');
    const { runFn, calls: runCalls } = makeRunFn();

    const cases = [
      ['too small', makeFetch(() => 1000).fetchFn, /unexpected size/],
      ['too large', makeFetch((name) => Math.ceil(sizeOk(name) * 1.2)).fetchFn, /larger than expected/],
      ['http 404', makeFetch(sizeOk, { status: 404 }).fetchFn, /HTTP 404/],
      ['network', async () => { throw new Error('getaddrinfo ENOTFOUND'); }, /ENOTFOUND/],
    ];
    for (const [label, fetchFn, re] of cases) {
      const res = await setupKokoro({ homeDir, gpuSupported: false, yes: true, fetchFn, runFn, verifyFn: async () => assert.fail('no verify'), env });
      assert.equal(res.ok, false, label);
      assert.equal(res.error, 'voice.setup-failed', label);
      assert.equal(res.step, 'download', label);
      assert.match(res.message, re, label);
      assert.match(res.message, /voices-v1\.0\.bin/, label);
      assert.deepEqual((await listDir(kokoroDir)).sort(), ['kokoro-v1.0.onnx'], `${label}: no partial files`);
    }
    assert.deepEqual(runCalls, []);
  });

  it('reports a missing uv clearly at the environment step', async (t) => {
    if (['/opt/homebrew/bin/uv', '/usr/local/bin/uv'].some((p) => fsSync.existsSync(p))) {
      t.skip('a system-wide uv exists on this machine');
      return;
    }
    const dir = await makeTempDir('lx-ksetup-nouv-');
    const homeDir = path.join(dir, 'home');
    await makeFakeModels(homeDir);
    const { runFn, calls } = makeRunFn();
    const res = await setupKokoro({
      homeDir,
      gpuSupported: false,
      yes: true,
      fetchFn: async () => assert.fail('no fetch'),
      runFn,
      verifyFn: async () => assert.fail('no verify'),
      env: { PATH: path.join(dir, 'nothing'), HOME: dir },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'voice.setup-failed');
    assert.equal(res.step, 'environment');
    assert.equal(res.uvAvailable, false);
    assert.match(res.message, /\buv\b/);
    assert.match(res.message, /https:\/\/docs\.astral\.sh\/uv\//);
    assert.deepEqual(calls, []);
  });

  it('removes a half-made environment when uv venv or uv pip install fails', async () => {
    const dir = await makeTempDir('lx-ksetup-envfail-');
    const homeDir = path.join(dir, 'home');
    const kokoroDir = await makeFakeModels(homeDir);
    const fakeUv = await writeExecutable(path.join(dir, 'bin', 'uv'));
    const env = { PATH: '', HOME: dir, LIVE_EXPLAINER_UV: fakeUv };
    const verifyFn = async () => assert.fail('no verify');

    const venvFail = makeRunFn({ venvResult: { code: 2, stdout: '', stderr: 'error: No interpreter found for Python >=3.10,<3.14' } });
    const r1 = await setupKokoro({ homeDir, gpuSupported: false, yes: true, runFn: venvFail.runFn, verifyFn, env });
    assert.equal(r1.ok, false);
    assert.equal(r1.step, 'environment');
    assert.match(r1.message, /No interpreter found/);
    assert.equal(fsSync.existsSync(path.join(kokoroDir, 'venv')), false);
    assert.equal(venvFail.calls.length, 1);

    const pipFail = makeRunFn({ pipResult: { code: 1, stdout: '', stderr: 'error: Failed to download soundfile' } });
    const r2 = await setupKokoro({ homeDir, gpuSupported: false, yes: true, runFn: pipFail.runFn, verifyFn, env });
    assert.equal(r2.ok, false);
    assert.equal(r2.step, 'environment');
    assert.match(r2.message, /Failed to download soundfile/);
    assert.equal(fsSync.existsSync(path.join(kokoroDir, 'venv')), false);
    assert.equal(pipFail.calls.length, 2);
    assert.equal(fsSync.existsSync(path.join(kokoroDir, 'runtime.json')), false);
  });

  it('fails at the verify step without writing runtime.json (and drops a stale marker)', async () => {
    const dir = await makeTempDir('lx-ksetup-verifyfail-');
    const homeDir = path.join(dir, 'home');
    const kokoroDir = await makeFakeModels(homeDir);
    const venvPython = await writeExecutable(path.join(kokoroDir, 'venv', 'bin', 'python'));
    await fs.writeFile(path.join(kokoroDir, 'runtime.json'), JSON.stringify({ python: venvPython }));
    const { runFn, calls } = makeRunFn();
    const env = { PATH: '', HOME: dir };

    const thrown = await setupKokoro({
      homeDir,
      gpuSupported: false,
      yes: true,
      runFn,
      env,
      verifyFn: async () => {
        throw new Error('Kokoro worker exited unexpectedly (code=1)');
      },
    });
    assert.equal(thrown.ok, false);
    assert.equal(thrown.step, 'verify');
    assert.match(thrown.message, /exited unexpectedly/);
    assert.equal(fsSync.existsSync(path.join(kokoroDir, 'runtime.json')), false);
    assert.deepEqual(calls, [], 'an existing environment is reused');

    const tooShort = await setupKokoro({ homeDir, gpuSupported: false, yes: true, runFn, env, verifyFn: async () => ({ audioMs: 120, elapsedMs: 50 }) });
    assert.equal(tooShort.ok, false);
    assert.equal(tooShort.step, 'verify');
    assert.equal(fsSync.existsSync(path.join(kokoroDir, 'runtime.json')), false);
  });
});

describe('kokoro: capabilities, advice and doctor', () => {
  it('detectVoiceCapabilities names Kokoro as the default engine and reports the runtime details', async () => {
    const homeDir = await makeTempDir('lx-kcaps-');
    const caps = await detectVoiceCapabilities({ homeDir, cmdEnv: '' });
    assert.equal(caps.defaultEngine, 'phonon');
    assert.equal(caps.phonon.installed, false);
    assert.equal(caps.phonon.setupCommand, 'live-explainer setup-voice --yes');
    assert.equal(caps.kokoro.installed, false);
    assert.equal(caps.kokoro.verified, false);
    assert.ok(['venv', 'uv', null].includes(caps.kokoro.runtime));
    assert.deepEqual(caps.kokoro.packages, KOKORO_PACKAGES);
    assert.equal(caps.kokoro.setupCommand, 'live-explainer setup-voice --voice kokoro --yes');
    assert.ok(Number.isInteger(caps.kokoro.workers) && caps.kokoro.workers >= 1);
    assert.ok(Number.isInteger(caps.kokoro.threadsPerWorker) && caps.kokoro.threadsPerWorker >= 1);
    assert.notEqual(caps.autoEngine, 'kokoro');
  });

  it('buildVoiceAdvice leads with the default voice setup when a fallback is used because it is missing', () => {
    const phononMac = { platform: 'darwin', arch: 'arm64', release: '25.0.0' };
    const noPhonon = { platform: 'linux', arch: 'ia32', release: '6.1.0' };
    const leadPhonon = /^Phonon, the natural-sounding voice for this machine, is not set up yet; "live-explainer setup-voice --yes" installs it once \(about 80 MB\)\./;
    const leadKokoro = /^Kokoro, the natural-sounding voice for this machine, is not set up yet; "live-explainer setup-voice --voice kokoro --yes" installs it once \(about 340 MB\)\./;

    const say = buildVoiceAdvice({ engine: 'say', voiceName: 'Samantha', machine: phononMac });
    assert.match(say, leadPhonon);
    assert.match(say, /macOS voice "Samantha" \(standard quality\)/);
    assert.match(say, /Enhanced or Premium/);
    assert.match(buildVoiceAdvice({ engine: 'say', voiceName: 'Samantha', machine: noPhonon }), leadKokoro);

    const sayCaps = buildVoiceAdvice({
      engine: 'say',
      voiceName: 'Ava (Premium)',
      machine: phononMac,
      capabilities: { phonon: { installed: false }, kokoro: { installed: false } },
    });
    assert.match(sayCaps, leadPhonon);
    assert.match(sayCaps, /Ava \(Premium\)/);

    const none = buildVoiceAdvice({ engine: 'none', machine: phononMac });
    assert.match(none, leadPhonon);
    assert.match(none, /"none" silent voice/);

    // Once either neural voice is set up there is nothing to install, only a switch to suggest
    const sayWithKokoro = buildVoiceAdvice({ engine: 'say', voiceName: 'Samantha', kokoroInstalled: true, machine: phononMac });
    assert.doesNotMatch(sayWithKokoro, /not set up/);
    assert.match(sayWithKokoro, /Kokoro is set up/);
    assert.match(sayWithKokoro, /--voice auto/);
    const sayWithPhonon = buildVoiceAdvice({ engine: 'say', voiceName: 'Samantha', phononInstalled: true, machine: phononMac });
    assert.doesNotMatch(sayWithPhonon, /not set up/);
    assert.match(sayWithPhonon, /Phonon is set up/);

    // Kokoro in use: suggest Phonon where it can run, and say nothing where it cannot
    const kokoroUsing = 'Using the local Kokoro neural voice "af_heart".';
    const kokoro = buildVoiceAdvice({ engine: 'kokoro', voiceName: 'af_heart', machine: phononMac });
    assert.ok(kokoro.startsWith(kokoroUsing), kokoro);
    assert.match(kokoro, /Phonon, the new default narrator, sounds more natural: "live-explainer setup-voice --yes" installs it once \(about 80 MB\)\./);
    const kokoroWithPhonon = buildVoiceAdvice({ engine: 'kokoro', voiceName: 'af_heart', phononInstalled: true, machine: phononMac });
    assert.match(kokoroWithPhonon, /--voice auto/);
    assert.doesNotMatch(kokoroWithPhonon, /installs it once/);
    assert.equal(buildVoiceAdvice({ engine: 'kokoro', voiceName: 'af_heart', machine: noPhonon }), kokoroUsing);

    assert.match(buildVoiceAdvice({ engine: 'phonon', voiceName: 'trevor' }), /Phonon neural voice "trevor"/);
  });

  it('doctor reports tts.defaultEngine, the Kokoro block and the fallback advice', async () => {
    const homeDir = await makeTempDir('lx-kdoctor-');
    const fakeDetect = async () => ({
      defaultEngine: 'phonon',
      engines: { command: false, phonon: false, kokoro: false, say: true, none: true, fake: true },
      autoEngine: 'say',
      command: { configured: false, valid: false },
      phonon: {
        supported: true,
        installed: false,
        setupCommand: 'live-explainer setup-voice --yes',
        dir: '',
        defaultVoice: 'trevor',
        voices: [{ name: 'trevor', accent: 'American', gender: 'man' }],
      },
      kokoro: {
        installed: false,
        modelsPresent: false,
        uvAvailable: true,
        runtime: 'uv',
        verified: false,
        workers: 2,
        threadsPerWorker: 3,
        packages: KOKORO_PACKAGES,
        setupCommand: 'live-explainer setup-voice --voice kokoro --yes',
        dir: '',
        files: [],
      },
      say: { available: true, defaultVoice: 'Samantha', voiceCount: 0, voices: [] },
    });
    const report = await collectDoctorReport({ homeDir, detectVoiceCapabilitiesFn: fakeDetect });
    assert.equal(report.tts.defaultEngine, 'phonon');
    assert.deepEqual(report.tts.phonon.voices, ['trevor']);
    assert.equal(report.tts.kokoro.setupCommand, 'live-explainer setup-voice --voice kokoro --yes');
    assert.equal(report.tts.kokoro.workers, 2);
    assert.equal(report.tts.kokoro.threadsPerWorker, 3);
    assert.equal(report.capabilities.tts, 'say');
    // The doctor does not pass a machine, so this is Phonon here or Kokoro on a machine without a Phonon build
    assert.match(report.advice, /^(?:Phonon|Kokoro), the natural-sounding voice for this machine, is not set up yet; "live-explainer setup-voice /);
    assert.match(report.advice, /Samantha/);
  });

  it('doctor names the Kokoro voice, not the macOS fallback voice, when Kokoro is the engine in use', async () => {
    const homeDir = await makeTempDir('lx-kdoctor2-');
    const fakeDetect = async () => ({
      defaultEngine: 'phonon',
      engines: { command: false, phonon: false, kokoro: true, say: true, none: true, fake: true },
      autoEngine: 'kokoro',
      command: { configured: false, valid: false },
      kokoro: { installed: true, modelsPresent: true, runtime: 'venv', verified: true, dir: '', files: [] },
      say: { available: true, defaultVoice: 'Samantha', voiceCount: 0, voices: [] },
    });
    const report = await collectDoctorReport({ homeDir, detectVoiceCapabilitiesFn: fakeDetect });
    assert.equal(report.capabilities.tts, 'kokoro');
    assert.match(report.advice, /Kokoro/);
    assert.match(report.advice, /af_heart/);
    assert.doesNotMatch(report.advice, /Samantha/);
  });
});

const CLI_PATH = path.resolve('plugin/scripts/live-explainer');

function runCli(args, { env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLI_PATH, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        // not JSON
      }
      resolve({ code, json, stdout, stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

describe('kokoro: daemon warm-up', () => {
  it('start --voice kokoro warms the worker pool in the background, records the pids, and stop leaves nothing running', async () => {
    const home = createTempHome('lx-kdaemon-home-');
    const work = createTempDir('lx-kdaemon-work-');
    const logs = createTempDir('lx-kdaemon-logs-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup(),
      async () => logs.cleanup(),
      async () => assertNoLeakedProcessesAndDirs({ patterns: [home.dir] })
    );

    const kokoroDir = await makeFakeModels(home.dir);
    const stub = await makeStub(logs.dir, { executablePath: path.join(kokoroDir, 'venv', 'bin', 'python') });
    const env = { ...home.env, LIVE_EXPLAINER_KOKORO_WORKERS: '2' };

    const started = await runCli(['start', '--title', 'Kokoro Warm Up', '--voice', 'kokoro', '--no-open'], {
      env,
      cwd: work.dir,
    });
    let filmId = started.json?.film;
    try {
      assert.equal(started.code, 0, started.stdout + started.stderr);
      assert.equal(started.json.ok, true);
      assert.equal(started.json.capabilities.tts, 'kokoro');
      // Kokoro is in use; whether it also suggests Phonon depends on the machine running this test
      assert.ok(started.json.advice.startsWith('Using the local Kokoro neural voice "af_heart".'), started.json.advice);

      // Both workers start without any scene being synthesized, and the daemon records them.
      const daemonJson = getFilmPaths(home.dir, filmId).daemonJson;
      const deadline = Date.now() + 20_000;
      let voicePids = [];
      while (Date.now() < deadline) {
        const info = readDaemonInfo(daemonJson);
        voicePids = (info?.children || []).filter((c) => c.kind === 'voice').map((c) => c.pid);
        if (voicePids.length === 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(voicePids.length, 2, 'daemon.json should list both warmed-up voice workers');

      // Narration temp files live in one folder the daemon records, so stop (or a crash sweep) removes it.
      const workDirs = (readDaemonInfo(daemonJson)?.tempDirs || []).filter((d) =>
        path.basename(d).startsWith('lx-work-')
      );
      assert.equal(workDirs.length, 1, 'daemon.json should list the narration work folder');
      assert.equal(fsSync.existsSync(workDirs[0]), true);
      let procs = [];
      while (Date.now() < deadline) {
        procs = await readJsonLines(stub.argvLog);
        if (procs.length >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.deepEqual(procs.map((p) => p.pid).sort(), [...voicePids].sort());
      assert.deepEqual(await readJsonLines(stub.requestLog), []);

      const stopped = await runCli(['stop', '--film', filmId], { env, cwd: work.dir });
      filmId = null;
      assert.equal(stopped.json?.ok, true, stopped.stdout + stopped.stderr);
      for (const pid of voicePids) assert.equal(isAlive(pid), false, `voice worker ${pid} must exit on stop`);
      assert.equal(fsSync.existsSync(workDirs[0]), false, 'the narration work folder must be removed on stop');
    } finally {
      if (filmId) await runCli(['stop', '--film', filmId], { env, cwd: work.dir });
    }
  });

  it('start falls back to say/none when the default voice is missing and the advice says how to install it', async () => {
    const home = createTempHome('lx-kfallback-home-');
    const work = createTempDir('lx-kfallback-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup(),
      async () => assertNoLeakedProcessesAndDirs({ patterns: [home.dir] })
    );
    const started = await runCli(['start', '--title', 'Kokoro Fallback', '--voice', 'auto', '--no-open'], {
      env: home.env,
      cwd: work.dir,
    });
    assert.equal(started.code, 0, started.stdout + started.stderr);
    try {
      assert.ok(['say', 'none'].includes(started.json.capabilities.tts));
      assert.match(
        started.json.advice,
        /^(?:Phonon|Kokoro), the natural-sounding voice for this machine, is not set up yet; "live-explainer setup-voice [^"]*--yes" installs it once/
      );
    } finally {
      await runCli(['stop', '--film', started.json.film], { env: home.env, cwd: work.dir });
    }
  });
});

describe('kokoro: Apple GPU narration', () => {
  const GPU_FILES = ['front.onnx', 'tail.onnx', 'decoder.json', 'decoder.safetensors'];
  const GOOD_CHECK = { ok: true, snrDb: 43, audioMs: 10275, cpuMs: 3900, gpuMs: 800 };

  /** Home with models, a private environment and (unless `marker` says otherwise) a verified GPU bundle. */
  async function makeGpuHome(dir, { gpu = { version: KOKORO_GPU_VERSION, ok: true }, stub } = {}) {
    const homeDir = path.join(dir, 'home');
    const kokoroDir = await makeFakeModels(homeDir);
    const python = path.join(kokoroDir, 'venv', 'bin', 'python');
    const worker = await makeStub(dir, { executablePath: python, ...stub });
    await fs.mkdir(path.join(kokoroDir, 'gpu'), { recursive: true });
    for (const name of GPU_FILES) await fs.writeFile(path.join(kokoroDir, 'gpu', name), 'x');
    await fs.writeFile(path.join(kokoroDir, 'runtime.json'), JSON.stringify({ python, gpu }));
    return { homeDir, kokoroDir, python, gpuDir: path.join(kokoroDir, 'gpu'), ...worker };
  }

  it('needs Apple Silicon and macOS 14, and its version matches the Python side', async () => {
    assert.equal(isGpuSupported({ platform: 'darwin', arch: 'arm64', release: '23.0.0' }), true);
    assert.equal(isGpuSupported({ platform: 'darwin', arch: 'arm64', release: '22.6.0' }), false);
    assert.equal(isGpuSupported({ platform: 'darwin', arch: 'x64', release: '25.0.0' }), false);
    assert.equal(isGpuSupported({ platform: 'linux', arch: 'arm64', release: '25.0.0' }), false);
    const script = await fs.readFile(GPU_SCRIPT, 'utf8');
    assert.equal(Number(/^BUNDLE_VERSION = (\d+)$/m.exec(script)[1]), KOKORO_GPU_VERSION);
  });

  it('status picks the GPU only for a verified, complete, current bundle, and honours the CPU override', async () => {
    const dir = await makeTempDir('lx-kgpu-status-');
    const { homeDir, gpuDir, python, kokoroDir } = await makeGpuHome(dir);
    const read = (env = {}, gpuSupported = true) => getKokoroStatus({ homeDir, env: { PATH: '', HOME: dir, ...env }, gpuSupported });

    const ready = await read();
    assert.equal(ready.device, 'gpu');
    assert.equal(ready.workers, 1);
    assert.deepEqual(ready.gpu, { supported: true, ready: true, reason: null });

    const forced = await read({ LIVE_EXPLAINER_KOKORO_DEVICE: 'cpu' });
    assert.equal(forced.device, 'cpu');
    assert.equal(forced.gpu.ready, true);
    assert.match(forced.gpu.reason, /LIVE_EXPLAINER_KOKORO_DEVICE/);

    const unsupported = await read({}, false);
    assert.equal(unsupported.device, 'cpu');
    assert.equal(unsupported.gpu.supported, false);

    await fs.rm(path.join(gpuDir, 'tail.onnx'));
    assert.equal((await read()).device, 'cpu');
    await fs.writeFile(path.join(gpuDir, 'tail.onnx'), 'x');

    const writeMarker = (gpu) => fs.writeFile(path.join(kokoroDir, 'runtime.json'), JSON.stringify({ python, gpu }));
    await writeMarker({ version: KOKORO_GPU_VERSION - 1, ok: true });
    assert.equal((await read()).device, 'cpu');
    await writeMarker({ version: KOKORO_GPU_VERSION, ok: false, reason: 'the GPU was not faster' });
    assert.equal((await read()).gpu.reason, 'the GPU was not faster');
    await writeMarker(undefined);
    const upgradable = await read();
    assert.equal(upgradable.gpu.reason, 'not set up');
    // Where Phonon cannot run the only setup worth suggesting is the GPU step, so the machine is pinned here
    const noPhonon = { platform: 'linux', arch: 'ia32', release: '6.1.0' };
    assert.match(
      buildVoiceAdvice({ engine: 'kokoro', capabilities: { kokoro: upgradable }, machine: noPhonon }),
      /setup-voice --voice kokoro --yes/
    );
    assert.doesNotMatch(buildVoiceAdvice({ engine: 'kokoro', capabilities: { kokoro: ready }, machine: noPhonon }), /setup-voice/);
  });

  it('uses one GPU worker and sends it two requests at a time', async () => {
    const dir = await makeTempDir('lx-kgpu-ok-');
    const { homeDir, gpuDir, argvLog } = await makeGpuHome(dir, { stub: { gpu: 'pair' } });
    const engine = await createKokoroEngine({ homeDir, workers: 2, threads: 3, gpuSupported: true, requestTimeoutMs: 5000 });
    cleanups.push(() => engine.close());
    assert.equal(engine.device, 'gpu');
    assert.deepEqual(await engine.warmUp(), { workers: 1, threadsPerWorker: 3, device: 'gpu' });

    const out = (i) => path.join(dir, `pair-${i}.wav`);
    await Promise.all([0, 1].map((i) => engine.synthToRawWav(`Overlapped sentence ${i}.`, out(i))));
    assert.ok(fsSync.existsSync(out(0)) && fsSync.existsSync(out(1)));
    const procs = await readJsonLines(argvLog);
    assert.equal(procs.length, 1);
    assert.deepEqual(procs[0].argv.slice(-4), ['--threads', '3', '--gpu', gpuDir]);
    assert.equal(engine.device, 'gpu');
    assert.equal(engine.gpuError, null);
  });

  for (const [mode, reason, cpuWorkers] of [
    ['unavailable', /no Metal device/, 2],
    ['fail', /out of memory/, 2],
    ['crash', /exited unexpectedly/, 2],
  ]) {
    it(`falls back to the CPU pool and loses no sentence when the GPU is "${mode}"`, async () => {
      const dir = await makeTempDir(`lx-kgpu-${mode}-`);
      const { homeDir, argvLog } = await makeGpuHome(dir, { stub: { gpu: mode, delayMs: 100 } });
      const engine = await createKokoroEngine({ homeDir, workers: cpuWorkers, gpuSupported: true });
      cleanups.push(() => engine.close());

      const out = (i) => path.join(dir, `out-${i}.wav`);
      await Promise.all([0, 1, 2, 3].map((i) => engine.synthToRawWav(`Sentence number ${i}.`, out(i))));
      for (const i of [0, 1, 2, 3]) assert.ok(fsSync.existsSync(out(i)), `sentence ${i} was narrated`);
      assert.equal(engine.device, 'cpu');
      assert.match(engine.gpuError, reason);

      await engine.warmUp();
      assert.equal(engine.getChildPids().length, cpuWorkers);
      const gpuStarts = (await readJsonLines(argvLog)).filter((p) => p.argv.includes('--gpu'));
      assert.equal(gpuStarts.length, 1, 'the GPU is not tried again');
    });
  }

  it('does not blame the GPU for a request that fails on its own', async () => {
    const dir = await makeTempDir('lx-kgpu-text-');
    const { homeDir, argvLog } = await makeGpuHome(dir);
    const engine = await createKokoroEngine({ homeDir, gpuSupported: true });
    cleanups.push(() => engine.close());
    await assert.rejects(() => engine.synthToRawWav('BADTEXT', path.join(dir, 'x.wav')), /no phonemes/);
    await engine.synthToRawWav('The next sentence is fine.', path.join(dir, 'y.wav'));
    assert.equal(engine.device, 'gpu');
    assert.equal((await readJsonLines(argvLog)).length, 1);
  });

  /** runFn stand-in for the GPU steps; `check` is what the comparison prints. */
  function makeGpuRunFn({ pip = 0, build = 0, check = GOOD_CHECK } = {}) {
    const calls = [];
    const runFn = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === 'pip') return { code: pip, stdout: '', stderr: pip ? 'no matching wheel' : '' };
      if (args[1] === 'build') {
        const out = args[args.indexOf('--out') + 1];
        await fs.mkdir(out, { recursive: true });
        for (const name of GPU_FILES) await fs.writeFile(path.join(out, name), 'built');
        return { code: build, stdout: JSON.stringify(build ? { ok: false, error: 'unsupported operations' } : { ok: true }), stderr: '' };
      }
      return { code: 0, stdout: `${JSON.stringify(check)}\n`, stderr: '' };
    };
    return { runFn, calls };
  }

  async function makeUpgradeHome(dir) {
    const homeDir = path.join(dir, 'home');
    const kokoroDir = await makeFakeModels(homeDir);
    const python = await writeExecutable(path.join(kokoroDir, 'venv', 'bin', 'python'));
    const uv = await writeExecutable(path.join(dir, 'bin', 'uv'));
    return { homeDir, kokoroDir, python, uv, env: { PATH: '', HOME: dir, LIVE_EXPLAINER_UV: uv } };
  }
  const verifyFn = async () => ({ audioMs: 4000, elapsedMs: 2000 });
  const fetchFn = async () => assert.fail('the GPU step downloads no model files');

  it('setup upgrades an existing install, and a re-run only checks it again', async () => {
    const dir = await makeTempDir('lx-kgpu-setup-');
    const { homeDir, kokoroDir, python, uv, env } = await makeUpgradeHome(dir);
    const { runFn, calls } = makeGpuRunFn();
    const opts = { homeDir, yes: true, gpuSupported: true, fetchFn, runFn, verifyFn, env };

    const plan = await setupKokoro({ ...opts, yes: false });
    assert.deepEqual(plan.gpu, { supported: true, ready: false, reason: 'not set up', packages: KOKORO_GPU_PACKAGES });
    assert.deepEqual(calls, []);

    const res = await setupKokoro(opts);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.device, 'gpu');
    assert.equal(res.gpu.snrDb, 43);
    assert.equal(res.environmentCreated, false);
    assert.deepEqual(calls[0], [uv, 'pip', 'install', '--python', python, ...KOKORO_GPU_PACKAGES]);
    assert.deepEqual(calls.map((c) => c[2]), ['install', 'build', 'check']);
    assert.deepEqual((await listDir(kokoroDir)).filter((n) => n.startsWith('gpu')), ['gpu']);
    assert.equal(await fs.readFile(path.join(kokoroDir, 'gpu', 'decoder.json'), 'utf8'), 'built');
    const marker = JSON.parse(await fs.readFile(path.join(kokoroDir, 'runtime.json'), 'utf8'));
    assert.deepEqual(marker.gpu, { version: KOKORO_GPU_VERSION, ok: true, snrDb: 43, audioMs: 10275, cpuMs: 3900, gpuMs: 800 });

    calls.length = 0;
    const again = await setupKokoro(opts);
    assert.equal(again.device, 'gpu');
    assert.deepEqual(calls.map((c) => c[2]), ['check']);
    assert.equal(calls[0][calls[0].indexOf('--bundle') + 1], path.join(kokoroDir, 'gpu'));
  });

  it('setup still succeeds on the CPU when the GPU step fails, sounds different or is slower', async () => {
    for (const [label, run, reason] of [
      ['install', { pip: 1 }, /no matching wheel/],
      ['build', { build: 1 }, /unsupported operations/],
      ['different', { check: { ...GOOD_CHECK, snrDb: 3.2 } }, /did not match/],
      ['garbled output', { check: null }, /did not match/],
      ['slower', { check: { ...GOOD_CHECK, gpuMs: 5000 } }, /not faster/],
    ]) {
      const dir = await makeTempDir('lx-kgpu-nofit-');
      const { homeDir, kokoroDir, env } = await makeUpgradeHome(dir);
      const progress = [];
      const res = await setupKokoro({
        homeDir, yes: true, gpuSupported: true, fetchFn, verifyFn, env,
        runFn: makeGpuRunFn(run).runFn,
        onProgress: (e) => progress.push(e),
      });
      assert.equal(res.ok, true, label);
      assert.equal(res.verified, true, label);
      assert.equal(res.device, 'cpu', label);
      assert.match(res.gpu.reason, reason, label);
      assert.ok(progress.some((e) => e.step === 'gpu' && e.phase === 'skipped'), label);
      assert.deepEqual((await listDir(kokoroDir)).filter((n) => n.startsWith('gpu')), [], `${label}: nothing left behind`);
    }
  });
});
