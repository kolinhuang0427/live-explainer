/**
 * Stage 4: Voice synthesis, scene audio assembly, and pacing checks (`voice.*`, `pacing.*`).
 */

import { SENTENCE_GAP_MS, assembleScene as defaultAssembleScene } from '../voice/index.mjs';
import { ptr } from './schema.mjs';

export const SYNTH_CONCURRENCY = 3;
export const HEAD_MS = 300;
export const GAP_MS = SENTENCE_GAP_MS;
export const TAIL_MS = 500;
export const MIN_SCENE_DURATION_MS = 2500;
export const MAX_SCENE_DURATION_MS = 45000;
export const WARN_BEAT_DURATION_MS = 16000;

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workers = [];
  const count = Math.min(limit, items.length);
  for (let i = 0; i < count; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

export async function runVoiceAndPacing(spec, voice, { outPath } = {}) {
  const errors = [];
  const warnings = [];

  if (!voice || typeof voice.synthBeat !== 'function') {
    errors.push({
      code: 'voice.synthesis-failed',
      path: '/beats',
      message: 'Voice synthesizer is not configured.',
      hint: 'Pass a valid voice instance to createGate({ voice }).',
    });
    return { errors, warnings, timing: null, wavPath: null };
  }

  const beatResults = await mapWithConcurrency(spec.beats, SYNTH_CONCURRENCY, async (beat, i) => {
    try {
      const res = await voice.synthBeat(beat.say);
      if (Array.isArray(res?.warnings)) {
        for (const w of res.warnings) {
          warnings.push({
            code: w.code || 'voice.speakable',
            path: ptr('/beats', i, 'say'),
            message: w.message || `Speakable warning on beat ${i}.`,
            hint: w.hint || 'Rewrite the narration to avoid hard-to-pronounce tokens.',
          });
        }
      }
      return { ok: true, res };
    } catch (err) {
      return { ok: false, err, index: i };
    }
  });

  for (let i = 0; i < beatResults.length; i++) {
    const item = beatResults[i];
    if (!item.ok) {
      const code = typeof item.err?.code === 'string' && item.err.code.startsWith('voice.')
        ? item.err.code
        : 'voice.synthesis-failed';
      errors.push({
        code,
        path: ptr('/beats', i, 'say'),
        message: item.err?.message || `Voice synthesis failed on beat ${i}.`,
        hint: code === 'voice.suspicious-duration'
          ? 'Rewrite this beat narration into clear spoken words of normal length.'
          : 'Check TTS engine availability with `live-explainer doctor` or try another voice engine.',
      });
    }
  }

  if (errors.length > 0) {
    return { errors, warnings, timing: null, wavPath: null };
  }

  const beatWavs = beatResults.map((r) => ({
    wavPath: r.res.wavPath ?? null,
    durationMs: r.res.durationMs,
  }));

  let assembled;
  try {
    const assembleScene = voice.assembleScene?.bind(voice) ?? defaultAssembleScene;
    assembled = await assembleScene(beatWavs, {
      headMs: HEAD_MS,
      gapMs: GAP_MS,
      tailMs: TAIL_MS,
      outPath,
    });
  } catch (err) {
    errors.push({
      code: typeof err?.code === 'string' && err.code.startsWith('voice.') ? err.code : 'voice.synthesis-failed',
      path: '/beats',
      message: `Failed to assemble scene audio: ${err?.message || String(err)}`,
      hint: 'Check audio directory permissions and voice engine state.',
    });
    return { errors, warnings, timing: null, wavPath: null };
  }

  const durationMs = assembled.durationMs;
  if (durationMs > MAX_SCENE_DURATION_MS) {
    errors.push({
      code: 'pacing.too-long',
      path: '/beats',
      message: `Scene duration is ${(durationMs / 1000).toFixed(1)}s (${durationMs} ms), maximum is 45.0s (${MAX_SCENE_DURATION_MS} ms).`,
      hint: 'Split this scene into two shorter scenes or trim beat narration.',
    });
  } else if (durationMs < MIN_SCENE_DURATION_MS) {
    errors.push({
      code: 'pacing.too-short',
      path: '/beats',
      message: `Scene duration is ${(durationMs / 1000).toFixed(2)}s (${durationMs} ms), minimum is 2.5s (${MIN_SCENE_DURATION_MS} ms).`,
      hint: 'Add more spoken narration so the scene lasts at least 2.5 seconds.',
    });
  }

  for (let i = 0; i < assembled.beats.length; i++) {
    const b = assembled.beats[i];
    const beatMs = b.endMs - b.startMs;
    if (beatMs > WARN_BEAT_DURATION_MS) {
      warnings.push({
        code: 'pacing.beat-too-long',
        path: ptr('/beats', i, 'say'),
        message: `Beat ${i} lasts ${(beatMs / 1000).toFixed(1)}s (${beatMs} ms), recommended maximum is 16.0s (${WARN_BEAT_DURATION_MS} ms).`,
        hint: 'Consider splitting this beat into two shorter beats.',
      });
    }
  }

  const timing = {
    durationMs,
    beats: assembled.beats.map((b, i) => ({
      startMs: b.startMs,
      endMs: b.endMs,
      caption: spec.beats[i].say,
    })),
  };

  return {
    errors,
    warnings,
    timing,
    wavPath: assembled.wavPath ?? null,
  };
}
