/**
 * Live Explainer Stage Runtime.
 * Renders one validated scene at an exact timestamp `ms` as a pure function of time.
 *
 * Exports:
 *   - registerScene(type, { build })
 *   - getRegisteredScenes()
 *   - ensureScenesLoaded()
 *   - createStage(container, { captions = true } = {})
 *
 * Standalone mode (stage.html):
 *   When loaded by stage.html (`[data-lx-stage-standalone]`), auto-initializes
 *   `window.__lx = { ready, readyPromise, load, seek, measure, setCaptions, durationMs }`
 *   with zero inline scripts (CSP `script-src 'self'` compliant).
 */

import { h, clearEl } from './dom.js';
import { createTimeline } from './timeline.js';
import { createCaptionsOverlay } from './captions.js';
import { measureStage } from './measure.js';

export const STAGE_WIDTH = 1920;
export const STAGE_HEIGHT = 1080;
export const SAFE_WIDTH = 1680;
export const SAFE_HEIGHT = 814;
export const FADE_IN_MS = 350;
export const FADE_OUT_MS = 250;

const BUILTIN_SCENE_TYPES = [
  'title',
  'section',
  'bullets',
  'compare',
  'callout',
  'recap',
  'code',
  'filetree',
  'diagram',
  'steps',
];

/** @type {Map<string, { build: Function }>} */
const registry = new Map();
let preloadPromise = null;

/**
 * Register a scene renderer for a given scene type.
 * @param {string} type
 * @param {{ build: Function }} handler
 */
export function registerScene(type, handler) {
  if (!type || typeof type !== 'string') {
    throw new Error('registerScene requires a non-empty string scene type');
  }
  if (!handler || typeof handler.build !== 'function') {
    throw new Error(`registerScene("${type}") requires a { build } function`);
  }
  registry.set(type, handler);
}

/**
 * List currently registered scene types.
 */
export function getRegisteredScenes() {
  return Array.from(registry.keys());
}

/**
 * Ensure all built-in scene modules are imported and registered.
 */
export function ensureScenesLoaded() {
  if (!preloadPromise) {
    preloadPromise = Promise.allSettled(
      BUILTIN_SCENE_TYPES.map((type) =>
        registry.has(type) ? Promise.resolve() : import(`./scenes/${type}.js`)
      )
    ).then((results) => {
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 'rejected') {
          const type = BUILTIN_SCENE_TYPES[i];
          const err = results[i].reason;
          // Log load failures clearly for diagnostics without crashing other scenes.
          if (typeof console !== 'undefined' && console.warn) {
            console.warn(`[stage] scene module "${type}" failed to load:`, err?.message || err);
          }
        }
      }
    });
  }
  return preloadPromise;
}

async function ensureSceneTypeLoaded(type) {
  if (registry.has(type)) return;
  await ensureScenesLoaded();
  if (registry.has(type)) return;
  if (BUILTIN_SCENE_TYPES.includes(type)) {
    await import(`./scenes/${type}.js`);
  }
}

function buildKicker(meta) {
  const filmTitle = typeof meta?.filmTitle === 'string' ? meta.filmTitle.trim() : '';
  const chapterTitle = typeof meta?.chapterTitle === 'string' ? meta.chapterTitle.trim() : '';
  if (!filmTitle && !chapterTitle) return null;

  const children = [];
  if (filmTitle) {
    children.push(h('span', { class: 'lx-kicker-film', text: filmTitle }));
  }
  if (filmTitle && chapterTitle) {
    children.push(h('span', { class: 'lx-kicker-sep', text: '·', attrs: { 'aria-hidden': 'true' } }));
  }
  if (chapterTitle) {
    children.push(h('span', { class: 'lx-kicker-chapter', text: chapterTitle }));
  }

  return h('div', {
    class: 'lx-kicker',
    check: 'text',
    region: 'kicker',
    path: '/chapter',
  }, ...children);
}

/**
 * Create a stage renderer mounted inside `container`.
 * @param {Element} container
 * @param {{ captions?: boolean }} [opts]
 */
export function createStage(container, { captions = true } = {}) {
  if (!container) {
    throw new Error('createStage requires a container element');
  }

  let captionsEnabled = Boolean(captions);
  let currentRecord = null;
  let currentDurationMs = 0;
  let currentTimeline = null;
  let currentCaptions = null;
  let currentTimeMs = 0;

  clearEl(container);
  const stageEl = h('div', { class: 'lx-stage' });
  container.appendChild(stageEl);

  async function load(record) {
    if (!record || typeof record !== 'object') {
      throw new Error('stage.load(record) requires a scene record object');
    }
    const type = record.type;
    await ensureSceneTypeLoaded(type);

    const handler = registry.get(type);
    if (!handler) {
      throw new Error(`Unknown or unregistered scene type: "${type}"`);
    }

    clearEl(stageEl);

    const spec = record.spec || {};
    const timing = record.timing || { durationMs: 4000, beats: [] };
    const durationMs = Math.max(0, Number(timing.durationMs) || 0);
    const meta = {
      filmTitle: record.meta?.filmTitle || '',
      chapterTitle: record.meta?.chapterTitle || '',
    };

    const sceneLayer = h('div', { class: 'lx-scene-layer' });
    const sceneRoot = h('div', { class: `lx-scene-root lx-scene-${type}` });

    // Persistent top-left kicker on all non-title scenes
    if (type !== 'title') {
      const kickerEl = buildKicker(meta);
      if (kickerEl) sceneLayer.appendChild(kickerEl);
    }

    sceneLayer.appendChild(sceneRoot);

    const captionsOverlay = createCaptionsOverlay({
      timing,
      spec,
      enabled: captionsEnabled,
    });
    sceneLayer.appendChild(captionsOverlay.el);
    stageEl.appendChild(sceneLayer);

    const tl = createTimeline();

    // Build scene DOM and register animations on `tl`.
    handler.build({
      el: sceneRoot,
      spec,
      timing,
      tl,
      h,
      meta,
      record,
      safeWidth: SAFE_WIDTH,
      safeHeight: SAFE_HEIGHT,
    });

    // Scene-level fade-in (first 350ms) and fade-out (last 250ms) inside its own duration.
    if (durationMs > 0) {
      const fadeInDur = Math.min(FADE_IN_MS, durationMs * 0.4);
      const fadeOutDur = Math.min(FADE_OUT_MS, durationMs * 0.4);
      const fadeOutStart = Math.max(fadeInDur, durationMs - fadeOutDur);

      tl.to(sceneLayer, { opacity: [0, 1] }, { at: 0, duration: fadeInDur, ease: 'out' });
      tl.to(sceneLayer, { opacity: [1, 0] }, { at: fadeOutStart, duration: fadeOutDur, ease: 'inOut' });
    } else {
      tl.set(sceneLayer, { opacity: 1 }, { at: 0 });
    }

    tl.compile();

    currentRecord = record;
    currentDurationMs = durationMs;
    currentTimeline = tl;
    currentCaptions = captionsOverlay;
    currentTimeMs = 0;

    // Position deterministically at t = 0 immediately after load.
    seek(0);
  }

  function seek(ms) {
    const t = Number.isFinite(Number(ms)) ? Number(ms) : 0;
    currentTimeMs = t;
    if (currentTimeline) {
      currentTimeline.seek(t);
    }
    if (currentCaptions) {
      currentCaptions.seek(t);
    }
  }

  function measure() {
    return measureStage(stageEl);
  }

  function setCaptions(enabled) {
    captionsEnabled = Boolean(enabled);
    if (currentCaptions) {
      currentCaptions.setEnabled(captionsEnabled);
      currentCaptions.seek(currentTimeMs);
    }
  }

  function getSampleTimes() {
    if (!currentRecord) return [0];
    const times = new Set();
    const durationMs = Math.max(0, Number(currentDurationMs) || 0);

    // Every caption chunk midpoint across all beats (A10)
    if (currentCaptions && typeof currentCaptions.getSampleTimes === 'function') {
      for (const ms of currentCaptions.getSampleTimes(durationMs)) {
        times.add(ms);
      }
    }

    // Every beat's endMs
    const beats = Array.isArray(currentRecord.timing?.beats) ? currentRecord.timing.beats : [];
    for (const beat of beats) {
      const endMs = Number(beat?.endMs);
      if (Number.isFinite(endMs)) {
        times.add(Math.max(0, Math.min(durationMs, Math.round(endMs))));
      }
    }

    // Last fully opaque frame before 250ms fade-out + final durationMs
    if (durationMs > 0) {
      times.add(Math.max(0, Math.round(durationMs - 260)));
      times.add(Math.round(durationMs));
    } else {
      times.add(0);
    }

    return Array.from(times).sort((a, b) => a - b);
  }

  return {
    load,
    seek,
    measure,
    setCaptions,
    getSampleTimes,
    get durationMs() {
      return currentDurationMs;
    },
    get record() {
      return currentRecord;
    },
    get element() {
      return stageEl;
    },
  };
}

// ---------------------------------------------------------------------------
// Standalone stage.html bootstrap (CSP-clean, zero inline scripts)
// ---------------------------------------------------------------------------

function initStandaloneIfPresent() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const host = document.querySelector('[data-lx-stage-standalone]');
  if (!host) return;

  const params = new URLSearchParams(window.location.search);
  const captionsParam = params.get('captions');
  const captionsEnabled = captionsParam !== '0' && captionsParam !== 'false';

  const stage = createStage(host, { captions: captionsEnabled });
  let isReady = false;

  const readyPromise = ensureScenesLoaded().then(() => {
    isReady = true;
  });

  window.__lx = {
    get ready() {
      return isReady;
    },
    readyPromise,
    async load(record) {
      await readyPromise;
      return stage.load(record);
    },
    seek(ms) {
      return stage.seek(ms);
    },
    measure() {
      return stage.measure();
    },
    setCaptions(enabled) {
      return stage.setCaptions(enabled);
    },
    getSampleTimes() {
      return stage.getSampleTimes();
    },
    get durationMs() {
      return stage.durationMs;
    },
    get registeredScenes() {
      return getRegisteredScenes();
    },
  };
}

initStandaloneIfPresent();
