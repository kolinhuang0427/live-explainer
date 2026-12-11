import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { DEFAULT_ENGINE, createVoice, detectVoiceCapabilities, getVoiceSetupPlan, setupVoice } from '../plugin/lib/voice/index.mjs';
import { KOKORO_FILES } from '../plugin/lib/voice/kokoro.mjs';
import { PHONON_MODEL_FILES, PHONON_PROGRAMS, PHONON_VOICE_FILES } from '../plugin/lib/voice/phonon-assets.mjs';
import {
  DEFAULT_PHONON_VOICE,
  PHONON_VERSION,
  PHONON_VOICES,
  createPhononEngine,
  findPhononProgram,
  getPhononStatus,
  setupPhonon,
  toDurationDelta,
} from '../plugin/lib/voice/phonon.mjs';
import { pronounce } from '../plugin/lib/voice/pronounce.mjs';
import { speakable } from '../plugin/lib/voice/speakable.mjs';

const POSIX = process.platform !== 'win32'; // the fake program is a script with a shebang
const THIS_MACHINE_HAS_A_BUILD = POSIX && findPhononProgram().program !== null;
const MAC = { platform: 'darwin', arch: 'arm64', release: '25.0.0' };
const NO_BUILD = { platform: 'linux', arch: 'ia32', release: '6.1.0' };
const LINE = 'The router reads each request and hands it to the right handler.'; // 64 chars, plain words

const tempDirs = [];
const restores = [];

async function makeTempDir(prefix = 'lx-phonon-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (restores.length > 0) await restores.pop()();
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop(), { recursive: true, force: true });
});

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * A stand-in for `ptts`. It records every call in `log`, then does what `control` says: exit with an
 * error, hang until killed, or write a 24 kHz mono WAV (a tone, optionally with a stretch of silence).
 * `takes[n]` describes the n-th call, `take` every call; the default length is 60 ms per character.
 */
function fakePttsSource() {
  return `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
// Installed as <root>/home/voices/phonon/bin/ptts, it keeps its log and instructions in <root>/ctl
const CTL = path.resolve(path.dirname(process.argv[1]), '../../../../ctl');
const LOG = path.join(CTL, 'calls.jsonl');
const CONTROL = path.join(CTL, 'control.json');
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
const dashes = argv.indexOf('--');
const text = dashes < 0 ? null : argv[dashes + 1];
let calls = 0;
try { calls = fs.readFileSync(LOG, 'utf8').split('\\n').filter(Boolean).length; } catch {}
fs.appendFileSync(LOG, JSON.stringify({ argv, env: process.env, text }) + '\\n');
let ctl = {};
try { ctl = JSON.parse(fs.readFileSync(CONTROL, 'utf8')); } catch {}
if (ctl.hang) {
  const marker = path.join(path.dirname(LOG), 'hung');
  fs.writeFileSync(marker + '.tmp', String(process.pid));
  fs.renameSync(marker + '.tmp', marker);
  setInterval(() => {}, 1000);
} else if (ctl.exit) {
  process.stderr.write(ctl.stderr || 'failed');
  process.exit(ctl.exit);
} else {
  const take = (ctl.takes || [])[calls] || ctl.take || {};
  const rate = 24000;
  const ms = take.ms ?? Math.max(600, [...(text || '')].length * 60);
  const count = Math.round((ms * rate) / 1000);
  const from = take.pause ? Math.round((take.pause.atMs * rate) / 1000) : -1;
  const to = take.pause ? from + Math.round((take.pause.forMs * rate) / 1000) : -1;
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) pcm.writeInt16LE(i >= from && i < to ? 0 : Math.round(8000 * Math.sin(i / 10)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(flag('--output'), Buffer.concat([head, pcm]));
}
`;
}

let sharedDir = null;
after(() => sharedDir && fsSync.rmSync(sharedDir, { recursive: true, force: true }));

/**
 * One copy of the fake program for the whole file; installs link to it. Linking instead of copying
 * matters on macOS, where the first run of every new executable file costs a few hundred milliseconds.
 */
function sharedProgram() {
  if (!sharedDir) {
    sharedDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'lx-phonon-shared-'));
    fsSync.writeFileSync(path.join(sharedDir, 'ptts'), fakePttsSource(), { mode: 0o755 });
  }
  return path.join(sharedDir, 'ptts');
}

/** A home with the fake program plus the real pinned file sizes (sparse) and a current marker. */
async function makeInstalledHome({ marker = { version: PHONON_VERSION } } = {}) {
  const root = await makeTempDir();
  const home = path.join(root, 'home');
  const ctlDir = path.join(root, 'ctl');
  await fs.mkdir(ctlDir, { recursive: true });
  const dir = path.join(home, 'voices', 'phonon');
  await fs.mkdir(path.join(dir, 'bin'), { recursive: true });
  const program = path.join(dir, 'bin', 'ptts');
  const control = path.join(ctlDir, 'control.json');
  const log = path.join(ctlDir, 'calls.jsonl');
  await fs.symlink(sharedProgram(), program);
  for (const file of [...PHONON_MODEL_FILES, ...PHONON_VOICE_FILES]) {
    const target = path.join(dir, 'model', file.name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, '');
    await fs.truncate(target, file.sizeBytes);
  }
  if (marker) await fs.writeFile(path.join(dir, 'runtime.json'), JSON.stringify(marker));
  return {
    root,
    home,
    dir,
    program,
    ctlDir,
    hung: path.join(ctlDir, 'hung'),
    control: (value) => fs.writeFile(control, JSON.stringify(value)),
    calls: () =>
      fsSync.existsSync(log)
        ? fsSync.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
        : [],
  };
}

const valueAfter = (argv, name) => argv[argv.indexOf(name) + 1];

/** Resolve once `file` exists, without polling. */
function waitForFile(file, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const dir = path.dirname(file);
    const done = (fn, arg) => {
      clearTimeout(timer);
      watcher.close();
      fn(arg);
    };
    const timer = setTimeout(() => done(reject, new Error(`${file} never appeared`)), timeoutMs);
    const watcher = fsSync.watch(dir, () => fsSync.existsSync(file) && done(resolve));
    if (fsSync.existsSync(file)) done(resolve);
  });
}

function stubEnv(values) {
  const before = {};
  for (const [key, value] of Object.entries(values)) {
    before[key] = process.env[key];
    process.env[key] = value;
  }
  restores.push(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** Small fake downloads (real sha256 values of their bytes), a tar.gz holding the fake program, and a fake fetch. */
async function makeSetupKit() {
  const root = await makeTempDir('lx-phonon-kit-');
  const home = path.join(root, 'home');
  const control = path.join(root, 'ctl', 'control.json');
  const log = path.join(root, 'ctl', 'calls.jsonl');
  const stage = path.join(root, 'stage');
  await fs.mkdir(path.join(stage, 'ptts-fake'), { recursive: true });
  await fs.mkdir(path.dirname(control), { recursive: true });
  await fs.symlink(sharedProgram(), path.join(stage, 'ptts-fake', 'ptts'));
  const archivePath = path.join(root, 'ptts-fake.tar.gz');
  execFileSync('tar', ['-czf', archivePath, '-C', stage, 'ptts-fake'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });

  const blobs = new Map();
  const entry = (name, bytes) => {
    const url = `https://fake.invalid/${name}`;
    blobs.set(url, bytes);
    return { name, url, sizeBytes: bytes.length, sha256: sha256(bytes) };
  };
  const text = (name) => entry(name, Buffer.from(`pretend contents of ${name}`));
  const assets = {
    programs: { 'darwin-arm64': entry('ptts-fake.tar.gz', fsSync.readFileSync(archivePath)) },
    model: ['model.q8.gguf', 'tokenizer.json', 'config.json'].map(text),
    voices: ['voices/trevor.safetensors', 'voices/zoey.safetensors'].map(text),
  };
  const everything = [assets.programs['darwin-arm64'], ...assets.model, ...assets.voices];

  const fetched = [];
  const overrides = new Map();
  const fetchFn = async (url) => {
    fetched.push(url);
    const body = overrides.get(url) ?? blobs.get(url);
    return body ? new Response(body) : new Response('not found', { status: 404 });
  };
  const forbiddenFetch = async (url) => assert.fail(`unexpected download of ${url}`);
  return {
    root,
    home,
    assets,
    everything,
    fetched,
    fetchFn,
    forbiddenFetch,
    /** Serve the right size but the wrong bytes for one file (or the right bytes again with `null`). */
    corrupt: (file, on = true) => {
      if (on) overrides.set(file.url, Buffer.alloc(file.sizeBytes, 'x'));
      else overrides.delete(file.url);
    },
    control: (value) => fs.writeFile(control, JSON.stringify(value)),
    calls: () =>
      fsSync.existsSync(log) ? fsSync.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0,
    run: (opts = {}) =>
      setupPhonon({ homeDir: home, machine: MAC, assets, fetchFn, yes: true, ...opts }),
    marker: path.join(home, 'voices', 'phonon', 'runtime.json'),
    modelPath: (name) => path.join(home, 'voices', 'phonon', 'model', name),
  };
}

describe('phonon: pinned downloads and machine support', { skip: !POSIX && 'POSIX only' }, () => {
  it('pins every voice in the catalog, with sizes, https URLs and SHA-256 values', () => {
    assert.equal(PHONON_VOICES.length, PHONON_VOICE_FILES.length);
    assert.deepEqual(
      PHONON_VOICE_FILES.map((f) => f.name),
      PHONON_VOICES.map((v) => `voices/${v.name}.safetensors`)
    );
    assert.ok(PHONON_VOICES.some((v) => v.name === DEFAULT_PHONON_VOICE));
    const all = [...Object.values(PHONON_PROGRAMS), ...PHONON_MODEL_FILES, ...PHONON_VOICE_FILES];
    for (const f of all) {
      assert.match(f.url, /^https:\/\//, f.name);
      assert.match(f.sha256, /^[0-9a-f]{64}$/, f.name);
      assert.ok(Number.isInteger(f.sizeBytes) && f.sizeBytes > 0, f.name);
    }
    assert.equal(new Set(all.map((f) => f.url)).size, all.length, 'no two files share a URL');
  });

  it('finds a program for macOS 15+, Linux and Windows, and says why not otherwise', () => {
    for (const machine of [
      { platform: 'darwin', arch: 'arm64', release: '24.0.0' },
      { platform: 'darwin', arch: 'x64', release: '25.2.0' },
      { platform: 'linux', arch: 'x64', release: '6.1.0' },
      { platform: 'linux', arch: 'arm64', release: '6.1.0' },
      { platform: 'win32', arch: 'x64', release: '10.0.22631' },
    ]) {
      const found = findPhononProgram(machine);
      assert.equal(found.reason, null, JSON.stringify(machine));
      assert.equal(found.program, PHONON_PROGRAMS[`${machine.platform}-${machine.arch}`]);
    }
    const old = findPhononProgram({ platform: 'darwin', arch: 'arm64', release: '23.6.0' });
    assert.equal(old.program, null);
    assert.match(old.reason, /macOS 15/);
    const ia32 = findPhononProgram(NO_BUILD);
    assert.equal(ia32.program, null);
    assert.match(ia32.reason, /linux ia32/);
    assert.equal(findPhononProgram({ platform: 'freebsd', arch: 'x64', release: '14.0' }).program, null);
  });

  it('getPhononStatus needs the current marker version and every pinned file at its pinned size', async () => {
    const fx = await makeInstalledHome();
    const status = () => getPhononStatus({ homeDir: fx.home, machine: MAC });
    assert.equal(status().installed, true);
    assert.equal(status().supported, true);
    assert.equal(status().dir, fx.dir);

    await fs.writeFile(path.join(fx.dir, 'runtime.json'), JSON.stringify({ version: PHONON_VERSION - 1 }));
    assert.equal(status().installed, false, 'an older marker means the downloads changed since');
    await fs.writeFile(path.join(fx.dir, 'runtime.json'), JSON.stringify({ version: PHONON_VERSION }));
    assert.equal(status().installed, true);

    const voice = path.join(fx.dir, 'model', 'voices', 'zoey.safetensors');
    await fs.truncate(voice, 10);
    assert.equal(status().installed, false, 'a truncated file is not an install');
    await fs.truncate(voice, PHONON_VOICE_FILES.find((f) => f.name.endsWith('zoey.safetensors')).sizeBytes);
    assert.equal(status().installed, true);

    await fs.rm(fx.program);
    assert.equal(status().installed, false, 'no program, no install');
  });

  it('is never installed on a machine without a build, even when the files are there', async () => {
    const fx = await makeInstalledHome();
    const status = getPhononStatus({ homeDir: fx.home, machine: NO_BUILD });
    assert.equal(status.supported, false);
    assert.equal(status.installed, false);
    assert.equal(status.totalBytes, 0);
    assert.match(status.reason, /linux ia32/);
  });

  it('chooses Phonon on a supported machine and Kokoro on an unsupported one', () => {
    assert.deepEqual(getVoiceSetupPlan(MAC), {
      engine: 'phonon',
      label: 'Phonon',
      command: 'live-explainer setup-voice --yes',
      sizeLabel: 'about 80 MB',
    });
    assert.deepEqual(getVoiceSetupPlan(NO_BUILD), {
      engine: 'kokoro',
      label: 'Kokoro',
      command: 'live-explainer setup-voice --voice kokoro --yes',
      sizeLabel: 'about 340 MB',
    });
    assert.equal(getVoiceSetupPlan({ platform: 'darwin', arch: 'arm64', release: '23.0.0' }).engine, 'kokoro');
    assert.equal(DEFAULT_ENGINE, 'phonon');
  });
});

describe('phonon: setup', { skip: !POSIX && 'POSIX only' }, () => {
  it('without yes only plans: no fetch, nothing written, every file and the total size listed', async () => {
    const kit = await makeSetupKit();
    const plan = await kit.run({ yes: false, fetchFn: kit.forbiddenFetch });
    assert.equal(plan.ok, true);
    assert.equal(plan.installed, false);
    assert.equal(plan.downloaded, false);
    assert.equal(plan.voice, 'phonon');
    assert.deepEqual(plan.files.map((f) => f.name), kit.everything.map((f) => f.name));
    assert.deepEqual(plan.files.map((f) => f.url), kit.everything.map((f) => f.url));
    assert.equal(plan.totalBytes, kit.everything.reduce((n, f) => n + f.sizeBytes, 0));
    await assert.rejects(() => fs.stat(plan.dir), { code: 'ENOENT' });
    await assert.rejects(() => fs.stat(kit.home), { code: 'ENOENT' });
  });

  it('plans the real downloads at about 80 MB, one entry per pinned file', async () => {
    const plan = await setupPhonon({ homeDir: await makeTempDir(), machine: MAC, yes: false, fetchFn: async () => assert.fail('network') });
    assert.equal(plan.files.length, 1 + PHONON_MODEL_FILES.length + PHONON_VOICE_FILES.length);
    assert.equal(plan.files[0].name, PHONON_PROGRAMS['darwin-arm64'].name);
    const expected = [PHONON_PROGRAMS['darwin-arm64'], ...PHONON_MODEL_FILES, ...PHONON_VOICE_FILES].reduce((n, f) => n + f.sizeBytes, 0);
    assert.equal(plan.totalBytes, expected);
    assert.ok(plan.totalBytes > 75e6 && plan.totalBytes < 85e6, `${plan.totalBytes}`);
  });

  it('with yes installs the program, model and voices, writes the marker, and a second run downloads nothing', async () => {
    const kit = await makeSetupKit();
    const progress = [];
    const first = await kit.run({ onProgress: (e) => progress.push(e) });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.installed, true);
    assert.equal(first.downloaded, true);
    assert.ok(first.verify.audioMs >= 500);
    assert.deepEqual([...kit.fetched].sort(), kit.everything.map((f) => f.url).sort(), 'each file is fetched once');
    assert.equal(kit.calls(), 1, 'one test sentence');

    const marker = JSON.parse(await fs.readFile(kit.marker, 'utf8'));
    assert.equal(marker.version, PHONON_VERSION);
    for (const file of [...kit.assets.model, ...kit.assets.voices]) {
      assert.equal(sha256(await fs.readFile(kit.modelPath(file.name))), file.sha256, file.name);
    }
    await fs.access(path.join(kit.home, 'voices', 'phonon', 'bin', 'ptts'), fsSync.constants.X_OK);
    assert.equal(getPhononStatus({ homeDir: kit.home, machine: MAC, assets: kit.assets }).installed, true);
    assert.ok(progress.some((e) => e.step === 'verify' && e.phase === 'done'));
    assert.deepEqual(
      (await fs.readdir(path.join(kit.home, 'voices', 'phonon'))).sort(),
      ['bin', 'model', 'runtime.json'],
      'no staging folder or test sentence left behind'
    );

    const fetchedBefore = kit.fetched.length;
    const second = await kit.run();
    assert.equal(second.ok, true);
    assert.equal(second.installed, true);
    assert.equal(second.downloaded, false);
    assert.equal(kit.fetched.length, fetchedBefore, 'nothing fetched again');
  });

  it('deletes a model file whose bytes do not match, is not installed, and a good retry keeps files that were fine', async () => {
    const kit = await makeSetupKit();
    const [bigModel, tokenizer] = kit.assets.model;
    kit.corrupt(tokenizer);

    const bad = await kit.run();
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'voice.setup-failed');
    assert.equal(bad.step, 'download');
    assert.equal(bad.installed, false);
    assert.match(bad.message, /tokenizer\.json/);
    assert.match(bad.message, /checksum/i);
    assert.equal(fsSync.existsSync(kit.modelPath('tokenizer.json')), false, 'the bad file is deleted');
    assert.equal(fsSync.existsSync(kit.marker), false);
    assert.equal(getPhononStatus({ homeDir: kit.home, machine: MAC, assets: kit.assets }).installed, false);
    assert.equal(kit.calls(), 0, 'no test sentence is run on a failed download');
    assert.deepEqual(
      (await fs.readdir(kit.modelPath('.'))).filter((n) => n.includes('.part')),
      [],
      'no half-downloaded file is left'
    );

    kit.corrupt(tokenizer, false);
    kit.fetched.length = 0;
    const good = await kit.run();
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(good.installed, true);
    assert.equal(kit.fetched.includes(bigModel.url), false, 'the model that was already good is not fetched again');
    assert.ok(kit.fetched.includes(tokenizer.url));
    for (const voice of kit.assets.voices) assert.ok(kit.fetched.includes(voice.url), voice.name);
  });

  it('deletes a voice whose bytes do not match, and a good retry installs it', async () => {
    const kit = await makeSetupKit();
    const single = { ...kit.assets, voices: [kit.assets.voices[1]] }; // one voice: no other download is in flight
    kit.corrupt(single.voices[0]);
    const bad = await kit.run({ assets: single });
    assert.equal(bad.ok, false);
    assert.equal(bad.installed, false);
    assert.match(bad.message, /zoey/);
    assert.equal(fsSync.existsSync(kit.modelPath('voices/zoey.safetensors')), false);
    assert.equal(fsSync.existsSync(kit.marker), false);

    kit.corrupt(single.voices[0], false);
    const good = await kit.run({ assets: single });
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(good.installed, true);
    assert.equal(sha256(await fs.readFile(kit.modelPath('voices/zoey.safetensors'))), single.voices[0].sha256);
  });

  it('reports a download that fails outright, without marking the voice installed', async () => {
    const kit = await makeSetupKit();
    const res = await kit.run({ fetchFn: async () => new Response('gone', { status: 503, statusText: 'Service Unavailable' }) });
    assert.equal(res.ok, false);
    assert.equal(res.installed, false);
    assert.match(res.message, /503/);
    assert.equal(fsSync.existsSync(kit.marker), false);
  });

  it('a failing test sentence gives ok:false at step verify and is not installed; a later good run installs', async () => {
    const kit = await makeSetupKit();
    await kit.control({ exit: 3, stderr: 'kaboom: model failed to load' });
    const res = await kit.run();
    assert.equal(res.ok, false);
    assert.equal(res.error, 'voice.setup-failed');
    assert.equal(res.step, 'verify');
    assert.equal(res.installed, false);
    assert.match(res.message, /kaboom/);
    assert.equal(fsSync.existsSync(kit.marker), false);
    assert.equal(getPhononStatus({ homeDir: kit.home, machine: MAC, assets: kit.assets }).installed, false);

    await kit.control({});
    const retry = await kit.run();
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.installed, true);
  });

  it('a test sentence with almost no audio is also a failed verify', async () => {
    const kit = await makeSetupKit();
    await kit.control({ take: { ms: 100 } });
    const res = await kit.run();
    assert.equal(res.ok, false);
    assert.equal(res.step, 'verify');
    assert.equal(res.installed, false);
    assert.equal(fsSync.existsSync(kit.marker), false);
  });

  it('refuses on machines without a build and never fetches or writes', async () => {
    const kit = await makeSetupKit();
    const unsupported = [
      [NO_BUILD, /linux ia32/],
      [{ platform: 'darwin', arch: 'arm64', release: '23.6.0' }, /macOS 15/],
      [{ platform: 'darwin', arch: 'x64', release: '22.1.0' }, /macOS 15/],
      [{ platform: 'freebsd', arch: 'x64', release: '14.0' }, /freebsd x64/],
    ];
    for (const [machine, why] of unsupported) {
      for (const yes of [true, false]) {
        const res = await setupPhonon({
          homeDir: kit.home,
          machine,
          yes,
          fetchFn: kit.forbiddenFetch,
          assets: undefined, // the real pinned downloads
        });
        const label = `${JSON.stringify(machine)} yes=${yes}`;
        assert.equal(res.ok, false, label);
        assert.equal(res.error, 'voice.setup-failed', label);
        assert.equal(res.installed, false, label);
        assert.equal(res.downloaded, false, label);
        assert.match(res.message, why, label);
        assert.match(res.hint, /kokoro/i, label);
        assert.deepEqual(res.files, [], label);
      }
    }
    await assert.rejects(() => fs.stat(kit.home), { code: 'ENOENT' });
    assert.equal(kit.fetched.length, 0);
  });

  it('setupVoice routes an explicit engine to its own setup', async () => {
    const kit = await makeSetupKit();
    const phonon = await setupVoice({ engine: 'phonon', homeDir: kit.home, machine: MAC, assets: kit.assets, fetchFn: kit.forbiddenFetch });
    assert.equal(phonon.voice, 'phonon');
    assert.equal(phonon.ok, true);
    // The Kokoro plan is also only a plan without yes: no network, no writes
    const kokoro = await setupVoice({ engine: 'kokoro', homeDir: kit.home });
    assert.notEqual(kokoro.voice, 'phonon');
    await assert.rejects(() => fs.stat(kit.home), { code: 'ENOENT' });
  });
});

describe('phonon: engine', { skip: !THIS_MACHINE_HAS_A_BUILD && 'this machine has no Phonon build' }, () => {
  it('is unavailable until setup, and says how to set it up', async () => {
    const home = await makeTempDir();
    assert.throws(
      () => createPhononEngine({ homeDir: home }),
      (err) => err.code === 'voice.engine-unavailable' && /setup-voice --yes/.test(err.message)
    );
    await assert.rejects(
      () => createVoice({ engine: 'phonon', homeDir: home }),
      (err) => err.code === 'voice.engine-unavailable'
    );
  });

  it('passes the voice as a file path inside the install, runs offline, and leaks no other environment', async () => {
    const fx = await makeInstalledHome();
    stubEnv({ LX_PHONON_CANARY: 'do-not-leak', HF_TOKEN: 'hf_secret', ANTHROPIC_API_KEY: 'sk-secret', HF_HUB_OFFLINE: '0' });
    const engine = createPhononEngine({ homeDir: fx.home });
    const out = path.join(fx.root, 'out.wav');
    assert.equal(await engine.synthToRawWav('Hello from the narrator.', out), out);
    assert.ok(fsSync.existsSync(out));

    const [{ argv, env }] = fx.calls();
    const voiceArg = valueAfter(argv, '--voice');
    assert.equal(voiceArg, path.join(fx.dir, 'model', 'voices', 'trevor.safetensors'));
    assert.ok(path.isAbsolute(voiceArg));
    assert.ok(fsSync.existsSync(voiceArg), 'the voice file is in the install');
    assert.equal(valueAfter(argv, '--model'), path.join(fx.dir, 'model'));
    assert.equal(valueAfter(argv, '--output'), out);

    assert.equal(env.HF_HUB_OFFLINE, '1');
    for (const secret of ['LX_PHONON_CANARY', 'HF_TOKEN', 'ANTHROPIC_API_KEY']) assert.equal(secret in env, false, secret);
    const allowed = new Set(['HF_HUB_OFFLINE', 'NO_COLOR', 'PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP']);
    assert.deepEqual(Object.keys(env).filter((k) => !allowed.has(k) && !k.startsWith('__CF')), []);
    await engine.close();
  });

  it('passes text that starts with a dash after "--", as one argument, with no shell involved', async () => {
    const fx = await makeInstalledHome();
    const engine = createPhononEngine({ homeDir: fx.home });
    const texts = ['--help me understand', '-5 degrees is the floor', '$(touch pwned) `id` && echo "x"; y'];
    for (const [i, text] of texts.entries()) await engine.synthToRawWav(text, path.join(fx.root, `o${i}.wav`));
    const calls = fx.calls();
    assert.equal(calls.length, texts.length);
    for (const [i, { argv }] of calls.entries()) {
      assert.equal(argv.at(-2), '--', 'the text comes after the end-of-options marker');
      assert.equal(argv.at(-1), texts[i]);
      assert.equal(argv.indexOf('--'), argv.length - 2, 'and nothing else is after it');
    }
    assert.equal(fsSync.existsSync('pwned'), false);
    await engine.close();

    // Through the whole voice: the prepared text is what reaches the program
    const voice = await createVoice({ engine: 'phonon', homeDir: fx.home, cacheDir: path.join(fx.root, 'cache') });
    const raw = '-40 degrees is the coldest reading the sensor can report.';
    const beat = await voice.synthBeat(raw);
    assert.ok(beat.durationMs > 0);
    const last = fx.calls().at(-1).argv;
    assert.equal(last.at(-1), pronounce(speakable(raw).text));
    assert.ok(last.at(-1).startsWith('-'));
    assert.equal(last.at(-2), '--');
    await voice.close();
  });

  it('asks for a different duration only when the rate is not the normal pace', async () => {
    const fx = await makeInstalledHome();
    const run = async (rate) => {
      const engine = createPhononEngine({ homeDir: fx.home, rate });
      await engine.synthToRawWav('Pacing check.', path.join(fx.root, 'p.wav'));
      await engine.close();
      return fx.calls().at(-1).argv;
    };
    assert.equal((await run(185)).includes('--condition'), false);
    const fast = await run(250);
    assert.equal(valueAfter(fast, '--condition'), `duration_delta=${toDurationDelta(250)}`);
    assert.ok(toDurationDelta(250) < 0);
    const slow = await run(0.9);
    assert.equal(valueAfter(slow, '--condition'), `duration_delta=${toDurationDelta(0.9)}`);
  });

  it('fails clearly on an unknown voice, ignores case, and defaults to trevor', async () => {
    const fx = await makeInstalledHome();
    await assert.rejects(
      () => createVoice({ engine: 'phonon', homeDir: fx.home, voiceName: 'nobody' }),
      (err) => err.code === 'voice.engine-unavailable' && /nobody/.test(err.message) && /trevor/.test(err.message)
    );
    assert.throws(() => createPhononEngine({ homeDir: fx.home, voiceName: 'af_heart' }), /Unknown Phonon voice/);

    const loud = await createVoice({ engine: 'phonon', homeDir: fx.home, voiceName: 'ZoEy' });
    assert.equal(loud.voiceName, 'zoey');
    await loud.synthBeat(LINE);
    assert.equal(path.basename(valueAfter(fx.calls().at(-1).argv, '--voice')), 'zoey.safetensors');
    await loud.close();

    const plain = await createVoice({ engine: 'phonon', homeDir: fx.home });
    assert.equal(plain.voiceName, 'trevor');
    assert.equal(plain.engine, 'phonon');
    await plain.close();
  });

  describe('retries', () => {
    async function narrate(fx, control, text = LINE) {
      await fx.control(control);
      const voice = await createVoice({ engine: 'phonon', homeDir: fx.home });
      try {
        return { voice, beat: await voice.synthBeat(text).catch((error) => ({ error })) };
      } finally {
        await voice.close();
      }
    }
    const seeds = (fx) => fx.calls().map(({ argv }) => valueAfter(argv, '--seed'));
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 120, `${actual} is not near ${expected}`);

    it('makes one take when the first is normal', async () => {
      const fx = await makeInstalledHome();
      const { beat } = await narrate(fx, { take: { ms: 3200 } });
      assert.equal(fx.calls().length, 1);
      near(beat.durationMs, 3200);
    });

    it('takes a second take with another seed when the first is far too long, and uses it', async () => {
      const fx = await makeInstalledHome();
      // 8000 ms for 64 characters is 125 ms per character: past the usual range, inside the hard limits
      const { beat } = await narrate(fx, { takes: [{ ms: 8000 }, { ms: 3200 }] });
      const used = seeds(fx);
      assert.equal(used.length, 2);
      assert.notEqual(BigInt(used[0]), BigInt(used[1]));
      near(beat.durationMs, 3200);
    });

    it('takes a second take when the first has a silence over 1.5 s inside', async () => {
      const fx = await makeInstalledHome();
      const { beat } = await narrate(fx, { takes: [{ ms: 4200, pause: { atMs: 1000, forMs: 1700 } }, { ms: 3000 }] });
      const used = seeds(fx);
      assert.equal(used.length, 2);
      assert.notEqual(used[0], used[1]);
      near(beat.durationMs, 3000);
    });

    it('does not retry a pause of 1.5 s or less', async () => {
      const fx = await makeInstalledHome();
      const { beat } = await narrate(fx, { take: { ms: 4200, pause: { atMs: 1000, forMs: 1200 } } });
      assert.equal(fx.calls().length, 1);
      near(beat.durationMs, 4200);
    });

    it('accepts an unusual second take when it is within the hard limits', async () => {
      const fx = await makeInstalledHome();
      const { beat } = await narrate(fx, { takes: [{ ms: 8000 }, { ms: 9000 }] });
      assert.equal(fx.calls().length, 2, 'two takes, no third');
      assert.equal(beat.error, undefined);
      near(beat.durationMs, 9000);
    });

    it('fails when the second take is outside the hard limits too', async () => {
      const fx = await makeInstalledHome();
      // 15 s for 64 characters is over 220 ms per character
      const { beat } = await narrate(fx, { takes: [{ ms: 8000 }, { ms: 15_000 }] });
      assert.equal(fx.calls().length, 2);
      assert.equal(beat.error?.code, 'voice.suspicious-duration');
    });

    it('does not retry a program that exits with an error', async () => {
      const fx = await makeInstalledHome();
      const { beat } = await narrate(fx, { exit: 2, stderr: 'out of memory' });
      assert.equal(fx.calls().length, 1);
      assert.equal(beat.error?.code, 'voice.synthesis-failed');
      assert.match(beat.error.message, /out of memory/);
    });
  });

  it('uses the cache for the same text: one program run', async () => {
    const fx = await makeInstalledHome();
    const voice = await createVoice({ engine: 'phonon', homeDir: fx.home, cacheDir: path.join(fx.root, 'cache') });
    const first = await voice.synthBeat(LINE);
    const second = await voice.synthBeat(LINE);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.wavPath, first.wavPath);
    assert.equal(second.durationMs, first.durationMs);
    assert.equal(fx.calls().length, 1);
    // Two lines asked for at once share one run as well
    const [a, b] = await voice.synthBeats(['Another line, said once.', 'Another line, said once.']);
    assert.equal(a.wavPath, b.wavPath);
    assert.equal(fx.calls().length, 2);
    await voice.close();
  });

  it('close() while a line is being narrated kills the program, rejects that line, and leaves nothing running', async () => {
    const fx = await makeInstalledHome();
    await fx.control({ hang: true });
    const engine = createPhononEngine({ homeDir: fx.home });
    const rejected = assert.rejects(
      engine.synthToRawWav('A line that never finishes.', path.join(fx.root, 'never.wav')),
      (err) => err.code === 'voice.synthesis-failed'
    );
    await waitForFile(fx.hung); // the program is really running
    const pid = Number(fsSync.readFileSync(fx.hung, 'utf8'));
    assert.deepEqual(engine.getChildPids(), [pid]);
    process.kill(pid, 0);

    await engine.close();
    await rejected;
    assert.deepEqual(engine.getChildPids(), []);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await assert.rejects(engine.synthToRawWav('Too late.', path.join(fx.root, 'late.wav')), /closed/);
  });

  it('closing the voice mid-line rejects the beat, kills the program and cleans up its work folder', async () => {
    const fx = await makeInstalledHome();
    await fx.control({ hang: true });
    const work = path.join(fx.root, 'work');
    await fs.mkdir(work);
    const voice = await createVoice({ engine: 'phonon', homeDir: fx.home, tmpDir: work });
    const rejected = assert.rejects(voice.synthBeat(LINE), (err) => err.code === 'voice.synthesis-failed');
    await waitForFile(fx.hung);
    const pid = Number(fsSync.readFileSync(fx.hung, 'utf8'));
    assert.deepEqual(voice.getChildPids(), [pid]);

    await voice.close();
    await rejected;
    assert.deepEqual(voice.getChildPids(), []);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(await fs.readdir(work), []);
  });
});

describe('phonon: pace', () => {
  it('185 words per minute and a multiplier of 1 are the normal pace', () => {
    assert.equal(toDurationDelta(185), 0);
    assert.equal(toDurationDelta(1), 0);
    assert.equal(toDurationDelta('185'), 0);
  });

  it('faster is negative and slower is positive', () => {
    for (const fast of [1.1, 1.3, 200, 250, 3]) assert.ok(toDurationDelta(fast) < 0, `${fast}`);
    for (const slow of [0.9, 0.86, 170, 160]) assert.ok(toDurationDelta(slow) > 0, `${slow}`);
  });

  it('never gets shorter as the rate rises (words per minute and multipliers alike)', () => {
    let previous = Infinity;
    for (let wpm = 100; wpm <= 500; wpm += 5) {
      const delta = toDurationDelta(wpm);
      assert.ok(delta <= previous, `${wpm} wpm gave ${delta} after ${previous}`);
      previous = delta;
    }
    previous = Infinity;
    for (let speed = 0.5; speed <= 3; speed += 0.05) {
      const delta = toDurationDelta(Number(speed.toFixed(2)));
      assert.ok(delta <= previous, `x${speed.toFixed(2)} gave ${delta} after ${previous}`);
      previous = delta;
    }
  });

  it('is clamped at both ends', () => {
    const slowest = toDurationDelta(0.5);
    const fastest = toDurationDelta(3);
    assert.ok(slowest > 0 && fastest < 0);
    assert.equal(toDurationDelta(100), slowest, 'very slow words per minute');
    assert.equal(toDurationDelta(0.1), slowest);
    assert.equal(toDurationDelta(1000), fastest, 'very fast words per minute');
    assert.equal(toDurationDelta(10_000), fastest);
    assert.ok(slowest <= 1 && fastest >= -1);
  });

  it('treats nonsense as the normal pace', () => {
    for (const nonsense of [NaN, 'fast', '', null, undefined, 0, -5, '-1', {}, [], Infinity, -Infinity]) {
      assert.equal(toDurationDelta(nonsense), 0, String(nonsense));
    }
  });
});

describe('phonon: choosing a voice automatically', { skip: !THIS_MACHINE_HAS_A_BUILD && 'this machine has no Phonon build' }, () => {
  async function installKokoro(home) {
    const dir = path.join(home, 'voices', 'kokoro');
    await fs.mkdir(path.join(dir, 'venv', 'bin'), { recursive: true });
    for (const f of KOKORO_FILES) await fs.writeFile(path.join(dir, f.name), 'x');
    const python = path.join(dir, 'venv', 'bin', 'python');
    await fs.writeFile(python, '');
    await fs.chmod(python, 0o755);
  }
  const COMMAND = JSON.stringify(['/bin/echo', '{text_file}', '{out}']);

  it('prefers command, then phonon, then kokoro, then say or none', async () => {
    const both = await makeInstalledHome();
    await installKokoro(both.home);
    const kokoroOnly = await makeTempDir();
    await installKokoro(kokoroOnly);
    const empty = await makeTempDir();
    // Listing the macOS voices takes a second or two per call, so the four checks run side by side
    const [withCommand, noCommand, second, nothing] = await Promise.all([
      detectVoiceCapabilities({ homeDir: both.home, cmdEnv: COMMAND }),
      detectVoiceCapabilities({ homeDir: both.home, cmdEnv: '' }),
      detectVoiceCapabilities({ homeDir: kokoroOnly, cmdEnv: '' }),
      detectVoiceCapabilities({ homeDir: empty, cmdEnv: '' }),
    ]);
    assert.equal(withCommand.autoEngine, 'command');
    assert.equal(withCommand.engines.phonon, true);
    assert.equal(withCommand.engines.kokoro, true);
    assert.equal(withCommand.defaultEngine, 'phonon');

    assert.equal(noCommand.autoEngine, 'phonon');
    assert.equal(noCommand.phonon.installed, true);
    assert.equal(noCommand.phonon.defaultVoice, 'trevor');

    assert.equal(second.engines.phonon, false);
    assert.equal(second.autoEngine, 'kokoro');

    assert.ok(['say', 'none'].includes(nothing.autoEngine), nothing.autoEngine);
    assert.equal(nothing.engines.phonon, false);
    assert.equal(nothing.engines.kokoro, false);
  });

  it('createVoice auto resolves the same way', async () => {
    const fx = await makeInstalledHome();
    await installKokoro(fx.home);
    const phonon = await createVoice({ engine: 'auto', homeDir: fx.home, cmdEnv: '' });
    assert.equal(phonon.engine, 'phonon');
    assert.equal(phonon.voiceName, 'trevor');
    await phonon.close();

    const command = await createVoice({ engine: 'auto', homeDir: fx.home, cmdEnv: COMMAND });
    assert.equal(command.engine, 'command');
    await command.close();
  });
});

describe('phonon: how technical terms are said', () => {
  const said = (input) => pronounce(speakable(input).text);

  const CASES = [
    // plural initialisms stay whole as words, and are spelled out with the plural left on
    ['The APIs return IDs and URLs.', 'The A-P-Is return I-Ds and U-R-Ls.'],
    ['Each API call has an ID.', 'Each A-P-I call has an I-D.'],
    // a URL is left alone; the words around it are not
    ['Open https://example.com/docs for the REST API.', 'Open https://example.com/docs for the REST A-P-I.'],
    // paired initialisms
    ['Check I/O and CI/CD now.', 'Check I-O and C-I C-D now.'],
    // respelled terms
    ['We sign it with HMAC and hash with SHA-256.', 'We sign it with H-mac and hash with S-H-A two fifty-six.'],
    ['SQLite and PostgreSQL both support it.', 'S-Q-L-ite and post-gres both support it.'],
    ['Postgres keeps WAL files.', 'post-gres keeps W-A-L files.'],
    ['SQLite runs in WAL-mode.', 'S-Q-L-ite runs in W-A-L mode.'],
    ['Use npm, not src.', 'Use N-P-M, not source.'],
    // initialisms without a vowel are recognised by that alone, with or without a hyphen after them
    ['An HTTP request with a JWT and CSS over TLS.', 'An H-T-T-P request with a J-W-T and C-S-S over T-L-S.'],
    ['An AI-powered CI pipeline.', 'An A-I powered C-I pipeline.'],
    ['The X-API header and the URL-safe form.', 'The X A-P-I header and the U-R-L safe form.'],
    ['Use GPT-5 here.', 'Use G-P-T 5 here.'],
    // units after a number are left for the engine
    ['The limit is 5 MB, or 64KB per chunk.', 'The limit is 5 MB, or 64 KB per chunk.'],
    ['Wait 250 ms for 3 GB and 2 KB.', 'Wait 250 ms for 3 GB and 2 KB.'],
    // capitals that are words, names or emphasis are left alone
    ['JSON over REST uses RAM.', 'JSON over REST uses RAM.'],
    ['This is NOT every request, it is ONLY some.', 'This is NOT every request, it is ONLY some.'],
    ['Dr. Smith said HMM and SHH.', 'Dr. Smith said HMM and SHH.'],
    ['The Router hands Requests to Handlers.', 'The Router hands Requests to Handlers.'],
    // port numbers are said as two pairs
    ['`server.mjs` loads `package.json`.', 'server dot M-J-S loads package dot JSON.'],
    ['Find it in `byUrl` by `user_id`.', 'Find it in by U-R-L by user I-D.'],
    ['Never store the ids.', 'Never store the I-Ds.'],
    ['Text is UTF8, hashed with SHA256.', 'Text is U-T-F 8, hashed with S-H-A two fifty-six.'],
    ['It retries after deduplication.', 'It ree tries after dee-duplication.'],
    ['Listen on port 8787.', 'Listen on port 87 87.'],
    ['Listen on port 8080 or port 3000.', 'Listen on port 80 80 or port 3000.'],
  ];
  for (const [input, expected] of CASES) {
    it(`"${input}"`, () => assert.equal(said(input), expected));
  }

  it('leaves text without technical terms exactly as it is', () => {
    const plain = 'The router reads each request, then hands it to the right handler.';
    assert.equal(pronounce(plain), plain);
    assert.equal(pronounce(''), '');
  });

  it('is what the Phonon engine prepares text with', { skip: !THIS_MACHINE_HAS_A_BUILD && 'this machine has no Phonon build' }, async () => {
    const fx = await makeInstalledHome();
    assert.equal(createPhononEngine({ homeDir: fx.home }).prepareText, pronounce);
  });
});
