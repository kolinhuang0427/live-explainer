import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { assembleScene } from '../plugin/lib/voice/index.mjs';
import {
  SAMPLE_RATE,
  concatWavs,
  createSilence,
  encodeWavBuffer,
  joinSceneAudio,
  longestPauseMs,
  normalizeLoudness,
  readWav,
  toMono24kPcm16,
  trimSilence,
  writeWav,
} from '../plugin/lib/voice/wav.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-voice-wav-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSine(durationMs, freq = 300, amplitude = 8000, sampleRate = SAMPLE_RATE) {
  const count = Math.round((durationMs / 1000) * sampleRate);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude);
  }
  return samples;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('voice/wav', () => {
  it('round-trips mono 24 kHz PCM16 WAV via writeWav and readWav', async () => {
    const dir = await makeTempDir();
    const wavPath = path.join(dir, 'tone.wav');
    const samples = makeSine(250, 440, 10000);
    await writeWav(wavPath, samples, SAMPLE_RATE);

    const parsed = await readWav(wavPath);
    assert.equal(parsed.sampleRate, 24000);
    assert.equal(parsed.numChannels, 1);
    assert.equal(parsed.bitsPerSample, 16);
    assert.equal(parsed.durationMs, 250);
    assert.equal(parsed.samples.length, samples.length);
    assert.deepEqual(parsed.samples, samples);
  });

  it('parses WAV files containing extra chunks (e.g. FLLR) before data', async () => {
    const samples = makeSine(100, 300, 6000);
    const base = encodeWavBuffer(samples, SAMPLE_RATE);
    // Insert an 8-byte FLLR chunk between fmt (ends at 36) and data (starts at 36)
    const fllr = Buffer.alloc(16);
    fllr.write('FLLR', 0, 4, 'ascii');
    fllr.writeUInt32LE(8, 4);
    const patched = Buffer.concat([base.subarray(0, 36), fllr, base.subarray(36)]);
    patched.writeUInt32LE(patched.length - 8, 4);

    const parsed = await readWav(patched);
    assert.equal(parsed.durationMs, 100);
    assert.deepEqual(parsed.samples, samples);
  });

  it('downmixes stereo 48 kHz WAV to mono 24 kHz PCM16', () => {
    const frames = 4800; // 100 ms at 48 kHz
    const stereo = new Int16Array(frames * 2);
    for (let i = 0; i < frames; i++) {
      const val = Math.round(Math.sin((2 * Math.PI * 300 * i) / 48000) * 12000);
      stereo[i * 2] = val;
      stereo[i * 2 + 1] = val;
    }
    const mono24k = toMono24kPcm16({ sampleRate: 48000, numChannels: 2, samples: stereo });
    assert.equal(mono24k.length, 2400); // 100 ms at 24 kHz
  });

  it('trims leading and trailing silence and returns empty for pure silence', () => {
    const lead = createSilence(300);
    const tone = makeSine(200, 330, 8000);
    const trail = createSilence(400);
    const combined = new Int16Array(lead.length + tone.length + trail.length);
    combined.set(lead, 0);
    combined.set(tone, lead.length);
    combined.set(trail, lead.length + tone.length);

    const trimmed = trimSilence(combined, SAMPLE_RATE, { padMs: 10 });
    const trimmedMs = Math.round((trimmed.length / SAMPLE_RATE) * 1000);
    assert.ok(trimmedMs >= 200 && trimmedMs <= 230, `Expected ~220ms, got ${trimmedMs}ms`);
    assert.equal(trimmed.length % 24, 0);

    const pureSilence = createSilence(200);
    assert.equal(trimSilence(pureSilence).length, 0);
  });

  it('longestPauseMs measures the longest quiet stretch in 10 ms steps, inside or at the ends', () => {
    const join = (...parts) => {
      const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    };
    const tone = (ms) => makeSine(ms);
    const quiet = (ms) => createSilence(ms);

    assert.equal(longestPauseMs(new Int16Array(0)), 0);
    assert.equal(longestPauseMs(tone(1000)), 0);
    assert.equal(longestPauseMs(quiet(1000)), 1000);
    assert.equal(longestPauseMs(join(tone(500), quiet(700), tone(500))), 700);
    // Two pauses: the longer one wins, not their sum
    assert.equal(longestPauseMs(join(tone(300), quiet(400), tone(300), quiet(900), tone(300))), 900);
    // Silence at either end counts
    assert.equal(longestPauseMs(join(quiet(250), tone(500))), 250);
    assert.equal(longestPauseMs(join(tone(500), quiet(1500))), 1500);
    // A short blip inside a long gap splits it
    assert.equal(longestPauseMs(join(quiet(600), tone(20), quiet(400), tone(300))), 600);
  });

  it('longestPauseMs treats samples below the threshold as quiet and honours a custom threshold', () => {
    // -45 dBFS is about 184 out of 32767
    const hum = (amplitude, ms) => makeSine(ms, 200, amplitude);
    const withHum = (amplitude) => {
      const out = new Int16Array(SAMPLE_RATE * 2);
      out.set(makeSine(500), 0);
      out.set(hum(amplitude, 1000), makeSine(500).length);
      out.set(makeSine(500), makeSine(500).length + hum(amplitude, 1000).length);
      return out;
    };
    assert.equal(longestPauseMs(withHum(100)), 1000, 'a faint hum is a pause');
    assert.equal(longestPauseMs(withHum(500)), 0, 'audible background is not');
    assert.equal(longestPauseMs(withHum(500), SAMPLE_RATE, -20), 1000, 'a looser threshold makes it quiet');
  });

  it('normalizes RMS loudness to ~ -20 dBFS and limits peaks to <= -1 dBFS', () => {
    // Very quiet sine wave
    const quiet = makeSine(300, 440, 200);
    const norm = normalizeLoudness(quiet, { targetRmsDb: -20, peakLimitDb: -1 });
    let sumSq = 0;
    let peak = 0;
    for (const s of norm) {
      const f = s / 32768;
      sumSq += f * f;
      peak = Math.max(peak, Math.abs(f));
    }
    const rmsDb = 20 * Math.log10(Math.sqrt(sumSq / norm.length));
    const peakDb = 20 * Math.log10(peak);
    assert.ok(Math.abs(rmsDb - -20) < 0.8, `Expected ~ -20 dBFS RMS, got ${rmsDb.toFixed(2)}`);
    assert.ok(peakDb <= -1.0 + 0.05, `Expected peak <= -1 dBFS, got ${peakDb.toFixed(2)}`);

    // Spiky signal with loud transient and quiet tail
    const spiky = new Int16Array(24000);
    spiky[100] = 32000;
    for (let i = 200; i < 24000; i++) {
      spiky[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / 24000) * 500);
    }
    const normSpiky = normalizeLoudness(spiky, { targetRmsDb: -20, peakLimitDb: -1 });
    let spikyPeak = 0;
    for (const s of normSpiky) {
      spikyPeak = Math.max(spikyPeak, Math.abs(s) / 32767);
    }
    const spikyPeakDb = 20 * Math.log10(spikyPeak);
    assert.ok(spikyPeakDb <= -0.95, `Expected limited peak <= -1 dBFS, got ${spikyPeakDb.toFixed(2)}`);
  });

  it('concatWavs and assembleScene compute exact beat timing sums', async () => {
    const dir = await makeTempDir();
    const b1 = path.join(dir, 'b1.wav');
    const b2 = path.join(dir, 'b2.wav');
    const b3 = path.join(dir, 'b3.wav');
    await writeWav(b1, makeSine(500), SAMPLE_RATE);
    await writeWav(b2, makeSine(750), SAMPLE_RATE);
    await writeWav(b3, makeSine(400), SAMPLE_RATE);

    const sceneOut = path.join(dir, 'scene.wav');
    const assembled = await assembleScene(
      [
        { wavPath: b1, durationMs: 500 },
        { wavPath: b2, durationMs: 750 },
        { wavPath: b3, durationMs: 400 },
      ],
      { headMs: 300, gapMs: 220, tailMs: 500, outPath: sceneOut }
    );

    assert.equal(assembled.wavPath, sceneOut);
    assert.deepEqual(assembled.beats, [
      { startMs: 300, endMs: 800 },
      { startMs: 1020, endMs: 1770 },
      { startMs: 1990, endMs: 2390 },
    ]);
    assert.equal(assembled.durationMs, 300 + 500 + 220 + 750 + 220 + 400 + 500);

    const wav = await readWav(sceneOut);
    assert.equal(wav.durationMs, assembled.durationMs);
  });

  it('assembleScene handles voiceless (none) beats without writing a file', async () => {
    const assembled = await assembleScene(
      [
        { wavPath: null, durationMs: 1520 },
        { wavPath: null, durationMs: 1900 },
      ],
      { headMs: 300, gapMs: 220, tailMs: 500 }
    );
    assert.equal(assembled.wavPath, null);
    assert.deepEqual(assembled.beats, [
      { startMs: 300, endMs: 1820 },
      { startMs: 2040, endMs: 3940 },
    ]);
    assert.equal(assembled.durationMs, 4440);
  });

  it('joinSceneAudio joins scene WAVs and inserts silence for voiceless scenes', async () => {
    const dir = await makeTempDir();
    const s1 = path.join(dir, 's1.wav');
    const s3 = path.join(dir, 's3.wav');
    await writeWav(s1, makeSine(400), SAMPLE_RATE);
    await writeWav(s3, makeSine(600), SAMPLE_RATE);

    const joinedOut = path.join(dir, 'joined.wav');
    const res = await joinSceneAudio(
      [
        { wavPath: s1, durationMs: 400 },
        { wavPath: null, durationMs: 500 },
        { wavPath: s3, durationMs: 600 },
      ],
      joinedOut
    );

    assert.equal(res.durationMs, 1500);
    const parsed = await readWav(joinedOut);
    assert.equal(parsed.durationMs, 1500);
    // Middle 500 ms (samples 9600..21600) must be silent
    const midSlice = parsed.samples.subarray(400 * 24 + 10, 900 * 24 - 10);
    assert.ok(midSlice.every((s) => s === 0), 'Expected silence in middle scene');
  });

  it('concatWavs preserves segments when called directly', async () => {
    const res = await concatWavs(
      [{ samples: makeSine(100) }, { samples: makeSine(150) }],
      { headMs: 50, gapMs: 25, tailMs: 75 }
    );
    assert.equal(res.wavPath, null);
    assert.equal(res.durationMs, 400);
    assert.deepEqual(res.segments, [
      { startMs: 50, endMs: 150 },
      { startMs: 175, endMs: 325 },
    ]);
  });
});
