/**
 * Scene template: `compare`
 * Heading <= 60, left & right: { title <= 30, points: 1–4 × <= 70 };
 *            each beat: show: "left" | "right" | "both"; both sides shown by the end.
 * Two columns with titles and points, a hairline divider.
 */

import { registerScene } from '../runtime.js';

function cpLen(str) {
  return [...String(str || '')].length;
}

function buildColumn(h, side, data) {
  const titleStr = String(data?.title || '');
  const points = Array.isArray(data?.points) ? data.points : [];

  const topBar = h('div', {
    class: 'lx-compare-topbar',
    attrs: { 'aria-hidden': 'true' },
  });

  const titleEl = h('h3', {
    class: 'lx-compare-title',
    check: 'text',
    path: `/${side}/title`,
    dir: 'auto',
  }, h.richText(titleStr));

  const pointEls = points.map((pt, idx) => {
    const marker = h('span', {
      class: 'lx-compare-marker',
      attrs: { 'aria-hidden': 'true' },
    });
    const textEl = h('p', {
      class: 'lx-compare-point-text',
      check: 'text',
      path: `/${side}/points/${idx}`,
      dir: 'auto',
    }, h.richText(pt));
    return h('li', { class: 'lx-compare-point' }, marker, textEl);
  });

  const pointsList = h('ul', { class: 'lx-compare-points' }, ...pointEls);

  const colEl = h('section', {
    class: `lx-compare-col lx-compare-col-${side}`,
    check: 'box',
    path: `/${side}`,
  }, topBar, titleEl, pointsList);

  return { colEl, topBar, pointEls };
}

function build({ el, spec, timing, tl, h }) {
  const leftData = spec.left || { title: '', points: [] };
  const rightData = spec.right || { title: '', points: [] };
  const specBeats = Array.isArray(spec.beats) ? spec.beats : [];
  const beatTimes = Array.isArray(timing?.beats) ? timing.beats : [];

  const maxPoints = Math.max(
    (leftData.points || []).length,
    (rightData.points || []).length
  );
  const totalChars =
    (leftData.points || []).reduce((s, p) => s + cpLen(p), 0) +
    (rightData.points || []).reduce((s, p) => s + cpLen(p), 0);

  if (maxPoints >= 4 || totalChars > 340) {
    el.classList.add('lx-compare-dense');
  }

  const headingEl = h('h2', {
    class: 'lx-scene-heading',
    check: 'text',
    path: '/heading',
    dir: 'auto',
  }, h.richText(spec.heading || ''));

  const leftCol = buildColumn(h, 'left', leftData);
  const dividerEl = h('div', {
    class: 'lx-compare-divider',
    attrs: { 'aria-hidden': 'true' },
  });
  const rightCol = buildColumn(h, 'right', rightData);

  const gridEl = h('div', { class: 'lx-compare-grid' }, leftCol.colEl, dividerEl, rightCol.colEl);

  const safeBox = h('div', { class: 'lx-safe-box' }, headingEl, gridEl);
  el.appendChild(safeBox);

  const b0Start = beatTimes[0]?.startMs ?? 0;
  tl.enter(headingEl, { at: b0Start, duration: 520, y: 20 });
  tl.to(dividerEl, { opacity: [0, 1] }, { at: b0Start + 80, duration: 480, ease: 'out' });

  // Both columns start hidden until their first beat showing them.
  tl.set(leftCol.colEl, { opacity: 0, transform: 'translateY(22px)' }, { at: 0 });
  tl.set(rightCol.colEl, { opacity: 0, transform: 'translateY(22px)' }, { at: 0 });
  tl.set(leftCol.topBar, { opacity: 0 }, { at: 0 });
  tl.set(rightCol.topBar, { opacity: 0 }, { at: 0 });
  for (const pt of leftCol.pointEls) tl.set(pt, { opacity: 0, transform: 'translateY(14px)' }, { at: 0 });
  for (const pt of rightCol.pointEls) tl.set(pt, { opacity: 0, transform: 'translateY(14px)' }, { at: 0 });

  let leftShown = false;
  let rightShown = false;
  let leftActive = false;
  let rightActive = false;

  const beatCount = Math.max(specBeats.length, beatTimes.length, 1);

  for (let b = 0; b < beatCount; b++) {
    const show = specBeats[b]?.show || 'both';
    const at = beatTimes[b]?.startMs ?? b0Start;

    const wantLeft = show === 'left' || show === 'both';
    const wantRight = show === 'right' || show === 'both';
    const leftWasUnshown = !leftShown;

    if (wantLeft) {
      if (!leftShown) {
        tl.to(
          leftCol.colEl,
          { opacity: [0, 1], transform: ['translateY(22px)', 'translateY(0px)'] },
          { at, duration: 560, ease: 'out' }
        );
        tl.to(leftCol.topBar, { opacity: [0, 1] }, { at, duration: 360, ease: 'out' });
        leftCol.pointEls.forEach((pt, idx) => {
          tl.to(
            pt,
            { opacity: [0, 1], transform: ['translateY(14px)', 'translateY(0px)'] },
            { at: at + 90 + idx * 70, duration: 460, ease: 'out' }
          );
        });
        leftShown = true;
        leftActive = true;
      } else if (!leftActive) {
        tl.dim(leftCol.colEl, 1, { at, duration: 300 });
        tl.to(leftCol.topBar, { opacity: 1 }, { at, duration: 300, ease: 'out' });
        leftActive = true;
      }
    } else if (leftShown && leftActive) {
      tl.dim(leftCol.colEl, 0.35, { at, duration: 300 });
      tl.to(leftCol.topBar, { opacity: 0 }, { at, duration: 300, ease: 'out' });
      leftActive = false;
    }

    if (wantRight) {
      if (!rightShown) {
        const rightAt = wantLeft && leftWasUnshown ? at + 100 : at;
        tl.to(
          rightCol.colEl,
          { opacity: [0, 1], transform: ['translateY(22px)', 'translateY(0px)'] },
          { at: rightAt, duration: 560, ease: 'out' }
        );
        tl.to(rightCol.topBar, { opacity: [0, 1] }, { at: rightAt, duration: 360, ease: 'out' });
        rightCol.pointEls.forEach((pt, idx) => {
          tl.to(
            pt,
            { opacity: [0, 1], transform: ['translateY(14px)', 'translateY(0px)'] },
            { at: rightAt + 90 + idx * 70, duration: 460, ease: 'out' }
          );
        });
        rightShown = true;
        rightActive = true;
      } else if (!rightActive) {
        tl.dim(rightCol.colEl, 1, { at, duration: 300 });
        tl.to(rightCol.topBar, { opacity: 1 }, { at, duration: 300, ease: 'out' });
        rightActive = true;
      }
    } else if (rightShown && rightActive) {
      tl.dim(rightCol.colEl, 0.35, { at, duration: 300 });
      tl.to(rightCol.topBar, { opacity: 0 }, { at, duration: 300, ease: 'out' });
      rightActive = false;
    }
  }
}

registerScene('compare', { build });
export { build };
