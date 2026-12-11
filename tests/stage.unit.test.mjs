import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createTimeline,
  createBezier,
  resolveEase,
  interpolateValue,
  parseRgba,
} from '../plugin/player/stage/timeline.js';
import {
  wrapCaptionLines,
  splitCaption,
  buildCaptionSchedule,
  getActiveCaptionCue,
  getCaptionSampleTimes,
  MAX_LINE_CHARS,
} from '../plugin/player/stage/captions.js';
import {
  parseColor,
  compositeColor,
  relativeLuminance,
  wcagContrast,
} from '../plugin/player/stage/measure.js';

function makeMockEl(initialStyles = {}) {
  const styles = new Map(Object.entries(initialStyles));
  const attrs = new Map();
  const classes = new Set();
  return {
    nodeType: 1,
    style: {
      getPropertyValue(k) {
        return styles.get(k) || '';
      },
      setProperty(k, v) {
        styles.set(k, String(v));
      },
      removeProperty(k) {
        styles.delete(k);
      },
      _map: styles,
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    classList: {
      contains(c) {
        return classes.has(c);
      },
      toggle(c, force) {
        if (force) classes.add(c);
        else classes.delete(c);
      },
    },
    _attrs: attrs,
    _classes: classes,
  };
}

test('timeline: cubic-bezier solver is monotonic and hits exact endpoints', () => {
  const easeOut = resolveEase('out');
  assert.equal(easeOut(0), 0);
  assert.equal(easeOut(1), 1);

  let prev = 0;
  for (let i = 1; i <= 20; i++) {
    const t = i / 20;
    const v = easeOut(t);
    assert.ok(v >= prev && v <= 1.0001, `expected monotonic at t=${t}, got ${v} after ${prev}`);
    prev = v;
  }
  assert.ok(easeOut(0.5) > 0.7, 'out ease (0.16,1,0.3,1) should decelerate sharply');

  const custom = resolveEase('cubic-bezier(0.4, 0, 0.2, 1)');
  assert.equal(custom(0), 0);
  assert.equal(custom(1), 1);
  assert.ok(custom(0.5) > 0.45 && custom(0.5) < 0.85);

  const lin = createBezier(0.2, 0.2, 0.8, 0.8);
  assert.ok(Math.abs(lin(0.37) - 0.37) < 1e-5);
});

test('timeline: pure seek determinism across multi-segment chains and backward seeks', () => {
  const el = makeMockEl();
  const tl = createTimeline();

  tl.set(el, { opacity: 0, backgroundColor: 'rgba(124, 196, 255, 0)' }, { at: 0 });
  tl.to(el, { opacity: [0, 1], transform: ['translateY(24px)', 'translateY(0px)'] }, { at: 300, duration: 500, ease: 'out' });
  tl.to(el, { opacity: 0.35, backgroundColor: 'rgba(124, 196, 255, 0.12)' }, { at: 2000, duration: 300, ease: 'linear' });
  tl.to(el, { opacity: 1 }, { at: 4000, duration: 300, ease: 'linear' });
  tl.toggleAttr(el, 'data-active', 'yes', { at: 300, until: 2000 });
  tl.toggleClass(el, 'is-hot', { at: 2000, until: 4000 });

  const sampleTimes = [0, 150, 300, 550, 1000, 2150, 3000, 4150, 5000];
  const snapshot = () => ({
    opacity: el.style.getPropertyValue('opacity'),
    transform: el.style.getPropertyValue('transform'),
    bg: el.style.getPropertyValue('background-color'),
    active: el.getAttribute('data-active'),
    hot: el.classList.contains('is-hot'),
  });

  // Forward pass
  const forward = new Map();
  for (const t of sampleTimes) {
    tl.seek(t);
    forward.set(t, snapshot());
  }

  // Verify key checkpoints
  assert.equal(forward.get(0).opacity, '0');
  assert.equal(forward.get(0).active, null);
  assert.equal(forward.get(1000).opacity, '1');
  assert.equal(forward.get(1000).transform, 'translateY(0px)');
  assert.equal(forward.get(1000).active, 'yes');
  assert.equal(forward.get(1000).hot, false);
  assert.equal(forward.get(3000).opacity, '0.35');
  assert.equal(forward.get(3000).active, null);
  assert.equal(forward.get(3000).hot, true);
  assert.equal(forward.get(5000).opacity, '1');
  assert.equal(forward.get(5000).hot, false);

  // Scrambling seek order (backward & jumps) must yield byte-identical results
  const scrambled = [5000, 150, 4150, 0, 2150, 1000, 300, 3000, 550];
  for (const t of scrambled) {
    tl.seek(t);
    assert.deepEqual(snapshot(), forward.get(t), `mismatch after scrambled seek to ${t}ms`);
  }
});

test('timeline: tl.set restores initial inline style when sought earlier', () => {
  const el = makeMockEl();
  const tl = createTimeline();
  tl.set(el, { borderColor: '#7CC4FF' }, { at: 1500 });

  tl.seek(2000);
  assert.equal(el.style.getPropertyValue('border-color'), '#7CC4FF');

  tl.seek(500);
  assert.equal(el.style.getPropertyValue('border-color'), '');
});

test('timeline: convenience helpers enter, dim, drawStroke, revealRule', () => {
  const box = makeMockEl();
  const svgPath = makeMockEl();
  const rule = makeMockEl();
  const tl = createTimeline();

  // enter clamps y <= 32 and scale <= 1.04
  tl.enter(box, { at: 200, duration: 400, y: 90, scale: 1.5 });
  tl.dim(box, 0.55, { at: 1000, duration: 200 });
  tl.drawStroke(svgPath, 200, { at: 300, duration: 400, ease: 'linear' });
  tl.revealRule(rule, { at: 100, duration: 400, ease: 'linear' });

  tl.seek(0);
  assert.equal(box.style.getPropertyValue('opacity'), '0');
  assert.equal(box.style.getPropertyValue('transform'), 'translateY(32px) scale(1.04)');
  assert.equal(svgPath.style.getPropertyValue('stroke-dashoffset'), '200');
  assert.equal(rule.style.getPropertyValue('transform'), 'scaleX(0)');

  tl.seek(500);
  assert.equal(svgPath.style.getPropertyValue('stroke-dashoffset'), '100');
  assert.equal(rule.style.getPropertyValue('transform'), 'scaleX(1)');

  tl.seek(1200);
  assert.equal(box.style.getPropertyValue('opacity'), '0.55');
  assert.equal(svgPath.style.getPropertyValue('stroke-dashoffset'), '0');
});

test('timeline: interpolates colors, background, transforms, and clip-path inset', () => {
  assert.deepEqual(parseRgba('#7CC4FF'), [124, 196, 255, 1]);
  assert.equal(interpolateValue('background', '#000000', '#FFFFFF', 0.5), 'rgba(128, 128, 128, 1)');
  assert.equal(interpolateValue('transform', 'none', 'translateY(20px)', 0.5), 'translateY(10px)');
  assert.equal(interpolateValue('clip-path', 'inset(0% 100% 0% 0%)', 'inset(0% 0% 0% 0%)', 0.25), 'inset(0% 75% 0% 0%)');
});

test('captions: wraps lines <= 52 code points, splits into <= 2-line chunks, and schedules proportionally', () => {
  const longSay =
    'Every incoming HTTP request enters the router first, gets matched against the lookup table, and resolves immediately without touching disk.';
  const lines = wrapCaptionLines(longSay);
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    assert.ok([...line].length <= MAX_LINE_CHARS, `line too long: "${line}"`);
  }

  const chunks = splitCaption(longSay);
  assert.ok(chunks.length >= 2);
  for (const ch of chunks) {
    assert.ok(ch.lines.length <= 2, 'each chunk must have at most 2 lines');
    for (const line of ch.lines) {
      assert.ok([...line].length <= MAX_LINE_CHARS);
    }
  }
  // Balanced multi-chunk splitting should never leave a lonely 1-word orphan chunk
  const threeLineSay =
    'A GET redirect looks up the code in the in-memory map, bumps the hits counter, and sends a 302 response.';
  const balChunks = splitCaption(threeLineSay);
  assert.equal(balChunks.length, 2);
  assert.ok(balChunks[1].chars >= 30, `trailing chunk too short (${balChunks[1].chars} chars): "${balChunks[1].text}"`);

  // Hard-breaks single giant word without spaces cleanly
  const unbreakable = 'a'.repeat(120);
  const brokenLines = wrapCaptionLines(unbreakable);
  assert.equal(brokenLines.length, 3);
  assert.equal(brokenLines[0].length, 52);
  assert.equal(brokenLines[1].length, 52);
  assert.equal(brokenLines[2].length, 16);

  // Proportional schedule spans exact beat window and handles beat endMs inclusively
  const timing = {
    durationMs: 7000,
    beats: [
      { startMs: 300, endMs: 3300, caption: longSay },
      { startMs: 3520, endMs: 6500, caption: 'Short closing line.' },
    ],
  };
  const cues = buildCaptionSchedule(timing);
  const beat0Cues = cues.filter((c) => c.beatIndex === 0);
  assert.equal(beat0Cues[0].startMs, 300);
  assert.equal(beat0Cues[beat0Cues.length - 1].endMs, 3300);

  // Active cue checks
  assert.equal(getActiveCaptionCue(cues, 100), null);
  assert.equal(getActiveCaptionCue(cues, 300).beatIndex, 0);
  assert.equal(getActiveCaptionCue(cues, 3300).beatIndex, 0); // inclusive at beat.endMs
  assert.equal(getActiveCaptionCue(cues, 3400), null); // gap between beats
  assert.equal(getActiveCaptionCue(cues, 6500).beatIndex, 1);
  assert.equal(getActiveCaptionCue(cues, 6600), null);

  // Caption chunk sample midpoints cover every chunk across all beats (A10)
  const sampleTimes = getCaptionSampleTimes(cues, timing.durationMs);
  assert.equal(sampleTimes.length, cues.length);
  for (let i = 0; i < cues.length; i++) {
    const expectedMid = Math.round((cues[i].startMs + cues[i].endMs) / 2);
    assert.ok(sampleTimes.includes(expectedMid), `missing chunk ${i} midpoint ${expectedMid}`);
    assert.equal(getActiveCaptionCue(cues, expectedMid)?.text, cues[i].text);
  }
});

test('measure: WCAG contrast math validates midnight theme tokens >= 4.5 and catches low contrast', () => {
  const stageLift = parseColor('#121829');
  const surface = parseColor('#151B28');
  const raised = parseColor('#1C2433');

  assert.ok(relativeLuminance(parseColor('#FFFFFF')) > 0.99);
  assert.equal(relativeLuminance(parseColor('#000000')), 0);
  assert.ok(Math.abs(wcagContrast(parseColor('#FFFFFF'), parseColor('#000000')) - 21) < 0.01);

  // Every text & syntax token in midnight theme must clear 4.5 on raised surface #1C2433
  const paletteTokens = [
    '#E9ECF2', // text
    '#98A2B3', // muted
    '#7CC4FF', // accent / function
    '#B79CFF', // accent2 / keyword
    '#7EE0B5', // ok / string
    '#FFC66D', // warn / number
    '#FF8A8A', // danger
    '#9EE6FF', // type
    '#D2DCED', // attr
    '#B8C2D4', // operator
    '#FF9F9F', // tag
  ];

  for (const hex of paletteTokens) {
    const fg = parseColor(hex);
    for (const bg of [stageLift, surface, raised]) {
      const ratio = wcagContrast(fg, bg);
      assert.ok(ratio >= 4.5, `token ${hex} contrast ${ratio.toFixed(2)} < 4.5`);
    }
  }

  // Low contrast dark gray on midnight surface must be caught (< 4.5)
  const lowFg = parseColor('#3A4254');
  assert.ok(wcagContrast(lowFg, raised) < 4.5);

  // Semi-transparent overlay compositing
  const badgeBg = compositeColor(parseColor('rgba(124, 196, 255, 0.12)'), surface);
  assert.ok(wcagContrast(parseColor('#7CC4FF'), badgeBg) >= 4.5);
});
