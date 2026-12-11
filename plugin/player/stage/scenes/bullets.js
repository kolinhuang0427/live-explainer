/**
 * Scene template: `bullets`
 * Heading <= 60, items 2–5 × { text <= 90, detail? <= 120 };
 *            one beat per item in order, optionally one extra first beat introducing heading.
 * Heading h2 at top; items as rows with a small index numeral;
 *            each arrives on its beat; earlier items dim to 0.55.
 */

import { registerScene } from '../runtime.js';

function cpLen(str) {
  return [...String(str || '')].length;
}

function build({ el, spec, timing, tl, h }) {
  const items = Array.isArray(spec.items) ? spec.items : [];
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];
  const specBeats = Array.isArray(spec.beats) ? spec.beats : [];
  const totalBeats = Math.max(beatTimes.length, specBeats.length);
  const hasIntroBeat = totalBeats === items.length + 1;

  const hasDetails = items.some((it) => typeof it?.detail === 'string' && it.detail.trim().length > 0);
  const totalChars = items.reduce(
    (sum, it) => sum + cpLen(it?.text) + cpLen(it?.detail),
    0
  );

  // Adaptive density keeps every text >= 24px and safely inside 814px height even at max limits.
  if (items.length >= 5 || (items.length === 4 && hasDetails && totalChars > 460)) {
    el.classList.add('lx-bullets-dense');
  } else if (items.length === 4 || (items.length === 3 && hasDetails && totalChars > 360)) {
    el.classList.add('lx-bullets-medium');
  }

  const headingEl = h('h2', {
    class: 'lx-scene-heading',
    check: 'text',
    path: '/heading',
    dir: 'auto',
  }, h.richText(spec.heading || ''));

  const listEl = h('ol', { class: 'lx-bullets-list' });

  const rowRefs = items.map((item, idx) => {
    const barEl = h('span', {
      class: 'lx-bullets-bar',
      attrs: { 'aria-hidden': 'true' },
    });

    const numEl = h('span', {
      class: 'lx-bullets-num',
      text: String(idx + 1).padStart(2, '0'),
      attrs: { 'aria-hidden': 'true' },
    });

    const textEl = h('p', {
      class: 'lx-bullets-text',
      check: 'text',
      path: `/items/${idx}/text`,
      dir: 'auto',
    }, h.richText(item?.text || ''));

    const bodyChildren = [textEl];
    if (typeof item?.detail === 'string' && item.detail.trim().length > 0) {
      bodyChildren.push(
        h('p', {
          class: 'lx-bullets-detail',
          check: 'text',
          path: `/items/${idx}/detail`,
          dir: 'auto',
        }, h.richText(item.detail))
      );
    }

    const bodyEl = h('div', { class: 'lx-bullets-body' }, ...bodyChildren);

    const rowEl = h('li', {
      class: 'lx-bullets-row',
      check: 'box',
      path: `/items/${idx}`,
    }, barEl, numEl, bodyEl);

    listEl.appendChild(rowEl);
    return { rowEl, barEl, numEl };
  });

  const safeBox = h('div', { class: 'lx-safe-box' }, headingEl, listEl);
  el.appendChild(safeBox);

  const b0Start = beatTimes[0]?.startMs ?? 0;
  tl.enter(headingEl, { at: b0Start, duration: 520, y: 20 });

  rowRefs.forEach((ref, idx) => {
    const beatIdx = hasIntroBeat ? idx + 1 : idx;
    const enterAt = beatTimes[beatIdx]?.startMs ?? (b0Start + (idx + (hasIntroBeat ? 1 : 0)) * 1200);
    const nextBeatIdx = beatIdx + 1;
    const dimAt = nextBeatIdx < beatTimes.length ? beatTimes[nextBeatIdx]?.startMs : null;

    // Start hidden until its beat arrives.
    tl.set(ref.rowEl, { opacity: 0, transform: 'translateY(22px)' }, { at: 0 });
    tl.set(ref.barEl, { opacity: 0 }, { at: 0 });
    tl.set(ref.numEl, { color: '#7CC4FF' }, { at: 0 });

    // Enter on its beat with accent bar active.
    tl.to(
      ref.rowEl,
      { opacity: [0, 1], transform: ['translateY(22px)', 'translateY(0px)'] },
      { at: enterAt, duration: 540, ease: 'out' }
    );
    tl.to(ref.barEl, { opacity: [0, 1] }, { at: enterAt, duration: 320, ease: 'out' });

    // Dim earlier items to 0.55 when the next item arrives.
    if (dimAt != null && idx < rowRefs.length - 1) {
      tl.dim(ref.rowEl, 0.55, { at: dimAt, duration: 300 });
      tl.to(ref.barEl, { opacity: 0 }, { at: dimAt, duration: 300, ease: 'out' });
      tl.to(ref.numEl, { color: '#98A2B3' }, { at: dimAt, duration: 300, ease: 'out' });
    }
  });
}

registerScene('bullets', { build });
export { build };
