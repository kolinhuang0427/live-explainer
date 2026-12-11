/**
 * Layout & visual quality measurement engine for Live Explainer stage.
 * Implements all six issue checks at the current seek time:
 *   - overflow
 *   - clipped
 *   - offstage
 *   - overlap
 *   - small-text
 *   - low-contrast
 *
 * Pure synchronous DOM inspection; zero timers, zero mutations.
 */

export const STAGE_WIDTH = 1920;
export const STAGE_HEIGHT = 1080;

export const SAFE_BOUNDS = {
  default: { left: 120, right: 1800, top: 96, bottom: 910 },
  kicker: { left: 120, right: 1800, top: 24, bottom: 96 },
  captions: { left: 120, right: 1800, top: 900, bottom: 1060 },
};

// Worst-case (brightest) stage canvas background (#121829 radial lift) for light text contrast checks.
const DEFAULT_STAGE_BG = [18, 24, 41, 1];
const MIN_VISIBLE_OPACITY = 0.05;
const MIN_CONTRAST_RATIO = 4.5;
const SAFE_TOLERANCE_PX = 1.5;
const OVERLAP_TOLERANCE_PX = 2;

// ---------------------------------------------------------------------------
// Color parsing, compositing & WCAG 2.1 contrast math (pure, unit-testable)
// ---------------------------------------------------------------------------

/**
 * Parse a CSS color string (#hex, rgb(), rgba(), transparent) into [r, g, b, a].
 * Channels r,g,b in [0, 255], a in [0, 1].
 */
export function parseColor(str) {
  if (!str) return null;
  const s = String(str).trim().toLowerCase();
  if (s === 'transparent') return [0, 0, 0, 0];
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        1,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        1,
      ];
    }
    if (hex.length === 8) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        parseInt(hex.slice(6, 8), 16) / 255,
      ];
    }
    return null;
  }
  const m = s.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/
  );
  if (!m) return null;
  let a = 1;
  if (m[4] !== undefined) {
    a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  }
  return [
    Math.max(0, Math.min(255, parseFloat(m[1]))),
    Math.max(0, Math.min(255, parseFloat(m[2]))),
    Math.max(0, Math.min(255, parseFloat(m[3]))),
    Math.max(0, Math.min(1, a)),
  ];
}

/**
 * Alpha-composite `fg` over opaque `bg`.
 */
export function compositeColor(fg, bg) {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * WCAG 2.1 relative luminance for [r, g, b].
 */
export function relativeLuminance(rgb) {
  return (
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  );
}

/**
 * WCAG 2.1 contrast ratio between foreground RGBA and opaque background RGB.
 */
export function wcagContrast(fgRgba, bgRgb) {
  const effectiveFg = fgRgba[3] < 1 ? compositeColor(fgRgba, bgRgb) : fgRgba;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------------------------------------------------------------------------
// DOM geometry & inspection helpers
// ---------------------------------------------------------------------------

function describeSelector(el) {
  const tag = el.tagName ? el.tagName.toLowerCase() : 'el';
  const cls = typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '').trim() : '';
  const firstCls = cls ? `.${cls.split(/\s+/).slice(0, 2).join('.')}` : '';
  const path = typeof el.getAttribute === 'function' ? el.getAttribute('data-lx-path') : '';
  return path ? `${tag}${firstCls}[data-lx-path="${path}"]` : `${tag}${firstCls}`;
}

function getEffectiveOpacity(el, stageEl) {
  let op = 1;
  let cur = el;
  while (cur && cur.nodeType === 1) {
    const cs = window.getComputedStyle(cur);
    if (cs.display === 'none' || cs.visibility === 'hidden') return 0;
    const val = parseFloat(cs.opacity);
    if (Number.isFinite(val)) op *= val;
    if (op < MIN_VISIBLE_OPACITY) return op;
    if (cur === stageEl) break;
    cur = cur.parentElement;
  }
  return op;
}

function getEffectiveBackground(el, stageEl) {
  const chain = [];
  let cur = el;
  while (cur && cur.nodeType === 1) {
    chain.push(cur);
    if (cur === stageEl) break;
    cur = cur.parentElement;
  }
  // Composite from stage base down to element.
  let bg = [...DEFAULT_STAGE_BG];
  for (let i = chain.length - 1; i >= 0; i--) {
    const cs = window.getComputedStyle(chain[i]);
    const parsed = parseColor(cs.backgroundColor);
    if (parsed && parsed[3] > 0) {
      // For stage root itself, respect the brighter radial lift (#121829) if stage bg is #0B0E14
      if (chain[i] === stageEl && parsed[0] === 11 && parsed[1] === 14 && parsed[2] === 20) {
        bg = [...DEFAULT_STAGE_BG];
      } else {
        bg = compositeColor(parsed, bg);
      }
    }
  }
  return bg;
}

function toStageRect(rect, stageRect, scaleX, scaleY) {
  return {
    left: (rect.left - stageRect.left) / scaleX,
    right: (rect.right - stageRect.left) / scaleX,
    top: (rect.top - stageRect.top) / scaleY,
    bottom: (rect.bottom - stageRect.top) / scaleY,
    width: rect.width / scaleX,
    height: rect.height / scaleY,
  };
}

function getRegionBounds(el) {
  const region = el.getAttribute('data-lx-region') || 'default';
  return SAFE_BOUNDS[region] || SAFE_BOUNDS.default;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function formatRgb(c) {
  return `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;
}

function hasVisibleText(el) {
  return (el.textContent || '').trim().length > 0;
}

function isClipsOverflow(val) {
  return val === 'hidden' || val === 'clip';
}

function isScrollableOverflow(val) {
  return val === 'scroll' || val === 'auto';
}

// ---------------------------------------------------------------------------
// Main measure(stageEl) entry point
// ---------------------------------------------------------------------------

/**
 * Inspect all `[data-lx-check]` elements inside `stageEl` at the current time.
 * Returns `{ issues: [{ code, path, selector, detail }] }`.
 * @param {Element} stageEl
 * @returns {{ issues: Array<{ code: string, path: string, selector: string, detail: string }> }}
 */
export function measureStage(stageEl) {
  const issues = [];
  if (!stageEl || typeof stageEl.querySelectorAll !== 'function') {
    return { issues };
  }

  const stageRect = stageEl.getBoundingClientRect();
  const scaleX = stageRect.width > 0 ? stageRect.width / STAGE_WIDTH : 1;
  const scaleY = stageRect.height > 0 ? stageRect.height / STAGE_HEIGHT : 1;

  const nodes = Array.from(stageEl.querySelectorAll('[data-lx-check]'));
  /** @type {Array<{ el: Element, kind: string, path: string, selector: string, rect: any, cs: CSSStyleDeclaration }>} */
  const visible = [];

  for (const el of nodes) {
    const effOpacity = getEffectiveOpacity(el, stageEl);
    if (effOpacity < MIN_VISIBLE_OPACITY) continue;

    const rawRect = el.getBoundingClientRect();
    if (rawRect.width < 0.5 && rawRect.height < 0.5) continue;

    const rect = toStageRect(rawRect, stageRect, scaleX, scaleY);
    const kind = el.getAttribute('data-lx-check') || 'text';
    const path = el.getAttribute('data-lx-path') || '';
    const selector = describeSelector(el);
    const cs = window.getComputedStyle(el);

    visible.push({ el, kind, path, selector, rect, cs });
  }

  for (const item of visible) {
    const { el, kind, path, selector, rect, cs } = item;
    const isTextKind = kind === 'text' || kind === 'code';

    // 1. overflow — text/code exceeding its own layout box
    if (isTextKind) {
      const sw = el.scrollWidth;
      const cw = el.clientWidth;
      const sh = el.scrollHeight;
      const ch = el.clientHeight;
      if (cw > 0 && sw > cw + 1) {
        issues.push({
          code: 'overflow',
          path,
          selector,
          detail: `horizontal overflow: scrollWidth=${round1(sw)}px > clientWidth=${round1(cw)}px`,
        });
      }
      if (ch > 0) {
        // On unconstrained overflow-y: visible blocks with tight display line-height
        // (e.g. 112px at line-height 1.05), font ascent/descent ink metrics can exceed
        // line-box clientHeight by a few pixels without clipping or spilling lines.
        const clipsY = isClipsOverflow(cs.overflowY) || isScrollableOverflow(cs.overflowY);
        const fontSize = parseFloat(cs.fontSize) || 24;
        const lineHeight = parseFloat(cs.lineHeight);
        const metricSlack = !clipsY && Number.isFinite(lineHeight) && lineHeight < fontSize * 1.25
          ? Math.ceil(fontSize * 1.25 - lineHeight) + 2
          : 1;
        if (sh > ch + metricSlack) {
          issues.push({
            code: 'overflow',
            path,
            selector,
            detail: `vertical overflow: scrollHeight=${round1(sh)}px > clientHeight=${round1(ch)}px`,
          });
        }
      }
    }

    // 2. clipped — element cut by an ancestor with overflow: hidden|clip (or scroll/auto)
    let anc = el.parentElement;
    while (anc && anc !== stageEl) {
      const acs = window.getComputedStyle(anc);
      const clipsX = isClipsOverflow(acs.overflowX) || isScrollableOverflow(acs.overflowX);
      const clipsY = isClipsOverflow(acs.overflowY) || isScrollableOverflow(acs.overflowY);
      if (clipsX || clipsY) {
        const aRaw = anc.getBoundingClientRect();
        const aRect = toStageRect(aRaw, stageRect, scaleX, scaleY);
        const clipLeft = clipsX && rect.left < aRect.left - SAFE_TOLERANCE_PX;
        const clipRight = clipsX && rect.right > aRect.right + SAFE_TOLERANCE_PX;
        const clipTop = clipsY && rect.top < aRect.top - SAFE_TOLERANCE_PX;
        const clipBottom = clipsY && rect.bottom > aRect.bottom + SAFE_TOLERANCE_PX;

        if (clipLeft || clipRight || clipTop || clipBottom) {
          const sides = [];
          if (clipLeft) sides.push(`left ${round1(rect.left)} < ${round1(aRect.left)}`);
          if (clipRight) sides.push(`right ${round1(rect.right)} > ${round1(aRect.right)}`);
          if (clipTop) sides.push(`top ${round1(rect.top)} < ${round1(aRect.top)}`);
          if (clipBottom) sides.push(`bottom ${round1(rect.bottom)} > ${round1(aRect.bottom)}`);
          issues.push({
            code: 'clipped',
            path,
            selector,
            detail: `clipped by ancestor (${sides.join(', ')})`,
          });
          break;
        }
      }
      anc = anc.parentElement;
    }

    // Also detect internal clipping on a checked box with overflow: hidden|clip
    if (kind === 'box') {
      const clipsX = isClipsOverflow(cs.overflowX);
      const clipsY = isClipsOverflow(cs.overflowY);
      if ((clipsX && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2) ||
          (clipsY && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 2)) {
        issues.push({
          code: 'clipped',
          path,
          selector,
          detail: `box content clipped: scroll=${round1(el.scrollWidth)}x${round1(el.scrollHeight)}px vs client=${round1(el.clientWidth)}x${round1(el.clientHeight)}px`,
        });
      }
    }

    // 3. offstage — outside the 1920x1080 safe area (with explicit kicker/captions bands)
    const bounds = getRegionBounds(el);
    const violations = [];
    if (rect.left < bounds.left - SAFE_TOLERANCE_PX) {
      violations.push(`left=${round1(rect.left)} < ${bounds.left}`);
    }
    if (rect.right > bounds.right + SAFE_TOLERANCE_PX) {
      violations.push(`right=${round1(rect.right)} > ${bounds.right}`);
    }
    if (rect.top < bounds.top - SAFE_TOLERANCE_PX) {
      violations.push(`top=${round1(rect.top)} < ${bounds.top}`);
    }
    if (rect.bottom > bounds.bottom + SAFE_TOLERANCE_PX) {
      violations.push(`bottom=${round1(rect.bottom)} > ${bounds.bottom}`);
    }
    if (violations.length > 0) {
      issues.push({
        code: 'offstage',
        path,
        selector,
        detail: `outside safe area (${violations.join(', ')})`,
      });
    }

    // 4. small-text — computed font size below minimum (24px text, 22px code)
    if (isTextKind && hasVisibleText(el)) {
      const fontSize = parseFloat(cs.fontSize);
      const explicitMin = parseFloat(el.getAttribute('data-lx-min-font'));
      const minFont = Number.isFinite(explicitMin)
        ? Math.max(22, explicitMin)
        : kind === 'code'
          ? 22
          : 24;
      if (Number.isFinite(fontSize) && fontSize < minFont - 0.1) {
        issues.push({
          code: 'small-text',
          path,
          selector,
          detail: `font-size=${round1(fontSize)}px < minimum ${minFont}px`,
        });
      }
    }

    // 5. low-contrast — WCAG contrast ratio < 4.5 against effective composited background
    if (isTextKind && hasVisibleText(el)) {
      const fg = parseColor(cs.color);
      if (fg) {
        const bg = getEffectiveBackground(el, stageEl);
        const ratio = wcagContrast(fg, bg);
        if (ratio < MIN_CONTRAST_RATIO) {
          issues.push({
            code: 'low-contrast',
            path,
            selector,
            detail: `contrast=${ratio.toFixed(2)} < ${MIN_CONTRAST_RATIO} (fg=${formatRgb(fg)} on bg=${formatRgb(bg)})`,
          });
        }
      }
    }
  }

  // 6. overlap — any two non-ancestor/descendant checked elements intersect > 2px in both axes
  for (let i = 0; i < visible.length; i++) {
    const a = visible[i];
    if (a.el.getAttribute('data-lx-overlap') === 'ignore') continue;
    for (let j = i + 1; j < visible.length; j++) {
      const b = visible[j];
      if (b.el.getAttribute('data-lx-overlap') === 'ignore') continue;
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;

      const interW = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const interH = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);

      if (interW > OVERLAP_TOLERANCE_PX && interH > OVERLAP_TOLERANCE_PX) {
        issues.push({
          code: 'overlap',
          path: a.path || b.path,
          selector: `${a.selector} <-> ${b.selector}`,
          detail: `overlap of ${round1(interW)}x${round1(interH)}px (> ${OVERLAP_TOLERANCE_PX}px threshold)`,
        });
      }
    }
  }

  return { issues };
}
