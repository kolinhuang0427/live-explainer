// Pure DOM-free state machine for the live-explainer player.

export const PLAYER_STATES = Object.freeze({
  CONNECTING: 'connecting',
  WAITING_FIRST: 'waiting-first',
  NEEDS_GESTURE: 'needs-gesture',
  PLAYING: 'playing',
  PAUSED: 'paused',
  HOLDING: 'holding',
  ENDED: 'ended',
});

export const CHAPTER_STATUSES = Object.freeze({
  WATCHED: 'watched',
  PLAYING: 'playing',
  READY: 'ready',
  BEING_WRITTEN: 'being written',
  QUEUED: 'queued',
});

function sceneDurationMs(scene) {
  const d = scene?.timing?.durationMs;
  return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : 0;
}

export function getTotalDurationMs(scenes) {
  if (!Array.isArray(scenes)) return 0;
  let total = 0;
  for (const s of scenes) total += sceneDurationMs(s);
  return total;
}

export function mapSceneToGlobal(scenes, sceneIndex, scenePositionMs) {
  if (!Array.isArray(scenes) || scenes.length === 0 || sceneIndex < 0) return 0;
  const clampedIdx = Math.min(sceneIndex, scenes.length - 1);
  let offset = 0;
  for (let i = 0; i < clampedIdx; i++) {
    offset += sceneDurationMs(scenes[i]);
  }
  const dur = sceneDurationMs(scenes[clampedIdx]);
  const local = Math.max(0, Math.min(scenePositionMs || 0, dur));
  return offset + local;
}

export function mapGlobalToScene(scenes, globalMs) {
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return { sceneIndex: -1, scenePositionMs: 0, atEnd: false };
  }
  const total = getTotalDurationMs(scenes);
  const clamped = Math.max(0, Math.min(globalMs || 0, total));
  let acc = 0;
  for (let i = 0; i < scenes.length; i++) {
    const dur = sceneDurationMs(scenes[i]);
    const isLast = i === scenes.length - 1;
    if (clamped < acc + dur || isLast) {
      const local = Math.max(0, Math.min(clamped - acc, dur));
      return {
        sceneIndex: i,
        scenePositionMs: local,
        atEnd: total > 0 && clamped >= total,
      };
    }
    acc += dur;
  }
  return { sceneIndex: 0, scenePositionMs: 0, atEnd: false };
}

export function computeChapterStatuses({
  outline,
  scenes,
  filmStatus,
  activeSceneIndex,
  state,
  watchedIds,
}) {
  if (!Array.isArray(outline)) return [];
  const sceneList = Array.isArray(scenes) ? scenes : [];
  const activeScene = activeSceneIndex >= 0 && activeSceneIndex < sceneList.length
    ? sceneList[activeSceneIndex]
    : null;
  const activeChapterId = activeScene?.chapter ?? null;
  const isOpen = filmStatus !== 'finished';

  // Build per-chapter scene list and start/duration offsets
  const chapterOffsets = new Map();
  let runningMs = 0;
  for (let i = 0; i < sceneList.length; i++) {
    const s = sceneList[i];
    const dur = sceneDurationMs(s);
    let info = chapterOffsets.get(s.chapter);
    if (!info) {
      info = { startMs: runningMs, durationMs: 0, items: [] };
      chapterOffsets.set(s.chapter, info);
    }
    info.durationMs += dur;
    info.items.push({ scene: s, index: i });
    runningMs += dur;
  }

  // Determine which empty chapter is currently "being written":
  // the first chapter with 0 scenes that follows (or is at) the last chapter that has scenes.
  let lastPopulatedOutlineIdx = -1;
  for (let i = 0; i < outline.length; i++) {
    const info = chapterOffsets.get(outline[i].id);
    if (info && info.items.length > 0) lastPopulatedOutlineIdx = i;
  }
  let writingOutlineIdx = -1;
  if (isOpen) {
    for (let i = Math.max(0, lastPopulatedOutlineIdx + 1); i < outline.length; i++) {
      const info = chapterOffsets.get(outline[i].id);
      if (!info || info.items.length === 0) {
        writingOutlineIdx = i;
        break;
      }
    }
    // Fallback: if a middle chapter had 0 scenes while a later one was populated
    if (writingOutlineIdx === -1) {
      for (let i = 0; i < outline.length; i++) {
        const info = chapterOffsets.get(outline[i].id);
        if (!info || info.items.length === 0) {
          writingOutlineIdx = i;
          break;
        }
      }
    }
  }

  return outline.map((ch, idx) => {
    const info = chapterOffsets.get(ch.id);
    const items = info ? info.items : [];
    let status;

    if (items.length === 0) {
      status = idx === writingOutlineIdx ? CHAPTER_STATUSES.BEING_WRITTEN : CHAPTER_STATUSES.QUEUED;
    } else if (
      ch.id === activeChapterId &&
      (state === PLAYER_STATES.PLAYING ||
        state === PLAYER_STATES.PAUSED ||
        state === PLAYER_STATES.NEEDS_GESTURE)
    ) {
      status = CHAPTER_STATUSES.PLAYING;
    } else if (
      state === PLAYER_STATES.ENDED ||
      items.every(
        ({ scene, index }) =>
          watchedIds.has(scene.id) || (activeSceneIndex >= 0 && index < activeSceneIndex)
      )
    ) {
      status = CHAPTER_STATUSES.WATCHED;
    } else {
      status = CHAPTER_STATUSES.READY;
    }

    return {
      id: ch.id,
      title: ch.title,
      summary: ch.summary || '',
      status,
      sceneCount: items.length,
      startMs: info ? info.startMs : null,
      durationMs: info ? info.durationMs : 0,
    };
  });
}

export function formatExportProgress(exportState) {
  if (!exportState) return '';
  if (exportState.status === 'running') {
    const ev = exportState.progress;
    const isMuxing = exportState.phase === 'muxing' || (ev && ev.type === 'muxing');
    if (isMuxing) {
      return 'Finishing…';
    }
    const total = Number(exportState.totalCount) || 0;
    const completed = Math.max(0, Number(exportState.completedCount) || 0);
    if (total > 0) {
      return `Exporting ${Math.min(completed, total)}/${total}…`;
    }
    return 'Exporting…';
  }
  if (exportState.status === 'done') {
    return exportState.outPath ? `Saved to ${exportState.outPath}` : 'Export complete.';
  }
  if (exportState.status === 'error') {
    return exportState.error || 'Export failed.';
  }
  return '';
}

function normalizeExportState(raw, fallbackUrl = null, fallbackPath = null, hasExport = false, fallbackTotal = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validStatuses = new Set(['idle', 'running', 'done', 'error']);
  let status = validStatuses.has(src.status) ? src.status : 'idle';
  const exportUrl = src.exportUrl || fallbackUrl || null;
  const outPath = src.outPath || fallbackPath || null;
  if (status === 'idle' && hasExport && exportUrl) {
    status = 'done';
  }
  const totalCount =
    typeof src.totalCount === 'number' && src.totalCount >= 0
      ? src.totalCount
      : fallbackTotal;
  const completedCount =
    typeof src.completedCount === 'number' && src.completedCount >= 0
      ? src.completedCount
      : 0;
  const phase = typeof src.phase === 'string'
    ? src.phase
    : status === 'done'
      ? 'done'
      : status === 'error'
        ? 'error'
        : status === 'running'
          ? (src.progress?.type === 'muxing' ? 'muxing' : 'rendering')
          : 'idle';
  return {
    status,
    progress: src.progress ?? null,
    completedCount,
    totalCount,
    phase,
    exportUrl,
    outPath,
    error: typeof src.error === 'string' ? src.error : null,
  };
}

/**
 * Status line for the waiting screen. There is always one, so the line keeps its place
 * when a note comes or goes and when the outline appears below it.
 */
export function getWaitingStatusText({ note, outline } = {}) {
  if (note) return note;
  return outline?.length > 0
    ? 'Writing the opening scene'
    : 'Reading the project and writing the opening scene';
}

function normalizeFilm(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const scenes = Array.isArray(src.scenes) ? src.scenes.map((s) => ({ ...s })) : [];
  const hasExport = Boolean(src.hasExport);
  const exportUrl = src.exportUrl || null;
  const exportPath = typeof src.exportPath === 'string' ? src.exportPath : null;
  const exportState = normalizeExportState(src.exportState, exportUrl, exportPath, hasExport, scenes.length);
  return {
    id: src.id || '',
    title: src.title || '',
    subtitle: src.subtitle || '',
    status: src.status === 'finished' ? 'finished' : 'open',
    outline: Array.isArray(src.outline) ? src.outline.map((c) => ({ ...c })) : [],
    note: typeof src.note === 'string' ? src.note : '',
    scenes: Array.isArray(src.scenes) ? src.scenes.map((s) => ({ ...s })) : [],
    hasExport: hasExport || exportState.status === 'done',
    exportUrl: exportUrl || exportState.exportUrl || null,
    exportPath: exportPath || exportState.outPath || null,
    cliPath: typeof src.cliPath === 'string' ? src.cliPath : null,
    exportState,
  };
}

export function createPlayerState() {
  let state = PLAYER_STATES.CONNECTING;
  let film = normalizeFilm({});
  let activeSceneIndex = -1;
  let scenePositionMs = 0;
  const watchedIds = new Set();
  const exportCompletedKeys = new Set();

  function activeScene() {
    if (activeSceneIndex < 0 || activeSceneIndex >= film.scenes.length) return null;
    return film.scenes[activeSceneIndex];
  }

  function getChapters() {
    return computeChapterStatuses({
      outline: film.outline,
      scenes: film.scenes,
      filmStatus: film.status,
      activeSceneIndex,
      state,
      watchedIds,
    });
  }

  function getNextChapter() {
    const chapters = getChapters();
    const writing = chapters.find((c) => c.status === CHAPTER_STATUSES.BEING_WRITTEN);
    if (writing) return writing;
    const readyAfter = chapters.find((c) => c.status === CHAPTER_STATUSES.READY);
    if (readyAfter) return readyAfter;
    const cur = activeScene();
    if (cur) {
      const idx = chapters.findIndex((c) => c.id === cur.chapter);
      if (idx >= 0 && idx + 1 < chapters.length) return chapters[idx + 1];
      if (idx >= 0) return chapters[idx];
    }
    return chapters[0] || null;
  }

  function getSnapshot() {
    const cur = activeScene();
    const totalDurationMs = getTotalDurationMs(film.scenes);
    const positionMs = mapSceneToGlobal(film.scenes, activeSceneIndex, scenePositionMs);
    return {
      state,
      film: {
        ...film,
        outline: film.outline.map((c) => ({ ...c })),
        scenes: film.scenes,
      },
      activeSceneIndex,
      activeScene: cur,
      sceneId: cur?.id ?? null,
      scenePositionMs,
      positionMs,
      totalDurationMs,
      watchedIds: new Set(watchedIds),
      chapters: getChapters(),
      nextChapter: getNextChapter(),
    };
  }

  function loadFilm(filmData, { restoreSceneId, restorePositionMs } = {}) {
    film = normalizeFilm(filmData);
    watchedIds.clear();

    if (film.scenes.length === 0) {
      activeSceneIndex = -1;
      scenePositionMs = 0;
      state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.WAITING_FIRST;
      return { effect: state === PLAYER_STATES.ENDED ? { type: 'ended' } : { type: 'waiting' } };
    }

    let targetIdx = 0;
    let targetLocalMs = 0;
    let atEnd = false;

    if (restoreSceneId) {
      const foundIdx = film.scenes.findIndex((s) => s.id === restoreSceneId);
      if (foundIdx >= 0) {
        targetIdx = foundIdx;
        if (typeof restorePositionMs === 'number' && Number.isFinite(restorePositionMs)) {
          const offsetBefore = mapSceneToGlobal(film.scenes, foundIdx, 0);
          const local = restorePositionMs - offsetBefore;
          const dur = sceneDurationMs(film.scenes[foundIdx]);
          targetLocalMs = Math.max(0, Math.min(local, dur));
          atEnd = foundIdx === film.scenes.length - 1 && targetLocalMs >= dur && dur > 0;
        }
      } else if (typeof restorePositionMs === 'number' && Number.isFinite(restorePositionMs)) {
        const mapped = mapGlobalToScene(film.scenes, restorePositionMs);
        targetIdx = mapped.sceneIndex;
        targetLocalMs = mapped.scenePositionMs;
        atEnd = mapped.atEnd;
      }
    } else if (typeof restorePositionMs === 'number' && Number.isFinite(restorePositionMs) && restorePositionMs > 0) {
      const mapped = mapGlobalToScene(film.scenes, restorePositionMs);
      targetIdx = mapped.sceneIndex;
      targetLocalMs = mapped.scenePositionMs;
      atEnd = mapped.atEnd;
    }

    for (let i = 0; i < targetIdx; i++) {
      watchedIds.add(film.scenes[i].id);
    }

    activeSceneIndex = targetIdx;
    scenePositionMs = targetLocalMs;

    if (atEnd) {
      watchedIds.add(film.scenes[targetIdx].id);
      state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.HOLDING;
      return {
        effect: {
          type: 'load-scene',
          scene: film.scenes[targetIdx],
          positionMs: targetLocalMs,
          autoPlay: false,
        },
      };
    }

    state = PLAYER_STATES.PLAYING;
    return {
      effect: {
        type: 'load-scene',
        scene: film.scenes[targetIdx],
        positionMs: targetLocalMs,
        autoPlay: true,
      },
    };
  }

  function applyFilmEvent(filmData) {
    const next = normalizeFilm(filmData);
    const prevCur = activeScene();
    const prevRev = prevCur?.rev;

    film.id = next.id || film.id;
    film.title = next.title;
    film.subtitle = next.subtitle;
    film.status = next.status;
    film.outline = next.outline;
    film.note = next.note;
    film.hasExport = next.hasExport;
    film.exportUrl = next.exportUrl;
    film.exportPath = next.exportPath || film.exportPath;
    if (next.cliPath) film.cliPath = next.cliPath;
    if (filmData && typeof filmData === 'object' && filmData.exportState) {
      if (film.exportState.status === 'running' && next.exportState.status === 'running') {
        film.exportState = {
          ...next.exportState,
          completedCount: Math.max(exportCompletedKeys.size, next.exportState.completedCount || 0),
          totalCount: Math.max(film.exportState.totalCount || 0, next.exportState.totalCount || 0),
          phase:
            film.exportState.phase === 'muxing' || next.exportState.phase === 'muxing'
              ? 'muxing'
              : next.exportState.phase,
        };
      } else {
        if (next.exportState.status !== 'running') {
          exportCompletedKeys.clear();
        }
        film.exportState = next.exportState;
      }
    } else if (next.hasExport && next.exportUrl) {
      exportCompletedKeys.clear();
      film.exportState = {
        ...film.exportState,
        status: 'done',
        phase: 'done',
        exportUrl: next.exportUrl,
        outPath: next.exportPath || film.exportState.outPath,
        error: null,
      };
    }
    film.scenes = next.scenes;

    if (film.scenes.length === 0) {
      activeSceneIndex = -1;
      scenePositionMs = 0;
      state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.WAITING_FIRST;
      return { effect: { type: 'unload-scene' } };
    }

    if (state === PLAYER_STATES.WAITING_FIRST || state === PLAYER_STATES.CONNECTING) {
      activeSceneIndex = 0;
      scenePositionMs = 0;
      state = PLAYER_STATES.PLAYING;
      return {
        effect: {
          type: 'load-scene',
          scene: film.scenes[0],
          positionMs: 0,
          autoPlay: true,
        },
      };
    }

    if (prevCur) {
      const idx = film.scenes.findIndex((s) => s.id === prevCur.id);
      if (idx >= 0) {
        activeSceneIndex = idx;
        if (state === PLAYER_STATES.HOLDING) {
          if (idx + 1 < film.scenes.length) {
            activeSceneIndex = idx + 1;
            scenePositionMs = 0;
            state = PLAYER_STATES.PLAYING;
            return {
              effect: {
                type: 'load-scene',
                scene: film.scenes[activeSceneIndex],
                positionMs: 0,
                autoPlay: true,
              },
            };
          }
          if (film.status === 'finished') {
            state = PLAYER_STATES.ENDED;
            return { effect: { type: 'ended' } };
          }
          return { effect: null };
        }
        const newCur = film.scenes[idx];
        const dur = sceneDurationMs(newCur);
        scenePositionMs = Math.min(scenePositionMs, dur);
        if (newCur.rev !== prevRev) {
          return {
            effect: {
              type: 'reload-scene',
              scene: newCur,
              positionMs: scenePositionMs,
              autoPlay: state === PLAYER_STATES.PLAYING,
            },
          };
        }
        return { effect: null };
      } else {
        // Active scene was removed in snapshot
        const fallbackIdx = Math.min(activeSceneIndex, film.scenes.length - 1);
        activeSceneIndex = Math.max(0, fallbackIdx);
        scenePositionMs = 0;
        return {
          effect: {
            type: 'load-scene',
            scene: film.scenes[activeSceneIndex],
            positionMs: 0,
            autoPlay: state === PLAYER_STATES.PLAYING,
          },
        };
      }
    }

    return { effect: null };
  }

  function applyOutline(payload) {
    const outline = Array.isArray(payload) ? payload : payload?.outline;
    if (Array.isArray(outline)) {
      film.outline = outline.map((c) => ({ ...c }));
    }
  }

  function applyNote(payload) {
    if (typeof payload === 'string') {
      film.note = payload;
    } else if (payload && typeof payload.note === 'string') {
      film.note = payload.note;
    } else {
      film.note = '';
    }
  }

  function applySceneReady(payload) {
    const scene = payload?.scene ?? payload;
    if (!scene || !scene.id) return { effect: null };
    const existingIdx = film.scenes.findIndex((s) => s.id === scene.id);
    if (existingIdx >= 0) {
      if (film.scenes[existingIdx].rev !== scene.rev) {
        return applySceneReplaced({ scene, index: existingIdx });
      }
      return { effect: null };
    }

    const rawIndex = typeof payload?.index === 'number' ? payload.index : film.scenes.length;
    const insertIdx = Math.max(0, Math.min(rawIndex, film.scenes.length));
    film.scenes.splice(insertIdx, 0, { ...scene });

    if (activeSceneIndex >= 0 && insertIdx <= activeSceneIndex) {
      activeSceneIndex += 1;
    }

    // Note is cleared when the next scene is released
    film.note = '';

    if (state === PLAYER_STATES.WAITING_FIRST) {
      activeSceneIndex = 0;
      scenePositionMs = 0;
      state = PLAYER_STATES.PLAYING;
      return {
        effect: {
          type: 'load-scene',
          scene: film.scenes[0],
          positionMs: 0,
          autoPlay: true,
        },
      };
    }

    if (state === PLAYER_STATES.HOLDING) {
      const nextIdx = activeSceneIndex + 1 < film.scenes.length ? activeSceneIndex + 1 : insertIdx;
      activeSceneIndex = nextIdx;
      scenePositionMs = 0;
      state = PLAYER_STATES.PLAYING;
      return {
        effect: {
          type: 'load-scene',
          scene: film.scenes[nextIdx],
          positionMs: 0,
          autoPlay: true,
        },
      };
    }

    return { effect: { type: 'scene-buffered', scene, index: insertIdx } };
  }

  function applySceneReplaced(payload) {
    const scene = payload?.scene ?? payload;
    if (!scene || !scene.id) return { effect: null };
    const idx = film.scenes.findIndex((s) => s.id === scene.id);
    if (idx === -1) {
      return applySceneReady(payload);
    }

    const wasActive = idx === activeSceneIndex;
    const wasWatched = watchedIds.has(scene.id);
    film.scenes[idx] = { ...scene };

    if (!wasActive) {
      return {
        effect: {
          type: 'scene-updated-silently',
          scene: film.scenes[idx],
          index: idx,
          wasWatched,
        },
      };
    }

    const dur = sceneDurationMs(scene);
    if (state === PLAYER_STATES.HOLDING || state === PLAYER_STATES.ENDED) {
      scenePositionMs = dur;
      return {
        effect: {
          type: 'scene-updated-silently',
          scene: film.scenes[idx],
          index: idx,
          wasWatched: true,
        },
      };
    }

    scenePositionMs = Math.min(scenePositionMs, dur);
    return {
      effect: {
        type: 'reload-scene',
        scene: film.scenes[idx],
        positionMs: scenePositionMs,
        autoPlay: state === PLAYER_STATES.PLAYING,
      },
    };
  }

  function applySceneRemoved(payload) {
    const id = typeof payload === 'string' ? payload : (payload?.id ?? payload?.sceneId);
    if (!id) return { effect: null };
    const idx = film.scenes.findIndex((s) => s.id === id);
    if (idx === -1) return { effect: null };

    film.scenes.splice(idx, 1);
    watchedIds.delete(id);

    if (film.scenes.length === 0) {
      activeSceneIndex = -1;
      scenePositionMs = 0;
      state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.WAITING_FIRST;
      return { effect: { type: 'unload-scene' } };
    }

    if (idx < activeSceneIndex) {
      activeSceneIndex -= 1;
      return { effect: null };
    }

    if (idx > activeSceneIndex) {
      return { effect: null };
    }

    // Removed the active scene
    if (idx < film.scenes.length) {
      activeSceneIndex = idx;
      scenePositionMs = 0;
      if (state === PLAYER_STATES.HOLDING) {
        state = PLAYER_STATES.PLAYING;
      }
      return {
        effect: {
          type: 'load-scene',
          scene: film.scenes[activeSceneIndex],
          positionMs: 0,
          autoPlay: state === PLAYER_STATES.PLAYING,
        },
      };
    }

    // Removed scene was the last scene
    activeSceneIndex = film.scenes.length - 1;
    const lastScene = film.scenes[activeSceneIndex];
    scenePositionMs = sceneDurationMs(lastScene);
    if (state !== PLAYER_STATES.ENDED) {
      state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.HOLDING;
    }
    return {
      effect: {
        type: 'load-scene',
        scene: lastScene,
        positionMs: scenePositionMs,
        autoPlay: false,
      },
    };
  }

  function applyFinished(payload) {
    film.status = 'finished';
    if (payload?.film && typeof payload.film === 'object') {
      if (typeof payload.film.hasExport === 'boolean') film.hasExport = payload.film.hasExport;
      if (payload.film.exportUrl !== undefined) film.exportUrl = payload.film.exportUrl;
      if (typeof payload.film.exportPath === 'string') film.exportPath = payload.film.exportPath;
      if (typeof payload.film.cliPath === 'string') film.cliPath = payload.film.cliPath;
      if (payload.film.exportState) {
        film.exportState = normalizeExportState(
          payload.film.exportState,
          film.exportUrl,
          film.exportPath,
          film.hasExport
        );
      }
      if (Array.isArray(payload.film.outline)) film.outline = payload.film.outline.map((c) => ({ ...c }));
    }
    if (typeof payload?.hasExport === 'boolean') film.hasExport = payload.hasExport;
    if (payload?.exportUrl !== undefined) film.exportUrl = payload.exportUrl;

    if (state === PLAYER_STATES.HOLDING || (state === PLAYER_STATES.WAITING_FIRST && film.scenes.length === 0)) {
      state = PLAYER_STATES.ENDED;
      return { effect: { type: 'ended' } };
    }
    return { effect: null };
  }

  function applyExportStart() {
    exportCompletedKeys.clear();
    film.exportState = {
      status: 'running',
      progress: null,
      completedCount: 0,
      totalCount: film.scenes.length,
      phase: 'starting',
      exportUrl: film.exportUrl,
      outPath: film.exportPath,
      error: null,
    };
  }

  function applyExportProgress(payload) {
    const ev = payload?.progress ?? payload?.event ?? payload ?? null;
    const prev = film.exportState || {};
    if (prev.status !== 'running') {
      exportCompletedKeys.clear();
    }

    let totalCount = Number(prev.totalCount) || film.scenes.length || 0;
    let phase = prev.phase === 'muxing' ? 'muxing' : 'rendering';

    if (ev && typeof ev === 'object') {
      if (typeof ev.total === 'number' && ev.total > 0) {
        totalCount = Math.max(totalCount, ev.total);
      } else if (typeof ev.scenes === 'number' && ev.scenes > 0) {
        totalCount = Math.max(totalCount, ev.scenes);
      }

      if (ev.type === 'scene-rendered' || ev.type === 'scene-cached') {
        const key =
          typeof ev.index === 'number'
            ? `idx:${ev.index}`
            : ev.sceneId
              ? `id:${ev.sceneId}`
              : `seq:${exportCompletedKeys.size}`;
        exportCompletedKeys.add(key);
      } else if (ev.type === 'muxing') {
        phase = 'muxing';
      } else if (ev.type === 'done') {
        phase = 'muxing';
      }
    }

    const completedCount = Math.max(
      Number(prev.completedCount) || 0,
      exportCompletedKeys.size
    );

    film.exportState = {
      ...prev,
      status: 'running',
      progress: ev,
      completedCount: totalCount > 0 ? Math.min(completedCount, totalCount) : completedCount,
      totalCount,
      phase,
      error: null,
    };
  }

  function applyExportReady(payload) {
    const exportUrl = payload?.exportUrl || film.exportUrl || null;
    const outPath = payload?.outPath || film.exportPath || null;
    const prevTotal = Number(film.exportState?.totalCount) || film.scenes.length || 0;
    film.hasExport = Boolean(exportUrl);
    film.exportUrl = exportUrl;
    film.exportPath = outPath;
    film.exportState = {
      status: 'done',
      progress: payload || null,
      completedCount: prevTotal,
      totalCount: prevTotal,
      phase: 'done',
      exportUrl,
      outPath,
      error: null,
    };
  }

  function applyExportError(payload) {
    const error =
      typeof payload === 'string'
        ? payload
        : payload?.error || 'Export failed';
    film.exportState = {
      ...film.exportState,
      status: 'error',
      phase: 'error',
      error,
    };
  }

  function setPositionMs(localMs) {
    if (state !== PLAYER_STATES.PLAYING || activeSceneIndex < 0) return;
    const dur = sceneDurationMs(activeScene());
    scenePositionMs = Math.max(0, Math.min(localMs, dur));
  }

  function completeActiveScene() {
    const cur = activeScene();
    if (!cur) return { effect: null };
    watchedIds.add(cur.id);

    if (activeSceneIndex + 1 < film.scenes.length) {
      activeSceneIndex += 1;
      scenePositionMs = 0;
      state = PLAYER_STATES.PLAYING;
      return {
        effect: {
          type: 'load-scene',
          scene: film.scenes[activeSceneIndex],
          positionMs: 0,
          autoPlay: true,
        },
      };
    }

    scenePositionMs = sceneDurationMs(cur);
    state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.HOLDING;
    return { effect: { type: 'scene-ended', state } };
  }

  function setNeedsGesture() {
    if (state === PLAYER_STATES.PLAYING) {
      state = PLAYER_STATES.NEEDS_GESTURE;
    }
  }

  function play() {
    if (film.scenes.length === 0) return { effect: null };
    if (state === PLAYER_STATES.ENDED) {
      return replay();
    }
    if (state === PLAYER_STATES.HOLDING) {
      if (activeSceneIndex + 1 < film.scenes.length) {
        activeSceneIndex += 1;
        scenePositionMs = 0;
        state = PLAYER_STATES.PLAYING;
        return {
          effect: {
            type: 'load-scene',
            scene: film.scenes[activeSceneIndex],
            positionMs: 0,
            autoPlay: true,
          },
        };
      }
      return { effect: null };
    }
    if (state === PLAYER_STATES.PAUSED || state === PLAYER_STATES.NEEDS_GESTURE) {
      state = PLAYER_STATES.PLAYING;
      return { effect: { type: 'resume' } };
    }
    return { effect: null };
  }

  function pause() {
    if (state === PLAYER_STATES.PLAYING) {
      state = PLAYER_STATES.PAUSED;
      return { effect: { type: 'pause' } };
    }
    return { effect: null };
  }

  function togglePlayPause() {
    if (state === PLAYER_STATES.PLAYING) return pause();
    if (
      state === PLAYER_STATES.PAUSED ||
      state === PLAYER_STATES.NEEDS_GESTURE ||
      state === PLAYER_STATES.ENDED
    ) {
      return play();
    }
    return { effect: null };
  }

  function replay() {
    if (film.scenes.length === 0) return { effect: null };
    activeSceneIndex = 0;
    scenePositionMs = 0;
    state = PLAYER_STATES.PLAYING;
    return {
      effect: {
        type: 'load-scene',
        scene: film.scenes[0],
        positionMs: 0,
        autoPlay: true,
      },
    };
  }

  function seekGlobal(globalMs, { autoPlay } = {}) {
    if (film.scenes.length === 0) return { effect: null };
    const mapped = mapGlobalToScene(film.scenes, globalMs);
    const prevIdx = activeSceneIndex;
    activeSceneIndex = mapped.sceneIndex;
    scenePositionMs = mapped.scenePositionMs;

    if (mapped.atEnd) {
      watchedIds.add(film.scenes[activeSceneIndex].id);
      state = film.status === 'finished' ? PLAYER_STATES.ENDED : PLAYER_STATES.HOLDING;
      return {
        effect: {
          type: prevIdx !== activeSceneIndex ? 'load-scene' : 'seek-scene',
          scene: film.scenes[activeSceneIndex],
          positionMs: scenePositionMs,
          autoPlay: false,
        },
      };
    }

    if (typeof autoPlay === 'boolean') {
      state = autoPlay ? PLAYER_STATES.PLAYING : PLAYER_STATES.PAUSED;
    } else if (state === PLAYER_STATES.HOLDING || state === PLAYER_STATES.ENDED) {
      state = PLAYER_STATES.PLAYING;
    }

    return {
      effect: {
        type: prevIdx !== activeSceneIndex ? 'load-scene' : 'seek-scene',
        scene: film.scenes[activeSceneIndex],
        positionMs: scenePositionMs,
        autoPlay: state === PLAYER_STATES.PLAYING,
      },
    };
  }

  function seekRelative(deltaMs) {
    const curGlobal = mapSceneToGlobal(film.scenes, activeSceneIndex, scenePositionMs);
    return seekGlobal(curGlobal + deltaMs);
  }

  function prevScene() {
    if (film.scenes.length === 0) return { effect: null };
    const targetIdx = Math.max(0, activeSceneIndex - 1);
    const prevIdx = activeSceneIndex;
    activeSceneIndex = targetIdx;
    scenePositionMs = 0;
    if (state === PLAYER_STATES.HOLDING || state === PLAYER_STATES.ENDED) {
      state = PLAYER_STATES.PLAYING;
    }
    return {
      effect: {
        type: prevIdx !== activeSceneIndex ? 'load-scene' : 'seek-scene',
        scene: film.scenes[activeSceneIndex],
        positionMs: 0,
        autoPlay: state === PLAYER_STATES.PLAYING,
      },
    };
  }

  function nextScene() {
    if (film.scenes.length === 0) return { effect: null };
    if (activeSceneIndex + 1 >= film.scenes.length) return { effect: null };
    if (activeSceneIndex >= 0) {
      watchedIds.add(film.scenes[activeSceneIndex].id);
    }
    activeSceneIndex += 1;
    scenePositionMs = 0;
    if (state === PLAYER_STATES.HOLDING || state === PLAYER_STATES.ENDED) {
      state = PLAYER_STATES.PLAYING;
    }
    return {
      effect: {
        type: 'load-scene',
        scene: film.scenes[activeSceneIndex],
        positionMs: 0,
        autoPlay: state === PLAYER_STATES.PLAYING,
      },
    };
  }

  function jumpToChapter(chapterId) {
    const idx = film.scenes.findIndex((s) => s.chapter === chapterId);
    if (idx === -1) return { effect: null };
    const prevIdx = activeSceneIndex;
    activeSceneIndex = idx;
    scenePositionMs = 0;
    if (state === PLAYER_STATES.HOLDING || state === PLAYER_STATES.ENDED) {
      state = PLAYER_STATES.PLAYING;
    }
    return {
      effect: {
        type: prevIdx !== activeSceneIndex ? 'load-scene' : 'seek-scene',
        scene: film.scenes[activeSceneIndex],
        positionMs: 0,
        autoPlay: state === PLAYER_STATES.PLAYING,
      },
    };
  }

  return {
    getSnapshot,
    get state() {
      return state;
    },
    get film() {
      return film;
    },
    get activeSceneIndex() {
      return activeSceneIndex;
    },
    get activeScene() {
      return activeScene();
    },
    get sceneId() {
      return activeScene()?.id ?? null;
    },
    get scenePositionMs() {
      return scenePositionMs;
    },
    get positionMs() {
      return mapSceneToGlobal(film.scenes, activeSceneIndex, scenePositionMs);
    },
    get totalDurationMs() {
      return getTotalDurationMs(film.scenes);
    },
    get chapters() {
      return getChapters();
    },
    get nextChapter() {
      return getNextChapter();
    },
    loadFilm,
    applyFilmEvent,
    applyOutline,
    applyNote,
    applySceneReady,
    applySceneReplaced,
    applySceneRemoved,
    applyFinished,
    applyExportStart,
    applyExportProgress,
    applyExportReady,
    applyExportError,
    setPositionMs,
    completeActiveScene,
    setNeedsGesture,
    play,
    pause,
    togglePlayPause,
    replay,
    seekGlobal,
    seekRelative,
    prevScene,
    nextScene,
    jumpToChapter,
  };
}
