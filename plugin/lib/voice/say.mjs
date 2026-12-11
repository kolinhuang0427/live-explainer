import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

const NOVELTY_VOICES = new Set([
  'Albert',
  'Bad News',
  'Bahh',
  'Bells',
  'Boing',
  'Bubbles',
  'Cellos',
  'Fred',
  'Good News',
  'Jester',
  'Junior',
  'Organ',
  'Ralph',
  'Superstar',
  'Trinoids',
  'Whisper',
  'Wobble',
  'Zarvox',
]);

/**
 * Parse `say -v '?'` stdout lines into `{ name, locale, tier }`.
 * @param {string} output
 * @returns {Array<{ name: string, locale: string, tier: 'premium' | 'enhanced' | 'standard' }>}
 */
export function parseSayVoices(output) {
  if (typeof output !== 'string' || !output.trim()) return [];
  const voices = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const match = line.match(/^(.*?)\s+([a-z]{2,3}_[A-Z]{2}(?:-[A-Za-z0-9]+)?)\s+#/);
    if (!match) continue;
    const name = match[1].trim();
    const locale = match[2].trim();
    let tier = 'standard';
    if (/\(Premium\)/i.test(name)) {
      tier = 'premium';
    } else if (/\(Enhanced\)/i.test(name)) {
      tier = 'enhanced';
    }
    voices.push({ name, locale, tier });
  }
  return voices;
}

/**
 * Pick the preferred macOS `say` voice:
 * 1. English (Premium) voices (preferring Samantha / Daniel)
 * 2. English (Enhanced) voices (preferring Samantha / Daniel)
 * 3. Samantha
 * 4. Daniel
 * 5. First non-novelty English voice, then first English voice, then first voice overall.
 * @param {Array<{ name: string, locale: string, tier: string }>} voices
 * @returns {string | null}
 */
export function pickDefaultSayVoice(voices) {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const isEn = (v) => v.locale.startsWith('en_');
  const enVoices = voices.filter(isEn);
  const pool = enVoices.length > 0 ? enVoices : voices;

  const pickTier = (tier) => {
    const matches = pool.filter((v) => v.tier === tier);
    if (matches.length === 0) return null;
    const sam = matches.find((v) => /^Samantha\b/i.test(v.name));
    if (sam) return sam.name;
    const dan = matches.find((v) => /^Daniel\b/i.test(v.name));
    if (dan) return dan.name;
    return matches[0].name;
  };

  const premium = pickTier('premium');
  if (premium) return premium;

  const enhanced = pickTier('enhanced');
  if (enhanced) return enhanced;

  const samantha = pool.find((v) => v.name === 'Samantha');
  if (samantha) return samantha.name;

  const daniel = pool.find((v) => v.name === 'Daniel');
  if (daniel) return daniel.name;

  const nonNovelty = pool.find((v) => !NOVELTY_VOICES.has(v.name));
  if (nonNovelty) return nonNovelty.name;

  return pool[0].name;
}

/**
 * List installed macOS `say` voices.
 * @returns {Promise<{ available: boolean, voices: Array<{ name: string, locale: string, tier: string }>, defaultVoice: string | null }>}
 */
export async function listSayVoices() {
  if (process.platform !== 'darwin') {
    return { available: false, voices: [], defaultVoice: null };
  }
  try {
    const { stdout } = await execFile('say', ['-v', '?'], { timeout: 30000 });
    const voices = parseSayVoices(stdout);
    const defaultVoice = pickDefaultSayVoice(voices);
    return { available: voices.length > 0, voices, defaultVoice };
  } catch {
    return { available: false, voices: [], defaultVoice: null };
  }
}

/**
 * Create the macOS `say` TTS engine.
 * @param {{ voiceName?: string, rate?: number }} [opts]
 */
export async function createSayEngine(opts = {}) {
  if (process.platform !== 'darwin') {
    const err = new Error('macOS "say" TTS engine is only available on darwin');
    err.code = 'voice.engine-unavailable';
    throw err;
  }

  const rate = Number.isFinite(Number(opts.rate)) && Number(opts.rate) > 0 ? Number(opts.rate) : 185;
  let resolvedVoice = opts.voiceName || null;

  if (!resolvedVoice) {
    const info = await listSayVoices();
    if (!info.available || !info.defaultVoice) {
      const err = new Error('No macOS "say" voices found');
      err.code = 'voice.engine-unavailable';
      throw err;
    }
    resolvedVoice = info.defaultVoice;
  }

  const activeChildren = new Set();

  return {
    engine: 'say',
    voiceName: resolvedVoice,
    rate,
    getChildPids() {
      const pids = [];
      for (const proc of activeChildren) {
        if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
          pids.push(proc.pid);
        }
      }
      return pids;
    },
    async synthToRawWav(text, outPath) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-say-'));
      const textFile = path.join(tmpDir, 'input.txt');
      try {
        await fs.writeFile(textFile, text, 'utf8');
        const promise = execFile(
          'say',
          [
            '-v',
            resolvedVoice,
            '-r',
            String(Math.round(rate)),
            '-o',
            outPath,
            '--file-format=WAVE',
            '--data-format=LEI16@24000',
            '-f',
            textFile,
          ],
          { timeout: 30000 }
        );
        if (promise.child) activeChildren.add(promise.child);
        try {
          await promise;
        } finally {
          if (promise.child) activeChildren.delete(promise.child);
        }
        return outPath;
      } catch (err) {
        const wrapped = new Error(`macOS say failed: ${err.message}`);
        wrapped.code = 'voice.synthesis-failed';
        wrapped.cause = err;
        throw wrapped;
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    async close() {
      for (const proc of activeChildren) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      activeChildren.clear();
    },
  };
}
