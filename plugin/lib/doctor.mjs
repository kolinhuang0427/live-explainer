import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getHomeDir } from './paths.mjs';
import { findChrome, findFfmpeg, findFfprobe } from './chrome/find.mjs';
import { DEFAULT_ENGINE, detectVoiceCapabilities, buildVoiceAdvice } from './voice/index.mjs';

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

const TIER_RANK = {
  premium: 0,
  enhanced: 1,
  standard: 2,
};

function namePreferenceRank(name, defaultVoice) {
  if (defaultVoice && name === defaultVoice) return 0;
  if (/^Samantha\b/i.test(name)) return 1;
  if (/^Daniel\b/i.test(name)) return 2;
  return 3;
}

export function formatSayVoicesForDoctor(say, { allVoices = false, maxVoices = 12 } = {}) {
  const fullVoices = Array.isArray(say?.voices) ? say.voices : [];
  const defaultVoice = say?.defaultVoice ?? null;
  const voiceCount = fullVoices.length;

  if (allVoices) {
    return {
      ...say,
      voiceCount,
      voicesTruncated: false,
      voices: fullVoices.map((v) => ({
        ...v,
        default: v.name === defaultVoice,
      })),
    };
  }

  const enVoices = fullVoices.filter((v) => /^en([-_]|$)/i.test(v?.locale || ''));
  const pool = enVoices.length > 0 ? [...enVoices] : [...fullVoices];

  pool.sort((a, b) => {
    const tierDiff = (TIER_RANK[a.tier] ?? 2) - (TIER_RANK[b.tier] ?? 2);
    if (tierDiff !== 0) return tierDiff;

    const novA = NOVELTY_VOICES.has(a.name) ? 1 : 0;
    const novB = NOVELTY_VOICES.has(b.name) ? 1 : 0;
    if (novA !== novB) return novA - novB;

    const prefDiff =
      namePreferenceRank(a.name, defaultVoice) -
      namePreferenceRank(b.name, defaultVoice);
    if (prefDiff !== 0) return prefDiff;

    return String(a.name).localeCompare(String(b.name));
  });

  let shown = pool.slice(0, maxVoices);
  if (defaultVoice && !shown.some((v) => v.name === defaultVoice)) {
    const defObj = fullVoices.find((v) => v.name === defaultVoice);
    if (defObj) {
      shown = [defObj, ...shown.slice(0, Math.max(0, maxVoices - 1))];
    }
  }

  return {
    ...say,
    voiceCount,
    voicesTruncated: fullVoices.length > shown.length,
    voices: shown.map((v) => ({
      ...v,
      default: v.name === defaultVoice,
    })),
  };
}

function checkHomeWritable(homeDir) {
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    const probe = path.join(
      homeDir,
      `.probe.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
    );
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return { path: homeDir, writable: true };
  } catch (err) {
    return {
      path: homeDir,
      writable: false,
      error: err?.message || String(err),
    };
  }
}

export async function collectDoctorReport({
  homeDir,
  allVoices = false,
  detectVoiceCapabilitiesFn = detectVoiceCapabilities,
} = {}) {
  const resolvedHome = getHomeDir(homeDir);
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  const node = {
    version: process.version,
    major: nodeMajor,
    ok: nodeMajor >= 22,
  };

  const [chrome, ffmpeg, ffprobe, rawTts] = await Promise.all([
    findChrome(),
    findFfmpeg(),
    findFfprobe(),
    detectVoiceCapabilitiesFn({ homeDir: resolvedHome }),
  ]);

  const tts = {
    defaultEngine: DEFAULT_ENGINE,
    ...rawTts,
    ...(rawTts?.phonon
      ? {
          phonon: {
            ...rawTts.phonon,
            voices: allVoices ? rawTts.phonon.voices : rawTts.phonon.voices?.map((v) => v.name),
          },
        }
      : {}),
    say: formatSayVoicesForDoctor(rawTts?.say || {}, { allVoices }),
  };

  const home = checkHomeWritable(resolvedHome);

  const capabilities = {
    tts: tts.autoEngine || 'none',
    layoutCheck: chrome.found ? 'chrome' : 'static',
    export: Boolean(chrome.found && ffmpeg.found),
  };

  const advice = buildVoiceAdvice({
    engine: tts.autoEngine || 'none',
    voiceName: tts.autoEngine === 'say' ? tts.say?.defaultVoice ?? null : null,
    capabilities: tts,
  });

  return {
    ok: node.ok && home.writable,
    node,
    chrome,
    ffmpeg,
    ffprobe,
    tts,
    home,
    capabilities,
    advice,
  };
}
