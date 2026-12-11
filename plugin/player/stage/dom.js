/**
 * Safe DOM helpers for Live Explainer stage & scenes.
 * Every text value reaches the DOM strictly via textContent / TextNode.
 * Never uses HTML string parsing or dynamic evaluation.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Create an HTML or SVG element with declarative properties and children.
 * @param {string} tag
 * @param {object} [props]
 * @param {...any} children
 * @returns {Element}
 */
export function h(tag, props, ...children) {
  const opts = props && typeof props === 'object' && !Array.isArray(props) && !isNode(props)
    ? props
    : null;
  const childList = opts ? children : [props, ...children];

  const useSvg = opts && (opts.ns === 'svg' || opts.ns === SVG_NS);
  const el = useSvg
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);

  if (opts) {
    const cls = opts.class ?? opts.className;
    if (cls != null && cls !== false && cls !== '') {
      el.setAttribute('class', Array.isArray(cls) ? cls.filter(Boolean).join(' ') : String(cls));
    }

    if (opts.attrs && typeof opts.attrs === 'object') {
      for (const [k, v] of Object.entries(opts.attrs)) {
        if (v == null || v === false) continue;
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }

    if (opts.dataset && typeof opts.dataset === 'object') {
      for (const [k, v] of Object.entries(opts.dataset)) {
        if (v == null) continue;
        el.dataset[k] = String(v);
      }
    }

    if (opts.check != null) {
      el.setAttribute('data-lx-check', String(opts.check));
    }
    if (opts.path != null) {
      el.setAttribute('data-lx-path', String(opts.path));
    }
    if (opts.minFont != null) {
      el.setAttribute('data-lx-min-font', String(opts.minFont));
    }
    if (opts.region != null) {
      el.setAttribute('data-lx-region', String(opts.region));
    }
    if (opts.dir != null) {
      el.setAttribute('dir', String(opts.dir));
    }

    if (opts.style && typeof opts.style === 'object') {
      for (const [k, v] of Object.entries(opts.style)) {
        if (v == null) continue;
        if (k.startsWith('--') || k.includes('-')) {
          el.style.setProperty(k, String(v));
        } else {
          el.style[k] = String(v);
        }
      }
    }

    if (opts.text != null) {
      el.textContent = String(opts.text);
    }
  }

  appendChildren(el, childList);
  return el;
}

/**
 * Shorthand for creating an SVG element in the W3C SVG namespace.
 */
export function svg(tag, props, ...children) {
  const opts = props && typeof props === 'object' && !Array.isArray(props) && !isNode(props)
    ? { ...props, ns: 'svg' }
    : { ns: 'svg' };
  const childList = props && typeof props === 'object' && !Array.isArray(props) && !isNode(props)
    ? children
    : [props, ...children];
  return h(tag, opts, ...childList);
}

/**
 * Safely parse display text containing `inline code` spans into a DocumentFragment.
 * Uses only TextNodes and <code> elements with textContent.
 * Works both with `parent.appendChild(richText(str))` and `h('p', {}, richText(str))`.
 * @param {string} text
 * @param {{ codeClass?: string }} [opts]
 * @returns {DocumentFragment}
 */
export function richText(text, { codeClass = 'lx-inline-code' } = {}) {
  const str = String(text ?? '');
  const frag = document.createDocumentFragment();
  let cursor = 0;

  while (cursor < str.length) {
    const open = str.indexOf('`', cursor);
    if (open === -1) {
      frag.appendChild(document.createTextNode(str.slice(cursor)));
      break;
    }
    const close = str.indexOf('`', open + 1);
    if (close === -1 || close === open + 1) {
      // Unmatched or empty backticks: render literally as text.
      frag.appendChild(document.createTextNode(str.slice(cursor, open + 1)));
      cursor = open + 1;
      continue;
    }
    if (open > cursor) {
      frag.appendChild(document.createTextNode(str.slice(cursor, open)));
    }
    const codeEl = document.createElement('code');
    if (codeClass) codeEl.setAttribute('class', codeClass);
    codeEl.textContent = str.slice(open + 1, close);
    frag.appendChild(codeEl);
    cursor = close + 1;
  }

  return frag;
}

/**
 * Remove all children from an element without assigning markup.
 */
export function clearEl(el) {
  if (el && typeof el.replaceChildren === 'function') {
    el.replaceChildren();
  } else if (el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }
}

function isNode(val) {
  return val != null && typeof val === 'object' && typeof val.nodeType === 'number';
}

function appendChildren(parent, list) {
  for (const item of list) {
    if (item == null || item === false || item === true) continue;
    if (Array.isArray(item)) {
      appendChildren(parent, item);
    } else if (isNode(item)) {
      parent.appendChild(item);
    } else {
      parent.appendChild(document.createTextNode(String(item)));
    }
  }
}

// Attach helpers directly on `h` for single-argument convenience in build({ h }).
h.svg = svg;
h.richText = richText;
h.SVG_NS = SVG_NS;
h.clear = clearEl;
