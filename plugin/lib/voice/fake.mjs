import crypto from 'node:crypto';
import { SAMPLE_RATE, normalizeLoudness, writeWav } from './wav.mjs';

/**
 * Deterministic test TTS engine ("fake"): generates a quiet sine tone at 55 ms per character.
 */
export function createFakeEngine({ voiceName = 'fake', rate = 185 } = {}) {
  return {
    engine: 'fake',
    voiceName,
    rate,
    async synthToRawWav(text, outPath) {
      const chars = Math.max(1, [...text].length);
      const durationMs = chars * 55;
      const totalSamples = Math.round((durationMs / 1000) * SAMPLE_RATE);

      const digest = crypto.createHash('sha256').update(text).digest();
      const freq = 220 + (digest[0] % 180); // 220..399 Hz deterministic pitch
      const samples = new Int16Array(totalSamples);

      // Gentle amplitude (~ -20 dBFS RMS) with a short 2 ms edge ramp starting above silence threshold
      const amp = 4600;
      const rampSamples = Math.min(48, Math.floor(totalSamples / 4));
      for (let i = 0; i < totalSamples; i++) {
        let env = 1;
        if (i < rampSamples) {
          env = 0.25 + 0.75 * (i / rampSamples);
        } else if (i >= totalSamples - rampSamples) {
          env = 0.25 + 0.75 * ((totalSamples - 1 - i) / rampSamples);
        }
        const phase = (2 * Math.PI * freq * i) / SAMPLE_RATE;
        samples[i] = Math.round(Math.sin(phase) * amp * env);
      }

      const normalized = normalizeLoudness(samples);
      await writeWav(outPath, normalized, SAMPLE_RATE);
      return outPath;
    },
    getChildPids() {
      return [];
    },
    async close() {},
  };
}
