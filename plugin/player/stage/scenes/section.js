/**
 * Scene template: `section`
 * Chapter card. number?, summary? <= 140; heading is outline title of `chapter`; 1 beat.
 * Large chapter number in muted outline style, chapter title h1, summary body.
 */

import { registerScene } from '../runtime.js';

function cpLen(str) {
  return [...String(str || '')].length;
}

function formatChapterNumber(num) {
  if (num == null || num === '') return '';
  const str = String(num).trim();
  if (/^\d$/.test(str)) return `0${str}`;
  return str;
}

function build({ el, spec, timing, tl, h, meta, record }) {
  const beats = Array.isArray(timing?.beats) ? timing.beats : [];
  const b0Start = beats[0]?.startMs ?? 0;

  const headingStr = String(
    meta?.chapterTitle || spec.title || record?.chapter || 'Chapter'
  );
  const numStr = formatChapterNumber(spec.number);

  const wrap = h('div', { class: 'lx-section-wrap' });

  let numRowEl = null;
  if (numStr) {
    const outlineNum = h('span', {
      class: 'lx-section-number',
      text: numStr,
      attrs: { 'aria-hidden': 'true' },
    });
    const eyebrow = h('span', {
      class: 'lx-section-eyebrow',
      text: `Chapter ${numStr}`,
      check: 'text',
      path: '/number',
    });
    numRowEl = h('div', { class: 'lx-section-num-row' }, outlineNum, eyebrow);
    wrap.appendChild(numRowEl);
  }

  const headingClasses = ['lx-section-heading'];
  if (cpLen(headingStr) > 42) headingClasses.push('lx-section-heading-long');

  const headingEl = h('h1', {
    class: headingClasses.join(' '),
    check: 'text',
    path: '/chapter',
    dir: 'auto',
  }, h.richText(headingStr));
  wrap.appendChild(headingEl);

  const ruleEl = h('div', {
    class: 'lx-section-rule',
    attrs: { 'aria-hidden': 'true' },
  });
  wrap.appendChild(ruleEl);

  let summaryEl = null;
  if (typeof spec.summary === 'string' && spec.summary.trim().length > 0) {
    summaryEl = h('p', {
      class: 'lx-section-summary',
      check: 'text',
      path: '/summary',
      dir: 'auto',
    }, h.richText(spec.summary));
    wrap.appendChild(summaryEl);
  }

  el.appendChild(wrap);

  // Motion: serene editorial reveal on beat 0.
  let offset = 0;
  if (numRowEl) {
    tl.enter(numRowEl, { at: b0Start, duration: 580, y: 20 });
    offset = 70;
  }
  tl.enter(headingEl, { at: b0Start + offset, duration: 600, y: 24 });
  tl.revealRule(ruleEl, { at: b0Start + offset + 110, duration: 520 });
  if (summaryEl) {
    tl.enter(summaryEl, { at: b0Start + offset + 180, duration: 580, y: 20 });
  }
}

registerScene('section', { build });
export { build };
