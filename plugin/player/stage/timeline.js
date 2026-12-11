/**
 * Pure, deterministic, time-driven timeline engine for Live Explainer stage.
 * Zero timers, zero requestAnimationFrame, zero CSS transitions/animations,
 * zero randomness or wall-clock reads.
 *
 * Every call to seek(ms) evaluates all style/attribute/class tracks strictly
 * as a mathematical function of `ms`, guaranteeing identical DOM state
 * regardless of previous seek history.
 */

// ---------------------------------------------------------------------------
// Cubic-bezier easing solver (deterministic Newton-Raphson + bisection)
// ---------------------------------------------------------------------------

const NAMED_EASES = {
  linear: null,
  out: [0.16, 1, 0.3, 1],
  inOut: [0.4, 0, 0.2, 1],
  'in-out': [0.4, 0, 0.2, 1],
  in: [0.4, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  'ease-out': [0.16, 1, 0.3, 1],
  'ease-in-out': [0.4, 0, 0.2, 1],
};

function cubicCoord(u, p1, p2) {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function cubicDeriv(u, p1, p2) {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

export function createBezier(x1, y1, x2, y2) {
  if (x1 === y1 && x2 === y2) return (t) => t;
  return function bezier(t) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let u = t;
    for (let i = 0; i < 6; i++) {
      const err = cubicCoord(u, x1, x2) - t;
      if (Math.abs(err) < 1e-6) break;
      const d = cubicDeriv(u, x1, x2);
      if (Math.abs(d) < 1e-6) break;
      u -= err / d;
      if (u < 0) u = 0;
      else if (u > 1) u = 1;
    }
    if (Math.abs(cubicCoord(u, x1, x2) - t) >= 1e-6) {
      let lo = 0;
      let hi = 1;
      u = t;
      for (let i = 0; i < 20; i++) {
        const val = cubicCoord(u, x1, x2);
        if (Math.abs(val - t) < 1e-6) break;
        if (val < t) lo = u;
        else hi = u;
        u = 0.5 * (lo + hi);
      }
    }
    return cubicCoord(u, y1, y2);
  };
}

export function resolveEase(ease) {
  if (typeof ease === 'function') return ease;
  if (!ease || ease === 'linear') return (t) => t;
  if (Object.prototype.hasOwnProperty.call(NAMED_EASES, ease)) {
    const pts = NAMED_EASES[ease];
    return pts ? createBezier(pts[0], pts[1], pts[2], pts[3]) : (t) => t;
  }
  const m = String(ease).match(
    /^cubic-bezier\(\s*([-+]?[\d.]+)\s*,\s*([-+]?[\d.]+)\s*,\s*([-+]?[\d.]+)\s*,\s*([-+]?[\d.]+)\s*\)$/i
  );
  if (m) {
    return createBezier(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]));
  }
  return createBezier(0.16, 1, 0.3, 1);
}

// ---------------------------------------------------------------------------
// Value parsers & deterministic interpolators
// ---------------------------------------------------------------------------

const COLOR_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'fill',
  'stroke',
]);

const NUMERIC_PROPS = new Set([
  'opacity',
  'stroke-dashoffset',
  'stroke-opacity',
  'fill-opacity',
  'flex-grow',
  'flex-shrink',
  'z-index',
]);

export function toCssProp(prop) {
  if (prop.startsWith('--') || prop.includes('-')) return prop;
  return prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function fmtNum(n) {
  if (Math.abs(n) < 1e-6) return '0';
  return Number(n.toFixed(4)).toString();
}

export function parseRgba(str) {
  if (str == null) return null;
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
  return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), a];
}

function parseLength(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return { n: val, unit: '' };
  }
  const m = String(val).trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/i);
  if (!m) return null;
  return { n: parseFloat(m[1]), unit: m[2] || '' };
}

function parseTransformFns(str) {
  const s = String(str ?? '').trim();
  if (!s || s === 'none') return [];
  const fns = [];
  const re = /([a-zA-Z0-9]+)\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const name = m[1];
    const args = m[2].split(',').map((part) => parseLength(part.trim()));
    if (args.some((a) => !a)) return null;
    fns.push({ name, args });
  }
  return fns.length ? fns : null;
}

function identityFn(fn) {
  const isScale = fn.name === 'scale' || fn.name === 'scaleX' || fn.name === 'scaleY';
  return {
    name: fn.name,
    args: fn.args.map((a) => ({ n: isScale ? 1 : 0, unit: a.unit })),
  };
}

function formatTransform(fns) {
  if (!fns.length) return 'none';
  return fns
    .map((fn) => `${fn.name}(${fn.args.map((a) => `${fmtNum(a.n)}${a.unit}`).join(', ')})`)
    .join(' ');
}

function parseInset(str) {
  const m = String(str ?? '').trim().match(/^inset\(([^)]+)\)$/i);
  if (!m) return null;
  const parts = m[1].trim().split(/\s+/).map(parseLength);
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => !p)) return null;
  if (parts.length === 1) return [parts[0], parts[0], parts[0], parts[0]];
  if (parts.length === 2) return [parts[0], parts[1], parts[0], parts[1]];
  if (parts.length === 3) return [parts[0], parts[1], parts[2], parts[1]];
  return parts;
}

export function interpolateValue(cssProp, fromVal, toVal, p) {
  if (p <= 0) return String(fromVal);
  if (p >= 1) return String(toVal);

  // 1. Transform interpolation
  if (cssProp === 'transform') {
    let a = parseTransformFns(fromVal);
    let b = parseTransformFns(toVal);
    if (a && b) {
      if (a.length === 0 && b.length > 0) a = b.map(identityFn);
      else if (b.length === 0 && a.length > 0) b = a.map(identityFn);
      if (a.length === b.length && a.every((fn, i) => fn.name === b[i].name && fn.args.length === b[i].args.length)) {
        const blended = a.map((fn, i) => ({
          name: fn.name,
          args: fn.args.map((arg, j) => {
            const target = b[i].args[j];
            const unit = target.unit || arg.unit;
            return { n: arg.n + (target.n - arg.n) * p, unit };
          }),
        }));
        return formatTransform(blended);
      }
    }
    return p < 1 ? String(fromVal) : String(toVal);
  }

  // 2. Color interpolation
  if (COLOR_PROPS.has(cssProp)) {
    const ca = parseRgba(fromVal);
    const cb = parseRgba(toVal);
    if (ca && cb) {
      const r = Math.round(ca[0] + (cb[0] - ca[0]) * p);
      const g = Math.round(ca[1] + (cb[1] - ca[1]) * p);
      const b = Math.round(ca[2] + (cb[2] - ca[2]) * p);
      const a = ca[3] + (cb[3] - ca[3]) * p;
      return `rgba(${r}, ${g}, ${b}, ${fmtNum(a)})`;
    }
    return p < 1 ? String(fromVal) : String(toVal);
  }

  // 3. clip-path: inset(...)
  if (cssProp === 'clip-path') {
    const ia = parseInset(fromVal);
    const ib = parseInset(toVal);
    if (ia && ib && ia.every((v, i) => v.unit === ib[i].unit || v.n === 0 || ib[i].n === 0)) {
      const vals = ia.map((v, i) => {
        const unit = ib[i].unit || v.unit;
        return `${fmtNum(v.n + (ib[i].n - v.n) * p)}${unit}`;
      });
      return `inset(${vals.join(' ')})`;
    }
    return p < 1 ? String(fromVal) : String(toVal);
  }

  // 4. Numeric or length interpolation
  const la = parseLength(fromVal);
  const lb = parseLength(toVal);
  if (la && lb && (la.unit === lb.unit || la.n === 0 || lb.n === 0)) {
    const unit = lb.unit || la.unit;
    const val = la.n + (lb.n - la.n) * p;
    if (NUMERIC_PROPS.has(cssProp) && !unit) return fmtNum(val);
    return `${fmtNum(val)}${unit}`;
  }

  // 5. Fallback discrete step
  return p < 1 ? String(fromVal) : String(toVal);
}

function defaultForProp(cssProp, el) {
  if (cssProp === 'opacity' || cssProp === 'stroke-opacity' || cssProp === 'fill-opacity') return '1';
  if (cssProp === 'transform') return 'none';
  if (cssProp === 'stroke-dashoffset') return '0';
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && el && el.nodeType === 1) {
    try {
      const computed = window.getComputedStyle(el).getPropertyValue(cssProp);
      if (computed) return computed.trim();
    } catch {
      // ignore detached / mock elements
    }
  }
  return '';
}

function setStyleProp(el, cssProp, value) {
  if (!el || !el.style) return;
  if (value === '' || value == null) {
    if (typeof el.style.removeProperty === 'function') {
      el.style.removeProperty(cssProp);
    } else {
      el.style[cssProp] = '';
    }
    return;
  }
  if (typeof el.style.setProperty === 'function') {
    el.style.setProperty(cssProp, String(value));
  } else {
    el.style[cssProp] = String(value);
  }
}

function getInlineStyleProp(el, cssProp) {
  if (!el || !el.style) return '';
  if (typeof el.style.getPropertyValue === 'function') {
    return el.style.getPropertyValue(cssProp) || '';
  }
  return el.style[cssProp] || '';
}

// ---------------------------------------------------------------------------
// Keyframe normalization
// ---------------------------------------------------------------------------

function normalizeKeyframes(keyframes) {
  /** @type {Array<{ cssProp: string, from: string|null, to: string }>} */
  const entries = [];

  if (Array.isArray(keyframes)) {
    if (keyframes.length === 0) return entries;
    if (keyframes.length === 1) {
      for (const [prop, val] of Object.entries(keyframes[0])) {
        if (val == null) continue;
        entries.push({ cssProp: toCssProp(prop), from: null, to: String(val) });
      }
      return entries;
    }
    const first = keyframes[0] || {};
    const last = keyframes[keyframes.length - 1] || {};
    const keys = new Set([...Object.keys(first), ...Object.keys(last)]);
    for (const prop of keys) {
      if (last[prop] == null) continue;
      entries.push({
        cssProp: toCssProp(prop),
        from: first[prop] != null ? String(first[prop]) : null,
        to: String(last[prop]),
      });
    }
    return entries;
  }

  if (keyframes && typeof keyframes === 'object') {
    for (const [prop, val] of Object.entries(keyframes)) {
      if (val == null) continue;
      const cssProp = toCssProp(prop);
      if (Array.isArray(val)) {
        if (val.length >= 2) {
          entries.push({ cssProp, from: String(val[0]), to: String(val[val.length - 1]) });
        } else if (val.length === 1) {
          entries.push({ cssProp, from: null, to: String(val[0]) });
        }
      } else {
        entries.push({ cssProp, from: null, to: String(val) });
      }
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Timeline factory
// ---------------------------------------------------------------------------

export function createTimeline() {
  /** @type {Map<Element, Map<string, { el: Element, cssProp: string, initialInline: string, baseline: string|null, segments: Array<any> }>>} */
  const styleTracks = new Map();
  /** @type {Array<{ el: Element, name: string, value: string, at: number, until: number, initial: string|null }>} */
  const attrTracks = [];
  /** @type {Array<{ el: Element, className: string, at: number, until: number, initial: boolean }>} */
  const classTracks = [];
  /** @type {Array<(ms: number) => void>} */
  const customHandlers = [];

  let orderCounter = 0;
  let compiled = false;

  function getTrack(el, cssProp) {
    let byProp = styleTracks.get(el);
    if (!byProp) {
      byProp = new Map();
      styleTracks.set(el, byProp);
    }
    let track = byProp.get(cssProp);
    if (!track) {
      track = {
        el,
        cssProp,
        initialInline: getInlineStyleProp(el, cssProp),
        baseline: null,
        segments: [],
      };
      byProp.set(cssProp, track);
    }
    return track;
  }

  function addSegment(el, cssProp, seg) {
    compiled = false;
    const track = getTrack(el, cssProp);
    track.segments.push({ ...seg, order: orderCounter++ });
  }

  function compileTrack(track) {
    track.segments.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.order - b.order));
    if (track.baseline === null) {
      track.baseline = track.initialInline || defaultForProp(track.cssProp, track.el);
    }
    // Pre-resolve chained `from` values cleanly in chronological order so
    // evaluating at any time `t` is completely history-independent.
    for (let i = 0; i < track.segments.length; i++) {
      const seg = track.segments[i];
      if (seg.isSet) {
        seg.resolvedFrom = seg.to;
        continue;
      }
      if (seg.from !== null) {
        seg.resolvedFrom = seg.from;
      } else if (i === 0) {
        seg.resolvedFrom = track.baseline;
      } else {
        seg.resolvedFrom = evalTrackPrefix(track, i - 1, seg.at);
      }
    }
  }

  function evalSegment(cssProp, seg, t) {
    if (seg.isSet || seg.duration <= 0) return seg.to;
    if (t <= seg.at) return seg.resolvedFrom;
    const end = seg.at + seg.duration;
    if (t >= end) return seg.to;
    const raw = (t - seg.at) / seg.duration;
    const eased = seg.easeFn(raw);
    return interpolateValue(cssProp, seg.resolvedFrom, seg.to, eased);
  }

  function evalTrackPrefix(track, maxIdx, t) {
    const segs = track.segments;
    if (maxIdx < 0) return track.baseline;
    if (t < segs[0].at) {
      return !segs[0].isSet && segs[0].from !== null ? segs[0].from : track.initialInline;
    }
    let activeIdx = 0;
    for (let i = 0; i <= maxIdx; i++) {
      if (segs[i].at <= t) activeIdx = i;
      else break;
    }
    return evalSegment(track.cssProp, segs[activeIdx], t);
  }

  function compile() {
    if (compiled) return;
    for (const byProp of styleTracks.values()) {
      for (const track of byProp.values()) {
        compileTrack(track);
      }
    }
    compiled = true;
  }

  const tl = {
    /**
     * Animate one or more style properties on `el`.
     * @param {Element} el
     * @param {object|Array<object>} keyframes
     * @param {{ at?: number, duration?: number, ease?: string|Function }} [opts]
     */
    to(el, keyframes, { at = 0, duration = 500, ease = 'out' } = {}) {
      if (!el) return tl;
      const items = normalizeKeyframes(keyframes);
      const easeFn = resolveEase(ease);
      const startAt = Number(at) || 0;
      const dur = Math.max(0, Number(duration) || 0);
      for (const item of items) {
        addSegment(el, item.cssProp, {
          at: startAt,
          duration: dur,
          from: item.from,
          to: item.to,
          easeFn,
          isSet: dur === 0 && item.from === null,
        });
      }
      return tl;
    },

    /**
     * Apply discrete styles at time `at`. Seeking before `at` restores the
     * element's initial inline style for each affected property.
     */
    set(el, styles, { at = 0 } = {}) {
      if (!el || !styles) return tl;
      const startAt = Number(at) || 0;
      for (const [prop, val] of Object.entries(styles)) {
        if (val == null) continue;
        addSegment(el, toCssProp(prop), {
          at: startAt,
          duration: 0,
          from: null,
          to: String(val),
          easeFn: (x) => x,
          isSet: true,
        });
      }
      return tl;
    },

    /**
     * Deterministically toggle an attribute during [at, until).
     */
    toggleAttr(el, name, value = 'true', { at = 0, until = Infinity } = {}) {
      if (!el) return tl;
      const initial = typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
      attrTracks.push({
        el,
        name,
        value: String(value),
        at: Number(at) || 0,
        until: Number.isFinite(until) ? until : Infinity,
        initial,
      });
      return tl;
    },

    /**
     * Deterministically toggle a CSS class during [at, until).
     */
    toggleClass(el, className, { at = 0, until = Infinity } = {}) {
      if (!el) return tl;
      const initial = el.classList ? el.classList.contains(className) : false;
      classTracks.push({
        el,
        className,
        at: Number(at) || 0,
        until: Number.isFinite(until) ? until : Infinity,
        initial,
      });
      return tl;
    },

    /**
     * Standard entrance: opacity 0->1 + gentle rise (clamped <= 32px, scale <= 1.04).
     */
    enter(el, { at = 0, duration = 560, y = 24, x = 0, scale = 1, ease = 'out' } = {}) {
      if (!el) return tl;
      const clampedY = Math.max(-32, Math.min(32, Number(y) || 0));
      const clampedX = Math.max(-32, Math.min(32, Number(x) || 0));
      const clampedScale = Math.max(0.92, Math.min(1.04, Number(scale) || 1));

      const fromParts = [];
      const toParts = [];
      if (clampedX !== 0) {
        fromParts.push(`translateX(${clampedX}px)`);
        toParts.push('translateX(0px)');
      }
      if (clampedY !== 0) {
        fromParts.push(`translateY(${clampedY}px)`);
        toParts.push('translateY(0px)');
      }
      if (clampedScale !== 1) {
        fromParts.push(`scale(${clampedScale})`);
        toParts.push('scale(1)');
      }

      const kf = { opacity: [0, 1] };
      if (fromParts.length) {
        kf.transform = [fromParts.join(' '), toParts.join(' ')];
      }
      return tl.to(el, kf, { at, duration, ease });
    },

    /**
     * Focus dimming helper (default 0.35 over 300ms).
     */
    dim(el, opacity = 0.35, { at = 0, duration = 300, ease = 'out' } = {}) {
      if (!el) return tl;
      return tl.to(el, { opacity: Number(opacity) }, { at, duration, ease });
    },

    /**
     * SVG path stroke draw-in helper (for diagram edges and decorative paths).
     */
    drawStroke(svgEl, length, { at = 0, duration = 450, ease = 'out' } = {}) {
      if (!svgEl) return tl;
      const len = Math.max(1, Number(length) || 1);
      tl.set(svgEl, { strokeDasharray: String(len) }, { at: 0 });
      tl.to(svgEl, { opacity: [0, 1] }, { at, duration: Math.min(80, Math.max(1, duration)), ease: 'linear' });
      return tl.to(svgEl, { strokeDashoffset: [len, 0] }, { at, duration, ease });
    },

    /**
     * Crisp horizontal rule draw-in from the left edge.
     */
    revealRule(el, { at = 0, duration = 550, ease = 'out' } = {}) {
      if (!el) return tl;
      tl.set(el, { transformOrigin: 'left center' }, { at: 0 });
      return tl.to(
        el,
        {
          opacity: [0, 1],
          transform: ['scaleX(0)', 'scaleX(1)'],
        },
        { at, duration, ease }
      );
    },

    /**
     * Register a pure deterministic callback invoked on every seek(ms).
     */
    onSeek(fn) {
      if (typeof fn === 'function') customHandlers.push(fn);
      return tl;
    },

    /**
     * Pre-compile all tracks before the first seek.
     */
    compile,

    /**
     * Put every tracked element at its exact deterministic state for time `ms`.
     */
    seek(ms) {
      compile();
      const t = Number.isFinite(ms) ? ms : 0;

      for (const byProp of styleTracks.values()) {
        for (const track of byProp.values()) {
          if (track.segments.length === 0) continue;
          const val = evalTrackPrefix(track, track.segments.length - 1, t);
          setStyleProp(track.el, track.cssProp, val);
        }
      }

      // Attributes: group by (el, name) so multiple windows on one element compose cleanly.
      if (attrTracks.length > 0) {
        const activeAttrs = new Map();
        for (const item of attrTracks) {
          let byName = activeAttrs.get(item.el);
          if (!byName) {
            byName = new Map();
            activeAttrs.set(item.el, byName);
          }
          if (!byName.has(item.name)) {
            byName.set(item.name, item.initial);
          }
          if (t >= item.at && t < item.until) {
            byName.set(item.name, item.value);
          }
        }
        for (const [el, byName] of activeAttrs.entries()) {
          for (const [name, val] of byName.entries()) {
            if (val === null) el.removeAttribute(name);
            else el.setAttribute(name, val);
          }
        }
      }

      // Classes: deterministic toggle across windows.
      if (classTracks.length > 0) {
        const activeClasses = new Map();
        for (const item of classTracks) {
          let byCls = activeClasses.get(item.el);
          if (!byCls) {
            byCls = new Map();
            activeClasses.set(item.el, byCls);
          }
          if (!byCls.has(item.className)) {
            byCls.set(item.className, item.initial);
          }
          if (t >= item.at && t < item.until) {
            byCls.set(item.className, true);
          }
        }
        for (const [el, byCls] of activeClasses.entries()) {
          if (!el.classList) continue;
          for (const [cls, active] of byCls.entries()) {
            el.classList.toggle(cls, active);
          }
        }
      }

      for (const fn of customHandlers) {
        fn(t);
      }
    },
  };

  return tl;
}
