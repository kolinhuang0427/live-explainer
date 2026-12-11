/**
 * Deterministic caption chunking, proportional scheduling, and rendering.
 * Split each beat's `say` into chunks of at most 2 lines of 52 chars,
 * timed across the beat in proportion to character count; 34px centered,
 * max width 1400px, on a soft scrim inside the 170px bottom band.
 * Pure function of time: zero timers, zero rAF, zero CSS transitions.
 */

import { h } from './dom.js';

export const MAX_LINE_CHARS = 52;
export const MAX_LINES_PER_CHUNK = 2;

function codePointLen(str) {
  return [...str].length;
}

function sliceCodePoints(str, start, end) {
  return [...str].slice(start, end).join('');
}

/**
 * Wrap a single string into lines of at most `maxChars` Unicode code points.
 * Hard-breaks individual words only when a single word exceeds `maxChars`.
 * @param {string} text
 * @param {number} [maxChars=52]
 * @returns {string[]}
 */
export function wrapCaptionLines(text, maxChars = MAX_LINE_CHARS) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  const words = cleaned.split(' ');
  const lines = [];
  let current = '';

  for (const rawWord of words) {
    let word = rawWord;
    // If a single word is longer than maxChars, break it deterministically.
    while (codePointLen(word) > maxChars) {
      if (current) {
        lines.push(current);
        current = '';
      }
      lines.push(sliceCodePoints(word, 0, maxChars));
      word = sliceCodePoints(word, maxChars);
    }

    if (!current) {
      current = word;
    } else if (codePointLen(current) + 1 + codePointLen(word) <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }

  if (current) lines.push(current);
  return lines;
}

function balanceTwoLines(text, maxChars) {
  const words = text.split(' ');
  if (words.length < 2) return null;
  let best = null;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const la = codePointLen(a);
    const lb = codePointLen(b);
    if (la <= maxChars && lb <= maxChars) {
      const diff = Math.abs(la - lb);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = [a, b];
      }
    }
  }
  return best;
}

function makeChunkFromText(text, maxChars) {
  const lines = wrapCaptionLines(text, maxChars);
  if (lines.length === 0 || lines.length > MAX_LINES_PER_CHUNK) return null;
  const finalLines = lines.length === 2 ? (balanceTwoLines(text, maxChars) || lines) : lines;
  const chars = finalLines.reduce((sum, l) => sum + codePointLen(l), 0);
  return {
    lines: finalLines,
    text: finalLines.join('\n'),
    chars: Math.max(1, chars),
  };
}

/**
 * Split caption text into balanced chunks of at most 2 lines of 52 chars.
 * Avoids lonely 1-word trailing chunks by partitioning multi-chunk beats evenly.
 * @param {string} text
 * @param {number} [maxChars=52]
 * @returns {Array<{ lines: string[], text: string, chars: number }>}
 */
export function splitCaption(text, maxChars = MAX_LINE_CHARS) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  const lines = wrapCaptionLines(cleaned, maxChars);
  if (lines.length === 0) return [];

  if (lines.length <= MAX_LINES_PER_CHUNK) {
    const single = makeChunkFromText(cleaned, maxChars);
    if (single) return [single];
  }

  // Try balanced word-level partitioning into `numChunks` even chunks so
  // the last chunk is never a tiny 1-word orphan.
  const words = cleaned.split(' ');
  const numChunks = Math.ceil(lines.length / MAX_LINES_PER_CHUNK);
  if (words.length >= numChunks && numChunks >= 2) {
    const balanced = [];
    let wordIdx = 0;
    let remainingChars = codePointLen(cleaned);
    let ok = true;

    for (let c = 0; c < numChunks; c++) {
      const remainingChunks = numChunks - c;
      if (c === numChunks - 1) {
        const piece = words.slice(wordIdx).join(' ');
        const chunk = makeChunkFromText(piece, maxChars);
        if (!chunk) { ok = false; break; }
        balanced.push(chunk);
        break;
      }

      const target = remainingChars / remainingChunks;
      const maxWordEnd = words.length - (remainingChunks - 1);
      let bestEnd = -1;
      let bestChunk = null;
      let bestScore = Infinity;

      for (let end = wordIdx + 1; end <= maxWordEnd; end++) {
        const piece = words.slice(wordIdx, end).join(' ');
        const chunk = makeChunkFromText(piece, maxChars);
        if (!chunk) break; // adding more words only makes it longer
        const score = Math.abs(codePointLen(piece) - target);
        if (score < bestScore) {
          bestScore = score;
          bestEnd = end;
          bestChunk = chunk;
        }
      }

      if (!bestChunk || bestEnd <= wordIdx) {
        ok = false;
        break;
      }
      balanced.push(bestChunk);
      const usedStr = words.slice(wordIdx, bestEnd).join(' ');
      remainingChars = Math.max(0, remainingChars - codePointLen(usedStr) - 1);
      wordIdx = bestEnd;
    }

    if (ok && balanced.length === numChunks) {
      return balanced;
    }
  }

  // Fallback (e.g. unbreakable mega-words): pair wrapped lines deterministically.
  const chunks = [];
  for (let i = 0; i < lines.length; i += MAX_LINES_PER_CHUNK) {
    const pair = lines.slice(i, i + MAX_LINES_PER_CHUNK);
    const joined = pair.join('\n');
    const chars = pair.reduce((sum, l) => sum + codePointLen(l), 0);
    chunks.push({
      lines: pair,
      text: joined,
      chars: Math.max(1, chars),
    });
  }
  return chunks;
}

/**
 * Build deterministic timed caption cue schedule from `timing` and optional `spec`.
 * Each beat's chunks divide [beat.startMs, beat.endMs] in proportion to char count.
 * @param {{ durationMs?: number, beats?: Array<{ startMs: number, endMs: number, caption?: string }> }} timing
 * @param {{ beats?: Array<{ say?: string }> }} [spec]
 * @returns {Array<{ beatIndex: number, startMs: number, endMs: number, text: string, lines: string[], isLastOfBeat: boolean }>}
 */
export function buildCaptionSchedule(timing, spec) {
  const beats = Array.isArray(timing?.beats) ? timing.beats : [];
  const specBeats = Array.isArray(spec?.beats) ? spec.beats : [];
  const cues = [];

  for (let b = 0; b < beats.length; b++) {
    const bt = beats[b];
    const startMs = Number(bt?.startMs ?? 0);
    const endMs = Math.max(startMs, Number(bt?.endMs ?? startMs));
    const rawCaption = bt?.caption ?? specBeats[b]?.say ?? '';
    const chunks = splitCaption(rawCaption);
    if (chunks.length === 0) continue;

    const totalChars = chunks.reduce((sum, c) => sum + c.chars, 0);
    const span = Math.max(1, endMs - startMs);
    let cursor = startMs;

    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c];
      const isLast = c === chunks.length - 1;
      const cueEnd = isLast ? endMs : cursor + (span * chunk.chars) / totalChars;
      cues.push({
        beatIndex: b,
        startMs: cursor,
        endMs: cueEnd,
        text: chunk.text,
        lines: chunk.lines,
        isLastOfBeat: isLast,
      });
      cursor = cueEnd;
    }
  }

  return cues;
}

/**
 * Resolve which caption cue (if any) is active at exact time `ms`.
 * Inclusive on the final chunk's `endMs` so frames sampled at `beat.endMs`
 * display that beat's closing caption cleanly.
 */
export function getActiveCaptionCue(cues, ms) {
  const t = Number(ms);
  if (!Number.isFinite(t) || !Array.isArray(cues) || cues.length === 0) return null;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (cue.isLastOfBeat) {
      if (t >= cue.startMs && t <= cue.endMs) return cue;
    } else {
      if (t >= cue.startMs && t < cue.endMs) return cue;
    }
  }
  return null;
}

/**
 * Return sorted, deduplicated midpoints (in ms) for every caption chunk cue
 * so layout checking validates every rendered caption chunk across all beats.
 * @param {Array<{ startMs: number, endMs: number }>} cues
 * @param {number} [durationMs]
 * @returns {number[]}
 */
export function getCaptionSampleTimes(cues, durationMs) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const maxMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : Infinity;
  const set = new Set();
  for (const cue of cues) {
    const start = Number(cue?.startMs ?? 0);
    const end = Math.max(start, Number(cue?.endMs ?? start));
    const mid = Math.round((start + end) / 2);
    const clamped = Math.max(0, Math.min(maxMs, mid));
    if (Number.isFinite(clamped)) set.add(clamped);
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * Create the deterministic caption overlay mounted inside `.lx-scene-layer`.
 */
export function createCaptionsOverlay({ timing, spec, enabled = true }) {
  const cues = buildCaptionSchedule(timing, spec);
  let visible = Boolean(enabled);

  const textEl = h('p', {
    class: 'lx-caption-text',
    check: 'text',
    region: 'captions',
    path: '/beats/0/say',
    dir: 'auto',
  });

  const pillEl = h('div', {
    class: 'lx-caption-pill',
    region: 'captions',
    style: { opacity: '0', visibility: 'hidden' },
  }, textEl);

  const bandEl = h('div', {
    class: visible ? 'lx-captions-band' : 'lx-captions-band lx-captions-hidden',
    attrs: { 'aria-live': 'off' },
  }, pillEl);

  let lastRenderedText = '';

  function renderCaptionLines(str) {
    if (str === lastRenderedText) return;
    lastRenderedText = str;
    h.clear(textEl);
    if (!str) return;
    const lines = str.split('\n');
    lines.forEach((line, idx) => {
      if (idx > 0) textEl.appendChild(document.createElement('br'));
      textEl.appendChild(h.richText(line, { codeClass: 'lx-caption-code' }));
    });
  }

  function seek(ms) {
    if (!visible) {
      pillEl.style.opacity = '0';
      pillEl.style.visibility = 'hidden';
      renderCaptionLines('');
      return;
    }

    const cue = getActiveCaptionCue(cues, ms);
    if (!cue) {
      pillEl.style.opacity = '0';
      pillEl.style.visibility = 'hidden';
      renderCaptionLines('');
      return;
    }

    renderCaptionLines(cue.text);
    textEl.setAttribute('data-lx-path', `/beats/${cue.beatIndex}/say`);
    pillEl.style.visibility = 'visible';

    // Crisp 90ms deterministic fade-in on first chunk of a beat; opaque through endMs.
    const elapsed = ms - cue.startMs;
    const isBeatStart = cue.beatIndex >= 0 && cues.find((c) => c.beatIndex === cue.beatIndex) === cue;
    const alpha = isBeatStart && elapsed >= 0 && elapsed < 90
      ? Math.max(0, Math.min(1, elapsed / 90))
      : 1;
    pillEl.style.opacity = Number(alpha.toFixed(4)).toString();
  }

  function setEnabled(flag) {
    visible = Boolean(flag);
    bandEl.classList.toggle('lx-captions-hidden', !visible);
  }

  return {
    el: bandEl,
    cues,
    seek,
    setEnabled,
    getSampleTimes(durationMs = timing?.durationMs) {
      return getCaptionSampleTimes(cues, durationMs);
    },
    get enabled() {
      return visible;
    },
  };
}
