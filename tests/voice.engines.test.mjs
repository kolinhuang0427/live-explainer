import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  SENTENCE_GAP_MS,
  assembleScene,
  buildVoiceAdvice,
  createVoice,
  detectVoiceCapabilities,
  setupKokoro,
} from '../plugin/lib/voice/index.mjs';
import { parseSayVoices, pickDefaultSayVoice } from '../plugin/lib/voice/say.mjs';
import { SAMPLE_RATE, readWav } from '../plugin/lib/voice/wav.mjs';

const tempDirs = [];
const cleanups = [];

async function makeTempDir(prefix = 'lx-voice-test-') {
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

describe('voice engines', () => {
  it('fake engine produces deterministic 55 ms/char 24 kHz mono WAV and caches by key', async () => {
    const cacheDir = await makeTempDir('lx-fake-cache-');
    const voice = await createVoice({ engine: 'fake', cacheDir });
    cleanups.push(() => voice.close());

    const text = 'Every request enters the router here.';
    const first = await voice.synthBeat(text);
    assert.equal(first.cached, false);
    assert.equal(first.durationMs, text.length * 55);
    assert.ok(first.wavPath.startsWith(cacheDir));

    const wav = await readWav(first.wavPath);
    assert.equal(wav.sampleRate, SAMPLE_RATE);
    assert.equal(wav.numChannels, 1);
    assert.equal(wav.bitsPerSample, 16);
    assert.equal(wav.durationMs, first.durationMs);

    const second = await voice.synthBeat(text);
    assert.equal(second.cached, true);
    assert.equal(second.wavPath, first.wavPath);
    assert.equal(second.durationMs, first.durationMs);
  });

  it('none engine estimates max(1200, words * 380) ms with null wavPath', async () => {
    const voice = await createVoice({ engine: 'none' });
    cleanups.push(() => voice.close());

    const shortRes = await voice.synthBeat('Hello world.');
    assert.equal(shortRes.wavPath, null);
    assert.equal(shortRes.durationMs, 1200);

    const longRes = await voice.synthBeat('One two three four five six seven.');
    assert.equal(longRes.wavPath, null);
    assert.equal(longRes.durationMs, 7 * 380);
  });

  it('command engine runs via execFile with {text_file} and {out}, enforces concurrency limit 3, and handles shell metacharacters', async () => {
    const dir = await makeTempDir('lx-cmd-test-');
    const cacheDir = path.join(dir, 'cache');
    const logFile = path.join(dir, 'concurrency.log');
    const stubScript = path.join(dir, 'tts_stub.mjs');

    await fs.writeFile(
      stubScript,
      `import fs from 'node:fs/promises';
const args = process.argv.slice(2);
const textFile = args[args.indexOf('--in') + 1];
const outFile = args[args.indexOf('--out') + 1];
const logFile = args[args.indexOf('--log') + 1];
const text = await fs.readFile(textFile, 'utf8');
await fs.appendFile(logFile, 'START\\n');
await new Promise((r) => setTimeout(r, 80));
const sr = 24000;
const ms = Math.max(200, text.length * 60);
const n = Math.round((ms / 1000) * sr);
const buf = Buffer.alloc(44 + n * 2);
buf.write('RIFF', 0, 4, 'ascii');
buf.writeUInt32LE(36 + n * 2, 4);
buf.write('WAVE', 8, 4, 'ascii');
buf.write('fmt ', 12, 4, 'ascii');
buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20);
buf.writeUInt16LE(1, 22);
buf.writeUInt32LE(sr, 24);
buf.writeUInt32LE(sr * 2, 28);
buf.writeUInt16LE(2, 32);
buf.writeUInt16LE(16, 34);
buf.write('data', 36, 4, 'ascii');
buf.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) {
  buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / sr) * 7000), 44 + i * 2);
}
await fs.writeFile(outFile, buf);
await fs.appendFile(logFile, 'END\\n');
`,
      'utf8'
    );

    const cmdEnv = JSON.stringify([
      process.execPath,
      stubScript,
      '--in',
      '{text_file}',
      '--out',
      '{out}',
      '--log',
      logFile,
    ]);

    const voice = await createVoice({ engine: 'command', cacheDir, cmdEnv, concurrency: 3 });
    cleanups.push(() => voice.close());

    const beats = [
      'Beat one with "; touch SHOULD_NOT_EXIST; $(id)',
      'Beat two runs concurrently with beat one.',
      'Beat three also enters the first wave.',
      'Beat four waits for a semaphore permit.',
      'Beat five waits for another permit.',
    ];
    const results = await Promise.all(beats.map((b) => voice.synthBeat(b)));
    assert.equal(results.length, 5);
    for (const r of results) {
      assert.ok(r.durationMs > 0);
      const wav = await readWav(r.wavPath);
      assert.equal(wav.sampleRate, 24000);
    }

    const events = (await fs.readFile(logFile, 'utf8')).trim().split('\n');
    let active = 0;
    let maxActive = 0;
    for (const ev of events) {
      if (ev === 'START') active++;
      else if (ev === 'END') active--;
      maxActive = Math.max(maxActive, active);
    }
    assert.ok(maxActive <= 3, `Expected max concurrency <= 3, got ${maxActive}`);
  });

  it('rejects empty or suspicious-duration audio after retrying once', async () => {
    const dir = await makeTempDir('lx-suspicious-');
    const counterFile = path.join(dir, 'calls.txt');
    const stubScript = path.join(dir, 'bad_tts.mjs');

    await fs.writeFile(
      stubScript,
      `import fs from 'node:fs/promises';
const mode = process.argv[2];
const outFile = process.argv[3];
const counterFile = process.argv[4];
let count = 0;
try { count = Number(await fs.readFile(counterFile, 'utf8')); } catch {}
count++;
await fs.writeFile(counterFile, String(count));
const sr = 24000;
let ms = 0;
if (mode === 'empty') ms = 0;
else if (mode === 'too-short') ms = 50; // 50ms for 40 chars = 1.25 ms/char
else if (mode === 'too-long') ms = 9500; // 9500ms for 20 chars = 475 ms/char
else if (mode === 'flaky') ms = count === 1 ? 0 : 1200; // fails once, succeeds on retry
const n = Math.round((ms / 1000) * sr);
const buf = Buffer.alloc(44 + n * 2);
buf.write('RIFF', 0, 4, 'ascii');
buf.writeUInt32LE(36 + n * 2, 4);
buf.write('WAVE', 8, 4, 'ascii');
buf.write('fmt ', 12, 4, 'ascii');
buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20);
buf.writeUInt16LE(1, 22);
buf.writeUInt32LE(sr, 24);
buf.writeUInt32LE(sr * 2, 28);
buf.writeUInt16LE(2, 32);
buf.writeUInt16LE(16, 34);
buf.write('data', 36, 4, 'ascii');
buf.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) {
  buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / sr) * 7000), 44 + i * 2);
}
await fs.writeFile(outFile, buf);
`,
      'utf8'
    );

    for (const mode of ['empty', 'too-short', 'too-long']) {
      await fs.rm(counterFile, { force: true });
      const cmdEnv = JSON.stringify([process.execPath, stubScript, mode, '{out}', counterFile, '{text_file}']);
      const voice = await createVoice({ engine: 'command', cacheDir: path.join(dir, `c-${mode}`), cmdEnv });
      await assert.rejects(
        () => voice.synthBeat('This narration sentence is long enough.'),
        (err) => err.code === 'voice.suspicious-duration'
      );
      const calls = Number(await fs.readFile(counterFile, 'utf8'));
      assert.equal(calls, 2, `Expected 1 retry (2 calls) for mode=${mode}, got ${calls}`);
      await voice.close();
    }

    // Flaky mode succeeds on the second attempt
    await fs.rm(counterFile, { force: true });
    const flakyCmd = JSON.stringify([process.execPath, stubScript, 'flaky', '{out}', counterFile, '{text_file}']);
    const flakyVoice = await createVoice({ engine: 'command', cacheDir: path.join(dir, 'c-flaky'), cmdEnv: flakyCmd });
    const res = await flakyVoice.synthBeat('Twenty character text');
    assert.ok(res.durationMs >= 1100);
    assert.equal(Number(await fs.readFile(counterFile, 'utf8')), 2);
    await flakyVoice.close();
  });

  it('kokoro worker protocol works against a persistent python stub and cleans up on close', async () => {
    const dir = await makeTempDir('lx-kokoro-stub-');
    const homeDir = path.join(dir, 'home');
    const cacheDir = path.join(dir, 'cache');
    const stubPy = path.join(dir, 'stub_kokoro_worker.py');
    const pidFile = path.join(dir, 'worker.pid');

    await fs.writeFile(
      stubPy,
      `import argparse, json, math, os, struct, sys, wave

parser = argparse.ArgumentParser()
parser.add_argument("--model", required=True)
parser.add_argument("--voices", required=True)
parser.add_argument("--threads", type=int, default=0)
args = parser.parse_args()

with open(${JSON.stringify(pidFile)}, "w") as f:
    f.write(str(os.getpid()))

sys.stdout.write(json.dumps({"ready": True, "voices": ["af_heart"]}) + "\\n")
sys.stdout.flush()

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
    out = req["out"]
    sr = 24000
    n = int((len(text) * 0.06) * sr)
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            val = int(math.sin(2 * math.pi * 320 * i / sr) * 7000)
            frames.extend(struct.pack("<h", val))
        w.writeframes(bytes(frames))
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "out": out, "sampleRate": sr}) + "\\n")
    sys.stdout.flush()
`,
      'utf8'
    );

    const resourceEvents = [];
    const voice = await createVoice({
      engine: 'kokoro',
      homeDir,
      cacheDir,
      workerCommand: ['python3', stubPy],
      skipModelCheck: true,
      onResourcesChange: ({ pids }) => resourceEvents.push(pids),
    });

    const b1 = await voice.synthBeat('First beat through persistent python.');
    const pid1 = Number(await fs.readFile(pidFile, 'utf8'));
    const b2 = await voice.synthBeat('Second beat reuses the same worker.');
    const pid2 = Number(await fs.readFile(pidFile, 'utf8'));

    assert.equal(pid1, pid2, 'Worker process should stay persistent across beats');
    assert.ok(b1.durationMs > 1000);
    assert.ok(b2.durationMs > 1000);
    assert.ok(resourceEvents.some((pids) => pids.length === 1 && pids[0] === pid1));

    await voice.close();
    assert.deepEqual(resourceEvents[resourceEvents.length - 1], []);

    // Verify python process exited
    let alive = true;
    try {
      process.kill(pid1, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, 'Kokoro stub worker should not remain alive after close()');
  });

  it('setupKokoro dry-run (yes=false) writes nothing and reports planned downloads', async () => {
    const homeDir = await makeTempDir('lx-setup-kokoro-');
    const plan = await setupKokoro({ homeDir, yes: false });
    assert.equal(plan.ok, true);
    assert.equal(plan.downloaded, false);
    assert.equal(plan.installed, false);
    assert.equal(plan.files.length, 2);
    assert.ok(plan.totalBytesApprox > 300_000_000);
    await assert.rejects(() => fs.stat(plan.dir));
  });

  it('detectVoiceCapabilities reports available engines and auto priority', async () => {
    const homeDir = await makeTempDir('lx-caps-');
    const caps = await detectVoiceCapabilities({ homeDir, cmdEnv: '' });
    assert.equal(caps.engines.none, true);
    assert.equal(caps.engines.fake, true);
    assert.equal(caps.defaultEngine, 'phonon');
    assert.equal(caps.engines.phonon, false);
    assert.equal(caps.phonon.installed, false);
    assert.equal(caps.kokoro.installed, false);

    if (process.platform === 'darwin') {
      assert.equal(caps.say.available, true);
      assert.equal(caps.autoEngine, 'say');
    }

    const withCmd = await detectVoiceCapabilities({
      homeDir,
      cmdEnv: JSON.stringify(['/bin/echo', '{text_file}', '{out}']),
    });
    assert.equal(withCmd.engines.command, true);
    assert.equal(withCmd.autoEngine, 'command');
  });

  it('parses say -v ? output and prefers Premium then Enhanced then Samantha then Daniel', () => {
    const sample = [
      'Albert              en_US    # Hello!',
      'Daniel              en_GB    # Hello!',
      'Samantha            en_US    # Hello!',
      'Zoe (Enhanced)      en_US    # Hello!',
      'Ava (Premium)       en_US    # Hello!',
      'Amélie (Premium)    fr_CA    # Bonjour!',
    ].join('\n');
    const parsed = parseSayVoices(sample);
    assert.equal(parsed.length, 6);
    assert.equal(pickDefaultSayVoice(parsed), 'Ava (Premium)');
    assert.equal(
      pickDefaultSayVoice(parsed.filter((v) => v.tier !== 'premium')),
      'Zoe (Enhanced)'
    );
    assert.equal(
      pickDefaultSayVoice(parsed.filter((v) => v.tier === 'standard')),
      'Samantha'
    );
    assert.equal(
      pickDefaultSayVoice(parsed.filter((v) => v.name === 'Daniel' || v.name === 'Albert')),
      'Daniel'
    );
  });

  it('macOS say engine produces a valid 24 kHz mono WAV', async (t) => {
    if (process.platform !== 'darwin') {
      t.skip('macOS only');
      return;
    }

    const cacheDir = await makeTempDir('lx-say-real-');
    const voice = await createVoice({ engine: 'say', cacheDir });
    cleanups.push(() => voice.close());

    const res = await voice.synthBeat('Every request enters the router and resolves cleanly.');
    assert.ok(res.wavPath);
    assert.ok(res.durationMs >= 1500 && res.durationMs <= 8000, `Unexpected duration ${res.durationMs}ms`);
    const wav = await readWav(res.wavPath);
    assert.equal(wav.sampleRate, 24000);
    assert.equal(wav.numChannels, 1);
    assert.equal(wav.bitsPerSample, 16);
    assert.ok(wav.samples.length > 0);
  });

  it('kokoro startup timeout kills spawned child, clears failed promise, and retries cleanly', async () => {
    const dir = await makeTempDir('lx-kokoro-timeout-');
    const homeDir = path.join(dir, 'home');
    const cacheDir = path.join(dir, 'cache');
    const stubPy = path.join(dir, 'flaky_startup_worker.py');
    const attemptFile = path.join(dir, 'attempts.txt');
    const pidLog = path.join(dir, 'pids.txt');

    await fs.writeFile(
      stubPy,
      `import argparse, json, math, os, struct, sys, time, wave

parser = argparse.ArgumentParser()
parser.add_argument("--model", required=True)
parser.add_argument("--voices", required=True)
parser.add_argument("--threads", type=int, default=0)
args = parser.parse_args()

attempt = 0
try:
    with open(${JSON.stringify(attemptFile)}, "r") as f:
        attempt = int(f.read().strip() or "0")
except FileNotFoundError:
    pass
attempt += 1
with open(${JSON.stringify(attemptFile)}, "w") as f:
    f.write(str(attempt))
with open(${JSON.stringify(pidLog)}, "a") as f:
    f.write(f"{attempt}:{os.getpid()}\\n")

if attempt == 1:
    # Hang past startupTimeoutMs without sending ready
    time.sleep(10)
    sys.exit(0)

sys.stdout.write(json.dumps({"ready": True, "voices": ["af_heart"]}) + "\\n")
sys.stdout.flush()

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
    out = req["out"]
    sr = 24000
    n = int((len(text) * 0.06) * sr)
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            val = int(math.sin(2 * math.pi * 320 * i / sr) * 7000)
            frames.extend(struct.pack("<h", val))
        w.writeframes(bytes(frames))
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "out": out, "sampleRate": sr}) + "\\n")
    sys.stdout.flush()
`,
      'utf8'
    );

    const voice = await createVoice({
      engine: 'kokoro',
      homeDir,
      cacheDir,
      workerCommand: ['python3', stubPy],
      skipModelCheck: true,
      startupTimeoutMs: 1200,
    });
    cleanups.push(() => voice.close());

    await assert.rejects(
      () => voice.synthBeat('First call times out during startup.'),
      /timed out/i
    );

    const pidLines1 = (await fs.readFile(pidLog, 'utf8')).trim().split('\n');
    assert.equal(pidLines1.length, 1);
    const firstPid = Number(pidLines1[0].split(':')[1]);
    let firstAlive = true;
    try {
      process.kill(firstPid, 0);
    } catch {
      firstAlive = false;
    }
    assert.equal(firstAlive, false, 'Timed-out Kokoro worker child must be killed');
    assert.deepEqual(voice.getChildPids(), []);

    // Second call must retry (not return cached timeout failure) and succeed
    const res = await voice.synthBeat('Second call starts a fresh worker.');
    assert.ok(res.durationMs > 1000);

    const pidLines2 = (await fs.readFile(pidLog, 'utf8')).trim().split('\n');
    assert.equal(pidLines2.length, 2);
    const secondPid = Number(pidLines2[1].split(':')[1]);
    assert.notEqual(secondPid, firstPid);
    assert.deepEqual(voice.getChildPids(), [secondPid]);

    await voice.close();
    assert.deepEqual(voice.getChildPids(), []);
    let secondAlive = true;
    try {
      process.kill(secondPid, 0);
    } catch {
      secondAlive = false;
    }
    assert.equal(secondAlive, false);
  });

  it('command engine cache key includes hash of LIVE_EXPLAINER_TTS_CMD', async () => {
    const dir = await makeTempDir('lx-cmd-hash-');
    const cacheDir = path.join(dir, 'cache');
    const stubScript = path.join(dir, 'freq_tts.mjs');

    await fs.writeFile(
      stubScript,
      `import fs from 'node:fs/promises';
const freq = Number(process.argv[2]);
const textFile = process.argv[3];
const outFile = process.argv[4];
const text = await fs.readFile(textFile, 'utf8');
const sr = 24000;
const n = Math.round((Math.max(400, text.length * 60) / 1000) * sr);
const buf = Buffer.alloc(44 + n * 2);
buf.write('RIFF', 0, 4, 'ascii');
buf.writeUInt32LE(36 + n * 2, 4);
buf.write('WAVE', 8, 4, 'ascii');
buf.write('fmt ', 12, 4, 'ascii');
buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20);
buf.writeUInt16LE(1, 22);
buf.writeUInt32LE(sr, 24);
buf.writeUInt32LE(sr * 2, 28);
buf.writeUInt16LE(2, 32);
buf.writeUInt16LE(16, 34);
buf.write('data', 36, 4, 'ascii');
buf.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) {
  buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sr) * 7000), 44 + i * 2);
}
await fs.writeFile(outFile, buf);
`,
      'utf8'
    );

    const cmd1 = JSON.stringify([process.execPath, stubScript, '300', '{text_file}', '{out}']);
    const cmd2 = JSON.stringify([process.execPath, stubScript, '450', '{text_file}', '{out}']);
    const text = 'Same narration text across command changes.';

    const v1 = await createVoice({ engine: 'command', cacheDir, cmdEnv: cmd1 });
    const r1 = await v1.synthBeat(text);
    assert.equal(r1.cached, false);
    await v1.close();

    const v2 = await createVoice({ engine: 'command', cacheDir, cmdEnv: cmd2 });
    const r2 = await v2.synthBeat(text);
    assert.equal(r2.cached, false);
    assert.notEqual(r2.wavPath, r1.wavPath);
    await v2.close();
  });

  it('assembleScene leaves 600 ms between sentences unless told otherwise', async () => {
    const beats = [{ wavPath: null, durationMs: 1000 }, { wavPath: null, durationMs: 2000 }];
    const scene = await assembleScene(beats);
    assert.equal(SENTENCE_GAP_MS, 600);
    assert.deepEqual(scene.beats, [
      { startMs: 300, endMs: 1300 },
      { startMs: 1900, endMs: 3900 },
    ]);
    assert.equal(scene.durationMs, 3900 + 500);
    assert.equal((await assembleScene(beats, { gapMs: 0 })).beats[1].startMs, 1300);
  });

  it('buildVoiceAdvice describes active voice and upgrade path without network calls', () => {
    const machine = { platform: 'darwin', arch: 'arm64', release: '25.0.0' };
    const stdSay = buildVoiceAdvice({ engine: 'say', voiceName: 'Samantha', machine });
    assert.match(stdSay, /Samantha/);
    assert.match(stdSay, /Enhanced|Premium/);
    assert.match(stdSay, /Phonon/);
    assert.match(stdSay, /setup-voice --yes/);

    const premSay = buildVoiceAdvice({ engine: 'say', voiceName: 'Ava (Premium)', machine });
    assert.match(premSay, /Ava \(Premium\)/);
    assert.match(premSay, /Premium/);

    const kokoro = buildVoiceAdvice({ engine: 'kokoro', voiceName: 'af_heart', machine });
    assert.match(kokoro, /Kokoro/);
    assert.match(kokoro, /af_heart/);

    const none = buildVoiceAdvice({ engine: 'none', capabilities: null, machine });
    assert.match(none, /none/);
    assert.match(none, /setup-voice --yes/);

    // Without a Phonon build the advice names Kokoro and its own command
    const noBuild = buildVoiceAdvice({
      engine: 'none',
      capabilities: null,
      machine: { platform: 'linux', arch: 'ia32', release: '6.1.0' },
    });
    assert.match(noBuild, /Kokoro/);
    assert.match(noBuild, /setup-voice --voice kokoro --yes/);

    const enhanced = buildVoiceAdvice({ engine: 'say', voiceName: 'Zoe (Enhanced)', capabilities: null });
    assert.match(enhanced, /Zoe \(Enhanced\)/);
    assert.match(enhanced, /Enhanced/);

    const fake = buildVoiceAdvice({ engine: 'fake', voiceName: 'fake', capabilities: null });
    assert.match(fake, /fake/);
  });
});
