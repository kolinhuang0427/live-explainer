import fs from 'node:fs/promises';
import path from 'node:path';

export const SAMPLE_RATE = 24000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;
let tmpSeq = 0;

/**
 * Create a silent PCM16 mono buffer for the requested duration.
 * @param {number} durationMs
 * @param {number} [sampleRate=24000]
 * @returns {Int16Array}
 */
export function createSilence(durationMs, sampleRate = SAMPLE_RATE) {
  const count = Math.max(0, Math.round((durationMs / 1000) * sampleRate));
  return new Int16Array(count);
}

/**
 * Parse a RIFF/WAVE file or buffer into PCM16 samples and metadata.
 * Walks RIFF chunks cleanly so extra metadata chunks (e.g. FLLR, JUNK, LIST) are skipped.
 * @param {string | Buffer | Uint8Array} input
 * @returns {Promise<{ sampleRate: number, numChannels: number, bitsPerSample: number, audioFormat: number, samples: Int16Array, durationMs: number }>}
 */
export async function readWav(input) {
  const buf = typeof input === 'string'
    ? await fs.readFile(input)
    : Buffer.isBuffer(input)
      ? input
      : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

  if (buf.length < 12) {
    throw new Error('Invalid WAV: buffer too short');
  }
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV: missing RIFF/WAVE header');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataBuf = null;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(buf.length, chunkStart + chunkSize);

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || chunkEnd < chunkStart + 16) {
        throw new Error('Invalid WAV: truncated fmt chunk');
      }
      audioFormat = buf.readUInt16LE(chunkStart);
      numChannels = buf.readUInt16LE(chunkStart + 2);
      sampleRate = buf.readUInt32LE(chunkStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
      if (audioFormat === 0xFFFE && chunkSize >= 40 && chunkEnd >= chunkStart + 26) {
        audioFormat = buf.readUInt16LE(chunkStart + 24);
      }
    } else if (chunkId === 'data') {
      dataBuf = buf.subarray(chunkStart, chunkEnd);
    }

    // RIFF chunks are padded to even byte boundaries
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (!sampleRate || !numChannels || !bitsPerSample) {
    throw new Error('Invalid WAV: missing fmt chunk');
  }
  if (!dataBuf) {
    return {
      sampleRate,
      numChannels,
      bitsPerSample,
      audioFormat,
      samples: new Int16Array(0),
      durationMs: 0,
    };
  }

  const samples = decodePcmToInt16(dataBuf, audioFormat, bitsPerSample);
  const frames = Math.floor(samples.length / numChannels);
  const durationMs = Math.round((frames / sampleRate) * 1000);

  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    audioFormat,
    samples,
    durationMs,
  };
}

function decodePcmToInt16(dataBuf, audioFormat, bitsPerSample) {
  if (audioFormat === 1 && bitsPerSample === 16) {
    const count = Math.floor(dataBuf.length / 2);
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = dataBuf.readInt16LE(i * 2);
    }
    return out;
  }

  if (audioFormat === 1 && bitsPerSample === 8) {
    const out = new Int16Array(dataBuf.length);
    for (let i = 0; i < dataBuf.length; i++) {
      out[i] = (dataBuf.readUInt8(i) - 128) << 8;
    }
    return out;
  }

  if (audioFormat === 1 && bitsPerSample === 24) {
    const count = Math.floor(dataBuf.length / 3);
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      const b0 = dataBuf[i * 3];
      const b1 = dataBuf[i * 3 + 1];
      const b2 = dataBuf[i * 3 + 2];
      let val = (b2 << 16) | (b1 << 8) | b0;
      if (val & 0x800000) val |= ~0xffffff;
      out[i] = val >> 8;
    }
    return out;
  }

  if (audioFormat === 1 && bitsPerSample === 32) {
    const count = Math.floor(dataBuf.length / 4);
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = dataBuf.readInt32LE(i * 4) >> 16;
    }
    return out;
  }

  if (audioFormat === 3 && bitsPerSample === 32) {
    const count = Math.floor(dataBuf.length / 4);
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      const f = Math.max(-1, Math.min(1, dataBuf.readFloatLE(i * 4)));
      out[i] = Math.round(f * 32767);
    }
    return out;
  }

  throw new Error(`Unsupported WAV format: audioFormat=${audioFormat}, bitsPerSample=${bitsPerSample}`);
}

/**
 * Convert decoded WAV data to mono 24 kHz PCM16.
 * @param {{ sampleRate: number, numChannels: number, samples: Int16Array }} wav
 * @param {number} [targetRate=24000]
 * @returns {Int16Array}
 */
export function toMono24kPcm16(wav, targetRate = SAMPLE_RATE) {
  const { sampleRate, numChannels, samples } = wav;
  if (samples.length === 0) return new Int16Array(0);

  let mono;
  if (numChannels === 1) {
    mono = samples;
  } else {
    const frames = Math.floor(samples.length / numChannels);
    mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += samples[i * numChannels + ch];
      }
      mono[i] = Math.round(sum / numChannels);
    }
  }

  if (sampleRate === targetRate) {
    return mono;
  }

  return resampleMono(mono, sampleRate, targetRate);
}

/**
 * Linear interpolation resampler for mono PCM16 audio.
 * @param {Int16Array} samples
 * @param {number} fromRate
 * @param {number} [toRate=24000]
 * @returns {Int16Array}
 */
export function resampleMono(samples, fromRate, toRate = SAMPLE_RATE) {
  if (fromRate === toRate || samples.length === 0) {
    return new Int16Array(samples);
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(samples.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const val = samples[idx0] * (1 - frac) + samples[idx1] * frac;
    out[i] = Math.round(Math.max(-32768, Math.min(32767, val)));
  }
  return out;
}

/**
 * Encode mono PCM16 samples as a RIFF/WAVE Buffer.
 * @param {Int16Array} samples
 * @param {number} [sampleRate=24000]
 * @returns {Buffer}
 */
export function encodeWavBuffer(samples, sampleRate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }

  return buf;
}

/**
 * Atomically write mono PCM16 samples to a WAV file.
 * @param {string} filePath
 * @param {Int16Array} samples
 * @param {number} [sampleRate=24000]
 * @returns {Promise<void>}
 */
export async function writeWav(filePath, samples, sampleRate = SAMPLE_RATE) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const buf = encodeWavBuffer(samples, sampleRate);
  const tmpPath = `${filePath}.tmp-${process.pid}-${++tmpSeq}`;
  await fs.writeFile(tmpPath, buf);
  await fs.rename(tmpPath, filePath);
}

/**
 * Trim leading and trailing silence below thresholdDb.
 * Aligns output length to a 1 ms boundary (24 samples at 24 kHz) so timing is exact.
 * @param {Int16Array} samples
 * @param {number} [sampleRate=24000]
 * @param {{ thresholdDb?: number, padMs?: number, alignMs?: boolean }} [opts]
 * @returns {Int16Array}
 */
export function trimSilence(samples, sampleRate = SAMPLE_RATE, opts = {}) {
  const { thresholdDb = -45, padMs = 15, alignMs = true } = opts;
  if (samples.length === 0) return new Int16Array(0);

  const threshold = Math.pow(10, thresholdDb / 20) * 32767;
  let first = -1;
  let last = -1;

  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > threshold) {
      first = i;
      break;
    }
  }
  if (first === -1) {
    return new Int16Array(0);
  }

  for (let i = samples.length - 1; i >= first; i--) {
    if (Math.abs(samples[i]) > threshold) {
      last = i;
      break;
    }
  }

  const padSamples = Math.max(0, Math.round((padMs / 1000) * sampleRate));
  const start = Math.max(0, first - padSamples);
  const end = Math.min(samples.length, last + 1 + padSamples);
  const sliced = samples.subarray(start, end);

  if (alignMs && sampleRate === SAMPLE_RATE) {
    const rem = sliced.length % SAMPLES_PER_MS;
    if (rem !== 0) {
      const paddedLen = sliced.length + (SAMPLES_PER_MS - rem);
      const aligned = new Int16Array(paddedLen);
      aligned.set(sliced, 0);
      return aligned;
    }
  }

  return new Int16Array(sliced);
}

/**
 * Longest stretch in milliseconds that stays below thresholdDb, measured in 10 ms steps.
 * @param {Int16Array} samples
 */
export function longestPauseMs(samples, sampleRate = SAMPLE_RATE, thresholdDb = -45) {
  const threshold = Math.pow(10, thresholdDb / 20) * 32767;
  const step = Math.round(sampleRate / 100);
  let longest = 0;
  let current = 0;
  for (let i = 0; i < samples.length; i += step) {
    const quiet = samples.subarray(i, i + step).every((s) => Math.abs(s) <= threshold);
    current = quiet ? current + 10 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

/**
 * Normalize RMS loudness toward targetRmsDb (-20 dBFS) with soft peak limiting at peakLimitDb (-1 dBFS).
 * @param {Int16Array} samples
 * @param {{ targetRmsDb?: number, peakLimitDb?: number }} [opts]
 * @returns {Int16Array}
 */
export function normalizeLoudness(samples, opts = {}) {
  const { targetRmsDb = -20, peakLimitDb = -1 } = opts;
  if (samples.length === 0) return new Int16Array(0);

  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const f = samples[i] / 32768;
    sumSq += f * f;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms === 0) {
    return new Int16Array(samples);
  }

  const targetRms = Math.pow(10, targetRmsDb / 20);
  const peakLimit = Math.pow(10, peakLimitDb / 20);
  const knee = peakLimit * 0.8;
  const gain = targetRms / rms;

  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let val = (samples[i] / 32768) * gain;
    const absVal = Math.abs(val);
    if (absVal > knee) {
      const sign = val < 0 ? -1 : 1;
      const limited = knee + (peakLimit - knee) * Math.tanh((absVal - knee) / (peakLimit - knee));
      val = sign * Math.min(peakLimit, limited);
    }
    out[i] = Math.round(Math.max(-32768, Math.min(32767, val * 32767)));
  }

  return out;
}

/**
 * Concatenate WAV inputs with optional head, inter-item gap, and tail silence.
 * @param {Array<string | { wavPath?: string, samples?: Int16Array }>} inputs
 * @param {{ headMs?: number, gapMs?: number, tailMs?: number, sampleRate?: number, outPath?: string }} [opts]
 * @returns {Promise<{ samples: Int16Array, durationMs: number, wavPath: string | null, segments: Array<{ startMs: number, endMs: number }> }>}
 */
export async function concatWavs(inputs, opts = {}) {
  const {
    headMs = 0,
    gapMs = 0,
    tailMs = 0,
    sampleRate = SAMPLE_RATE,
    outPath = null,
  } = opts;

  const loaded = [];
  for (const item of inputs) {
    if (typeof item === 'string') {
      const wav = await readWav(item);
      loaded.push(toMono24kPcm16(wav, sampleRate));
    } else if (item?.samples) {
      loaded.push(new Int16Array(item.samples));
    } else if (item?.wavPath) {
      const wav = await readWav(item.wavPath);
      loaded.push(toMono24kPcm16(wav, sampleRate));
    } else {
      throw new Error('concatWavs: each input must be a wavPath string, { wavPath }, or { samples }');
    }
  }

  const head = createSilence(headMs, sampleRate);
  const gap = createSilence(gapMs, sampleRate);
  const tail = createSilence(tailMs, sampleRate);

  let totalSamples = head.length + tail.length;
  for (let i = 0; i < loaded.length; i++) {
    totalSamples += loaded[i].length;
    if (i > 0) totalSamples += gap.length;
  }

  const combined = new Int16Array(totalSamples);
  const segments = [];
  let cursor = head.length;

  for (let i = 0; i < loaded.length; i++) {
    if (i > 0) {
      cursor += gap.length;
    }
    const seg = loaded[i];
    combined.set(seg, cursor);
    const startMs = Math.round((cursor / sampleRate) * 1000);
    const endMs = Math.round(((cursor + seg.length) / sampleRate) * 1000);
    segments.push({ startMs, endMs });
    cursor += seg.length;
  }

  const durationMs = Math.round((combined.length / sampleRate) * 1000);
  if (outPath) {
    await writeWav(outPath, combined, sampleRate);
  }

  return {
    samples: combined,
    durationMs,
    wavPath: outPath,
    segments,
  };
}

/**
 * Join scene audio entries for export, inserting silence for voiceless scenes
 * and keeping exact duration alignment per scene.
 * @param {Array<{ wavPath: string | null, durationMs: number }>} items
 * @param {string} outPath
 * @param {{ sampleRate?: number }} [opts]
 * @returns {Promise<{ wavPath: string, durationMs: number, sampleRate: number, totalSamples: number }>}
 */
export async function joinSceneAudio(items, outPath, opts = {}) {
  const { sampleRate = SAMPLE_RATE } = opts;
  const chunks = [];
  let totalSamples = 0;

  for (const item of items) {
    const targetSamples = Math.max(0, Math.round((item.durationMs / 1000) * sampleRate));
    let chunk;
    if (item.wavPath) {
      const wav = await readWav(item.wavPath);
      const mono = toMono24kPcm16(wav, sampleRate);
      if (targetSamples > 0 && mono.length !== targetSamples) {
        chunk = new Int16Array(targetSamples);
        chunk.set(mono.subarray(0, Math.min(mono.length, targetSamples)), 0);
      } else {
        chunk = mono;
      }
    } else {
      chunk = new Int16Array(targetSamples);
    }
    chunks.push(chunk);
    totalSamples += chunk.length;
  }

  const combined = new Int16Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  await writeWav(outPath, combined, sampleRate);
  return {
    wavPath: outPath,
    durationMs: Math.round((combined.length / sampleRate) * 1000),
    sampleRate,
    totalSamples: combined.length,
  };
}
