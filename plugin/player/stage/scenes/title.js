/**
 * Scene template: `title`
 * Title <= 60, subtitle? <= 110, kicker? <= 40; 1–2 beats.
 * Kicker, display title, subtitle; left aligned, vertically centred
 * slightly above middle; a thin accent rule draws in under the title.
 */

import { registerScene } from '../runtime.js';

function cpLen(str) {
  return [...String(str || '')].length;
}

function build({ el, spec, timing, tl, h }) {
  const beats = Array.isArray(timing?.beats) ? timing.beats : [];
  const b0Start = beats[0]?.startMs ?? 0;
  const b1Start = beats.length >= 2 ? (beats[1]?.startMs ?? b0Start + 1800) : null;

  const titleStr = String(spec.title || '');
  const titleLen = cpLen(titleStr);
  const titleClasses = ['lx-title-heading'];
  if (titleLen > 44) titleClasses.push('lx-title-lg');
  else if (titleLen > 28) titleClasses.push('lx-title-md');

  const wrap = h('div', { class: 'lx-title-wrap' });

  let kickerEl = null;
  if (typeof spec.kicker === 'string' && spec.kicker.trim().length > 0) {
    kickerEl = h('div', {
      class: 'lx-title-kicker',
      check: 'text',
      path: '/kicker',
      dir: 'auto',
    }, h.richText(spec.kicker));
    wrap.appendChild(kickerEl);
  }

  const titleEl = h('h1', {
    class: titleClasses.join(' '),
    check: 'text',
    path: '/title',
    dir: 'auto',
  }, h.richText(titleStr));
  wrap.appendChild(titleEl);

  const ruleEl = h('div', {
    class: 'lx-title-rule',
    attrs: { 'aria-hidden': 'true' },
  });
  wrap.appendChild(ruleEl);

  let subtitleEl = null;
  if (typeof spec.subtitle === 'string' && spec.subtitle.trim().length > 0) {
    subtitleEl = h('p', {
      class: 'lx-title-subtitle',
      check: 'text',
      path: '/subtitle',
      dir: 'auto',
    }, h.richText(spec.subtitle));
    wrap.appendChild(subtitleEl);
  }

  el.appendChild(wrap);

  // Motion: crisp staggered reveal landing at beat 0 startMs.
  if (kickerEl) {
    tl.enter(kickerEl, { at: b0Start, duration: 500, y: 16 });
  }
  tl.enter(titleEl, { at: b0Start + (kickerEl ? 70 : 0), duration: 620, y: 26 });
  tl.revealRule(ruleEl, { at: b0Start + (kickerEl ? 180 : 120), duration: 560 });

  if (subtitleEl) {
    const subAt = b1Start !== null ? b1Start : b0Start + 260;
    tl.enter(subtitleEl, { at: subAt, duration: 580, y: 20 });
  }
}

registerScene('title', { build });
export { build };
