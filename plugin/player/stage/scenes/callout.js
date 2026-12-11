/**
 * Scene template: `callout`
 * Text <= 140, label? <= 50, value? <= 8 (large figure); 1–2 beats.
 * One large statement (h1) with an optional big figure (display) and a label.
 */

import { registerScene } from '../runtime.js';

function cpLen(str) {
  return [...String(str || '')].length;
}

function build({ el, spec, timing, tl, h }) {
  const beats = Array.isArray(timing?.beats) ? timing.beats : [];
  const b0Start = beats[0]?.startMs ?? 0;
  const b1Start = beats.length >= 2 ? (beats[1]?.startMs ?? b0Start + 1800) : null;

  const hasValue = typeof spec.value === 'string' && spec.value.trim().length > 0;
  const hasLabel = typeof spec.label === 'string' && spec.label.trim().length > 0;
  const textStr = String(spec.text || '');
  const textLen = cpLen(textStr);

  const wrap = h('div', {
    class: hasValue ? 'lx-callout-wrap' : 'lx-callout-wrap lx-callout-no-value',
  });

  let labelEl = null;
  if (hasLabel) {
    labelEl = h('div', {
      class: 'lx-callout-label',
      check: 'text',
      path: '/label',
      dir: 'auto',
    }, h.richText(spec.label));
    wrap.appendChild(labelEl);
  }

  let valueEl = null;
  if (hasValue) {
    valueEl = h('div', {
      class: 'lx-callout-value',
      text: spec.value,
      check: 'text',
      path: '/value',
      dir: 'auto',
    });
    wrap.appendChild(valueEl);
  }

  const ruleEl = h('div', {
    class: 'lx-callout-rule',
    attrs: { 'aria-hidden': 'true' },
  });
  if (hasValue) {
    wrap.appendChild(ruleEl);
  }

  const textClasses = ['lx-callout-text'];
  if (hasValue) {
    textClasses.push(textLen > 75 ? 'lx-callout-text-sm' : 'lx-callout-text-md');
  } else if (textLen > 105) {
    textClasses.push('lx-callout-text-sm');
  } else if (textLen > 65) {
    textClasses.push('lx-callout-text-md');
  }

  const textEl = h('p', {
    class: textClasses.join(' '),
    check: 'text',
    path: '/text',
    dir: 'auto',
  }, h.richText(textStr));
  wrap.appendChild(textEl);

  if (!hasValue) {
    wrap.appendChild(ruleEl);
  }

  el.appendChild(wrap);

  // Motion choreography
  if (hasValue) {
    if (labelEl) tl.enter(labelEl, { at: b0Start, duration: 500, y: 16 });
    tl.enter(valueEl, { at: b0Start + (labelEl ? 70 : 0), duration: 600, y: 24, scale: 0.96 });
    tl.revealRule(ruleEl, { at: b0Start + 180, duration: 520 });

    const textAt = b1Start !== null ? b1Start : b0Start + 240;
    tl.enter(textEl, { at: textAt, duration: 580, y: 22 });
  } else {
    if (labelEl) tl.enter(labelEl, { at: b0Start, duration: 500, y: 16 });
    tl.enter(textEl, { at: b0Start + (labelEl ? 70 : 0), duration: 620, y: 24 });
    const ruleAt = b1Start !== null ? b1Start : b0Start + 200;
    tl.revealRule(ruleEl, { at: ruleAt, duration: 560 });
  }
}

registerScene('callout', { build });
export { build };
