/**
 * Scene template: `recap`
 * Heading <= 60, points 2–4 × <= 80, next? <= 90;
 *            one beat per point in order, optional extra first beat.
 * Heading, check-marked points drawn in CSS, optional "next" line.
 */

import { registerScene } from '../runtime.js';

function build({ el, spec, timing, tl, h }) {
  const points = Array.isArray(spec.points) ? spec.points : [];
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];
  const specBeats = Array.isArray(spec.beats) ? spec.beats : [];
  const totalBeats = Math.max(beatTimes.length, specBeats.length);
  const hasIntroBeat = totalBeats === points.length + 1;
  const hasNext = typeof spec.next === 'string' && spec.next.trim().length > 0;

  if (points.length >= 4 && hasNext) {
    el.classList.add('lx-recap-dense');
  }

  const headingEl = h('h2', {
    class: 'lx-scene-heading',
    check: 'text',
    path: '/heading',
    dir: 'auto',
  }, h.richText(spec.heading || 'Key takeaways'));

  const listEl = h('ul', { class: 'lx-recap-list' });

  const rowRefs = points.map((pt, idx) => {
    const checkEl = h('span', {
      class: 'lx-check-circle',
      attrs: { 'aria-hidden': 'true' },
    });

    const textEl = h('p', {
      class: 'lx-recap-point',
      check: 'text',
      path: `/points/${idx}`,
      dir: 'auto',
    }, h.richText(pt));

    const rowEl = h('li', {
      class: 'lx-recap-row',
      check: 'box',
      path: `/points/${idx}`,
    }, checkEl, textEl);

    listEl.appendChild(rowEl);
    return { rowEl, checkEl };
  });

  const safeChildren = [headingEl, listEl];

  let nextEl = null;
  if (hasNext) {
    const tagEl = h('span', {
      class: 'lx-recap-next-tag',
      text: 'Next',
      attrs: { 'aria-hidden': 'true' },
    });
    const nextTextEl = h('p', {
      class: 'lx-recap-next-text',
      check: 'text',
      path: '/next',
      dir: 'auto',
    }, h.richText(spec.next));
    nextEl = h('div', {
      class: 'lx-recap-next',
      check: 'box',
      path: '/next',
    }, tagEl, nextTextEl);
    safeChildren.push(nextEl);
  }

  const safeBox = h('div', { class: 'lx-safe-box' }, ...safeChildren);
  el.appendChild(safeBox);

  const b0Start = beatTimes[0]?.startMs ?? 0;
  tl.enter(headingEl, { at: b0Start, duration: 520, y: 20 });

  let lastPointAt = b0Start;
  rowRefs.forEach((ref, idx) => {
    const beatIdx = hasIntroBeat ? idx + 1 : idx;
    const enterAt = beatTimes[beatIdx]?.startMs ?? (b0Start + (idx + (hasIntroBeat ? 1 : 0)) * 1200);
    lastPointAt = enterAt;

    tl.set(ref.rowEl, { opacity: 0, transform: 'translateY(20px)' }, { at: 0 });
    tl.set(ref.checkEl, { transform: 'scale(0.86)' }, { at: 0 });

    tl.to(
      ref.rowEl,
      { opacity: [0, 1], transform: ['translateY(20px)', 'translateY(0px)'] },
      { at: enterAt, duration: 540, ease: 'out' }
    );
    tl.to(
      ref.checkEl,
      { transform: ['scale(0.86)', 'scale(1)'] },
      { at: enterAt + 60, duration: 420, ease: 'out' }
    );
  });

  if (nextEl) {
    const lastBeat = beatTimes[beatTimes.length - 1];
    const lastBeatLen = lastBeat ? Math.max(0, lastBeat.endMs - lastBeat.startMs) : 1000;
    const nextOffset = Math.min(280, Math.round(lastBeatLen * 0.25));
    const nextAt = lastPointAt + nextOffset;
    tl.set(nextEl, { opacity: 0, transform: 'translateY(18px)' }, { at: 0 });
    tl.to(
      nextEl,
      { opacity: [0, 1], transform: ['translateY(18px)', 'translateY(0px)'] },
      { at: nextAt, duration: 540, ease: 'out' }
    );
  }
}

registerScene('recap', { build });
export { build };
