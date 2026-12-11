import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createCommandEngine, parseCommandSpec } from './command.mjs';
import { createFakeEngine } from './fake.mjs';
import {
  createKokoroEngine,
  findUv,
  getKokoroStatus,
  setupKokoro,
} from './kokoro.mjs';
import { createNoneEngine } from './none.mjs';
import { createPhononEngine, DEFAULT_PHONON_VOICE, PHONON_VOICES, findPhononProgram, getPhononStatus, setupPhonon } from './phonon.mjs';
import { createSayEngine, listSayVoices } from './say.mjs';
import { speakable } from './speakable.mjs';
import {
  SAMPLE_RATE,
  concatWavs,
  longestPauseMs,
  normalizeLoudness,
  readWav,
  toMono24kPcm16,
  trimSilence,
  writeWav,
} from './wav.mjs';

export { findUv, getKokoroStatus, getPhononStatus, setupKokoro, setupPhonon, speakable };

export const DEFAULT_ENGINE = 'phonon';
export const VOICE_ENGINES = ['auto', 'phonon', 'kokoro', 'say', 'command', 'none', 'fake'];
export const PHONON_SETUP_COMMAND = 'live-explainer setup-voice --yes';
export const KOKORO_SETUP_COMMAND = 'live-explainer setup-voice --voice kokoro --yes';
/** Silence between two sentences of a scene. People leave about this much; less sounds rushed. */
export const SENTENCE_GAP_MS = 600;

const MIN_MS_PER_CHAR = 25;
const MAX_MS_PER_CHAR = 220;
const LONG_PAUSE_MS = 1500;

/**
 * The voice that `setup-voice` installs on this machine: Phonon, or Kokoro where Phonon has no build.
 * @param {{ platform?: string, arch?: string, release?: string }} [machine]
 */
export function getVoiceSetupPlan(machine) {
  return findPhononProgram(machine).program
    ? { engine: 'phonon', label: 'Phonon', command: PHONON_SETUP_COMMAND, sizeLabel: 'about 80 MB' }
    : { engine: 'kokoro', label: 'Kokoro', command: KOKORO_SETUP_COMMAND, sizeLabel: 'about 340 MB' };
}

/** Set up the narrator: `auto` picks the best one this machine can run. */
export function setupVoice({ engine = 'auto', ...opts } = {}) {
  const chosen = engine === 'auto' ? getVoiceSetupPlan(opts.machine).engine : engine;
  return chosen === 'kokoro' ? setupKokoro(opts) : setupPhonon(opts);
}

function createSemaphore(limit) {
  let active = 0;
  const waiters = [];
  return async function withPermit(fn) {
    if (active >= limit) {
      await new Promise((resolve) => waiters.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      if (waiters.length > 0) {
        const next = waiters.shift();
        next();
      }
    }
  };
}

/**
 * Inspect available TTS engines on this machine and determine what `auto` resolves to.
 * @param {{ homeDir?: string, cmdEnv?: string }} [opts]
 */
export async function detectVoiceCapabilities(opts = {}) {
  const commandSpec = parseCommandSpec(opts.cmdEnv ?? process.env.LIVE_EXPLAINER_TTS_CMD);
  const phononStatus = getPhononStatus({ homeDir: opts.homeDir });
  const kokoroStatus = await getKokoroStatus({ homeDir: opts.homeDir });
  const sayStatus = await listSayVoices();

  const engines = {
    command: commandSpec.configured && commandSpec.valid,
    phonon: phononStatus.installed,
    kokoro: kokoroStatus.installed,
    say: sayStatus.available,
    none: true,
    fake: true,
  };

  const autoEngine = ['command', 'phonon', 'kokoro', 'say'].find((name) => engines[name]) ?? 'none';

  return {
    defaultEngine: DEFAULT_ENGINE,
    engines,
    autoEngine,
    command: {
      configured: commandSpec.configured,
      valid: commandSpec.valid,
      ...(commandSpec.error ? { error: commandSpec.error } : {}),
    },
    phonon: {
      supported: phononStatus.supported,
      ...(phononStatus.reason ? { reason: phononStatus.reason } : {}),
      installed: phononStatus.installed,
      setupCommand: PHONON_SETUP_COMMAND,
      dir: phononStatus.dir,
      defaultVoice: DEFAULT_PHONON_VOICE,
      voices: PHONON_VOICES,
    },
    kokoro: {
      installed: kokoroStatus.installed,
      modelsPresent: kokoroStatus.modelsPresent,
      uvAvailable: kokoroStatus.uvAvailable,
      runtime: kokoroStatus.runtime,
      verified: kokoroStatus.verified,
      device: kokoroStatus.device,
      gpu: kokoroStatus.gpu,
      workers: kokoroStatus.workers,
      threadsPerWorker: kokoroStatus.threadsPerWorker,
      packages: kokoroStatus.packages,
      setupCommand: KOKORO_SETUP_COMMAND,
      dir: kokoroStatus.dir,
      files: kokoroStatus.files.map((f) => ({
        name: f.name,
        exists: f.exists,
        sizeBytes: f.sizeBytes,
        sizeApproxLabel: f.sizeApproxLabel,
      })),
    },
    say: {
      available: sayStatus.available,
      defaultVoice: sayStatus.defaultVoice,
      voiceCount: sayStatus.voices.length,
      voices: sayStatus.voices,
    },
  };
}

async function resolveEngineName(requested, opts) {
  if (!VOICE_ENGINES.includes(requested)) {
    const err = new Error(`Unknown voice engine: "${requested}". Valid engines: ${VOICE_ENGINES.join(', ')}.`);
    err.code = 'voice.engine-unavailable';
    throw err;
  }
  if (requested !== 'auto') return { engine: requested, defaultSayVoice: null };

  const cmdSpec = parseCommandSpec(opts.cmdEnv ?? process.env.LIVE_EXPLAINER_TTS_CMD);
  if (cmdSpec.configured) {
    if (!cmdSpec.valid) {
      const err = new Error(cmdSpec.error || 'LIVE_EXPLAINER_TTS_CMD is invalid');
      err.code = 'voice.invalid-command';
      throw err;
    }
    return { engine: 'command', defaultSayVoice: null };
  }

  if (getPhononStatus({ homeDir: opts.homeDir }).installed) return { engine: 'phonon', defaultSayVoice: null };

  const kokoroStatus = await getKokoroStatus({ homeDir: opts.homeDir });
  if (kokoroStatus.installed) return { engine: 'kokoro', defaultSayVoice: null };

  if (process.platform === 'darwin') {
    const sayInfo = await listSayVoices();
    if (sayInfo.available) return { engine: 'say', defaultSayVoice: sayInfo.defaultVoice };
  }

  return { engine: 'none', defaultSayVoice: null };
}

/**
 * Assemble synthesized beat WAVs (or voiceless `none` durations) into one scene timeline and optional WAV file.
 * @param {Array<{ wavPath: string | null, durationMs: number }>} beatWavs
 * @param {{ headMs?: number, gapMs?: number, tailMs?: number, outPath?: string | null, cacheDir?: string | null }} [opts]
 * @returns {Promise<{ wavPath: string | null, durationMs: number, beats: Array<{ startMs: number, endMs: number }> }>}
 */
export async function assembleScene(beatWavs, opts = {}) {
  const {
    headMs = 300,
    gapMs = SENTENCE_GAP_MS,
    tailMs = 500,
    outPath = null,
    cacheDir = null,
  } = opts;

  if (!Array.isArray(beatWavs) || beatWavs.length === 0) {
    return {
      wavPath: null,
      durationMs: headMs + tailMs,
      beats: [],
    };
  }

  const hasNullWav = beatWavs.some((b) => !b || b.wavPath === null || b.wavPath === undefined);
  if (hasNullWav) {
    const beats = [];
    let cursor = headMs;
    for (let i = 0; i < beatWavs.length; i++) {
      if (i > 0) cursor += gapMs;
      const dur = Math.max(0, Math.round(beatWavs[i]?.durationMs ?? 0));
      const startMs = cursor;
      const endMs = startMs + dur;
      beats.push({ startMs, endMs });
      cursor = endMs;
    }
    return {
      wavPath: null,
      durationMs: cursor + tailMs,
      beats,
    };
  }

  let resolvedOutPath = outPath;
  if (!resolvedOutPath) {
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ headMs, gapMs, tailMs, beats: beatWavs.map((b) => b.wavPath) }))
      .digest('hex')
      .slice(0, 16);
    const dir = cacheDir || os.tmpdir();
    resolvedOutPath = path.join(dir, `scene-${hash}.wav`);
  }

  const result = await concatWavs(beatWavs, {
    headMs,
    gapMs,
    tailMs,
    sampleRate: SAMPLE_RATE,
    outPath: resolvedOutPath,
  });

  return {
    wavPath: result.wavPath,
    durationMs: result.durationMs,
    beats: result.segments,
  };
}

/**
 * Create a voice synthesizer instance with caching, concurrency limiting, audio normalization, and duration checks.
 * @param {{
 *   engine?: 'auto'|'command'|'phonon'|'kokoro'|'say'|'none'|'fake',
 *   voiceName?: string,
 *   rate?: number,
 *   cacheDir?: string,
 *   homeDir?: string,
 *   concurrency?: number,
 *   cmdEnv?: string,
 *   workerCommand?: string[],
 *   workerScript?: string,
 *   skipModelCheck?: boolean,
 *   workers?: number,
 *   threads?: number,
 *   startupTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   onResourcesChange?: (res: { pids: number[] }) => void,
 * }} [opts]
 */
export async function createVoice(opts = {}) {
  const requestedEngine = opts.engine || 'auto';
  const { engine: resolvedEngineName, defaultSayVoice } = await resolveEngineName(requestedEngine, opts);

  let backend;
  switch (resolvedEngineName) {
    case 'command':
      backend = createCommandEngine(opts);
      break;
    case 'phonon':
      backend = createPhononEngine(opts);
      break;
    case 'kokoro':
      backend = await createKokoroEngine(opts);
      break;
    case 'say':
      backend = await createSayEngine({
        ...opts,
        voiceName: opts.voiceName || defaultSayVoice || undefined,
      });
      break;
    case 'fake':
      backend = createFakeEngine(opts);
      break;
    case 'none':
    default:
      backend = createNoneEngine(opts);
      break;
  }

  let ownedTempCache = null;
  let cacheDir = opts.cacheDir || null;
  if (!cacheDir && backend.engine !== 'none') {
    ownedTempCache = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-voice-cache-'));
    cacheDir = ownedTempCache;
  }

  // Never throttle below the backend's worker pool, or pool workers would sit idle.
  const backendPool = Number.isInteger(backend.workers) && backend.workers > 0 ? backend.workers : 1;
  const concurrency = backend.maxAtOnce ?? Math.max(1, Number(opts.concurrency) || 3, backendPool);
  const withPermit = createSemaphore(concurrency);
  const inFlightByKey = new Map();

  async function processSynthesizedWav(rawPath, spokenText, cacheWavPath, { strict = false } = {}) {
    const wav = await readWav(rawPath);
    let samples = toMono24kPcm16(wav, SAMPLE_RATE);

    if (backend.engine !== 'fake') {
      samples = trimSilence(samples, SAMPLE_RATE);
    }

    if (samples.length === 0) {
      const err = new Error(`Synthesized audio is empty for text (${[...spokenText].length} chars)`);
      err.code = 'voice.suspicious-duration';
      err.details = { durationMs: 0, charCount: [...spokenText].length, msPerChar: 0 };
      throw err;
    }

    if (backend.engine !== 'fake') {
      samples = normalizeLoudness(samples, { targetRmsDb: -20, peakLimitDb: -1 });
    }

    const durationMs = Math.round((samples.length / SAMPLE_RATE) * 1000);
    const charCount = Math.max(1, [...spokenText].length);
    const msPerChar = durationMs / charCount;

    if (msPerChar < MIN_MS_PER_CHAR || msPerChar > MAX_MS_PER_CHAR) {
      const err = new Error(
        `Suspicious narration audio duration: ${durationMs} ms for ${charCount} chars (${msPerChar.toFixed(1)} ms/char; expected ${MIN_MS_PER_CHAR}–${MAX_MS_PER_CHAR} ms/char)`
      );
      err.code = 'voice.suspicious-duration';
      err.details = { durationMs, charCount, msPerChar };
      throw err;
    }

    // Engines that can give another take get a closer look at the first one: was something skipped,
    // repeated, or left hanging in silence?
    if (strict && backend.usualMsPerChar && charCount >= 40) {
      const { min, max } = backend.usualMsPerChar;
      const pauseMs = longestPauseMs(samples, SAMPLE_RATE);
      if (msPerChar < min || msPerChar > max || pauseMs > LONG_PAUSE_MS) {
        const err = new Error(`Unusual narration: ${msPerChar.toFixed(1)} ms/char, longest pause ${pauseMs} ms`);
        err.code = 'voice.suspicious-duration';
        throw err;
      }
    }

    await writeWav(cacheWavPath, samples, SAMPLE_RATE);
    return { wavPath: cacheWavPath, durationMs };
  }

  async function synthWithRetry(spokenText, cacheWavPath) {
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const workDir = await fs.mkdtemp(path.join(opts.tmpDir || os.tmpdir(), 'lx-synth-'));
      const rawPath = path.join(workDir, 'raw.wav');
      try {
        await backend.synthToRawWav(spokenText, rawPath, { attempt });
        return await processSynthesizedWav(rawPath, spokenText, cacheWavPath, { strict: attempt === 1 });
      } catch (err) {
        lastErr = err;
        if (err.code === 'voice.suspicious-duration' && attempt === 1) {
          continue;
        }
        throw err;
      } finally {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    throw lastErr;
  }

  async function synthBeat(rawText) {
    const { text, warnings } = speakable(rawText);
    const spokenText = backend.prepareText ? backend.prepareText(text) : text;
    if (!spokenText || spokenText.trim().length === 0) {
      const err = new Error('Beat narration text is empty after preparing for speech');
      err.code = 'voice.empty-text';
      throw err;
    }

    if (backend.engine === 'none') {
      const res = await backend.synthBeat(spokenText);
      return { wavPath: null, durationMs: res.durationMs, warnings };
    }

    const cacheKey = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          engine: backend.engine,
          voiceName: backend.voiceName,
          rate: backend.rate,
          ...(backend.version ? { version: backend.version } : {}),
          ...(backend.cmdHash ? { cmdHash: backend.cmdHash } : {}),
          text: spokenText,
        })
      )
      .digest('hex');

    await fs.mkdir(cacheDir, { recursive: true });
    const cacheWavPath = path.join(cacheDir, `${cacheKey}.wav`);

    try {
      const cachedWav = await readWav(cacheWavPath);
      if (cachedWav.samples.length > 0) {
        return {
          wavPath: cacheWavPath,
          durationMs: cachedWav.durationMs,
          warnings,
          cached: true,
        };
      }
    } catch {
      // Cache miss
    }

    if (inFlightByKey.has(cacheKey)) {
      const res = await inFlightByKey.get(cacheKey);
      return { ...res, warnings };
    }

    const job = withPermit(async () => {
      // Re-check cache once permit is acquired
      try {
        const cachedWav = await readWav(cacheWavPath);
        if (cachedWav.samples.length > 0) {
          return {
            wavPath: cacheWavPath,
            durationMs: cachedWav.durationMs,
            cached: true,
          };
        }
      } catch {
        // Proceed with synthesis
      }
      const res = await synthWithRetry(spokenText, cacheWavPath);
      return { ...res, cached: false };
    }).finally(() => {
      inFlightByKey.delete(cacheKey);
    });

    inFlightByKey.set(cacheKey, job);
    const result = await job;
    return { ...result, warnings };
  }

  async function synthBeats(texts) {
    return Promise.all(texts.map((t) => synthBeat(t)));
  }

  async function close() {
    await backend.close();
    if (ownedTempCache) {
      await fs.rm(ownedTempCache, { recursive: true, force: true }).catch(() => {});
      ownedTempCache = null;
    }
  }

  return {
    engine: backend.engine,
    voiceName: backend.voiceName,
    rate: backend.rate,
    synthBeat,
    synthBeats,
    assembleScene: (beatWavs, assembleOpts = {}) =>
      assembleScene(beatWavs, { cacheDir, ...assembleOpts }),
    getChildPids: () => (typeof backend.getChildPids === 'function' ? backend.getChildPids() : []),
    /** Start the engine's workers ahead of the first beat (no-op for engines without workers). */
    warmUp: () =>
      Promise.resolve().then(() =>
        typeof backend.warmUp === 'function' ? backend.warmUp() : undefined
      ),
    close,
  };
}

/**
 * Build a plain-English advisory message naming the active voice and how to get a better one.
 * When a fallback is in use because the default voice is not set up, the advice leads with how to
 * install it. Never triggers downloads or network access.
 * @param {{
 *   engine?: string, voiceName?: string, capabilities?: any,
 *   phononInstalled?: boolean, kokoroInstalled?: boolean,
 *   machine?: { platform?: string, arch?: string, release?: string },
 * }} [opts]
 * @returns {string}
 */
export function buildVoiceAdvice(opts = {}) {
  const capabilities = opts.capabilities || null;
  const engine = opts.engine || capabilities?.autoEngine || 'none';
  const voiceName = opts.voiceName || (engine === 'say' ? capabilities?.say?.defaultVoice : null);
  const phononInstalled = opts.phononInstalled ?? Boolean(capabilities?.phonon?.installed);
  const kokoroInstalled = opts.kokoroInstalled ?? Boolean(capabilities?.kokoro?.installed);
  const plan = getVoiceSetupPlan(opts.machine);
  const ready = phononInstalled ? 'Phonon' : kokoroInstalled ? 'Kokoro' : null;
  const notSetUp = `${plan.label}, the natural-sounding voice for this machine, is not set up yet; "${plan.command}" installs it once (${plan.sizeLabel}).`;
  const switchHint = `${ready} is set up: use "--voice auto" (or "--voice ${ready?.toLowerCase()}") to narrate with it.`;

  switch (engine) {
    case 'phonon':
      return `Using the local Phonon neural voice "${voiceName || DEFAULT_PHONON_VOICE}" — the default narrator.`;
    case 'kokoro': {
      const using = `Using the local Kokoro neural voice "${voiceName || 'af_heart'}".`;
      if (phononInstalled) return `${using} Phonon, the default narrator, sounds more natural: use "--voice auto".`;
      if (plan.engine === 'phonon') {
        return `${using} Phonon, the new default narrator, sounds more natural: "${plan.command}" installs it once (${plan.sizeLabel}).`;
      }
      const gpu = capabilities?.kokoro?.gpu;
      return gpu?.supported && !gpu.ready && gpu.reason === 'not set up'
        ? `${using} This Mac's GPU can narrate several times faster: run "${KOKORO_SETUP_COMMAND}" once more to turn it on.`
        : using;
    }
    case 'command':
      return `Using custom TTS command from LIVE_EXPLAINER_TTS_CMD (voice "${voiceName || 'command'}").`;
    case 'say': {
      const label = voiceName || 'default';
      const premium = /\(Premium\)/i.test(label);
      const enhanced = /\(Enhanced\)/i.test(label);
      const quality = premium ? 'Premium' : enhanced ? 'Enhanced' : 'standard quality';
      if (ready) return `Using macOS voice "${label}" (${quality}). ${switchHint}`;
      const upgrade = premium
        ? ''
        : ` For a better macOS fallback, install ${enhanced ? 'a' : 'an Enhanced or'} Premium voice in macOS System Settings (Accessibility -> Spoken Content).`;
      return `${notSetUp} Until then, falling back to macOS voice "${label}" (${quality}).${upgrade}`;
    }
    case 'fake':
      return `Using the deterministic "fake" test voice (tone audio only). For real narration, use "--voice auto"${ready ? '' : ` after "${plan.command}"`}, or macOS "say".`;
    case 'none':
    default: {
      if (ready) return `Using the "none" silent voice (no audio will be generated). ${switchHint}`;
      const macHint = process.platform === 'darwin' ? ', or use macOS "say" with an Enhanced or Premium voice' : '';
      return `${notSetUp} Until then, falling back to the "none" silent voice (no audio will be generated). Other options: configure LIVE_EXPLAINER_TTS_CMD${macHint}.`;
    }
  }
}
