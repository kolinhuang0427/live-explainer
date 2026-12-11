import { createStage } from './stage/runtime.js';
import {
  createPlayerState,
  PLAYER_STATES,
  formatExportProgress,
  getWaitingStatusText,
} from './state.js';

const SPEED_OPTIONS = [1, 1.25, 1.5];
const TELEMETRY_INTERVAL_MS = 1000;

function formatTime(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function getViewerToken() {
  const meta = document.querySelector('meta[name="lx-viewer-token"]');
  return meta ? meta.getAttribute('content') || '' : '';
}

function getStorageKey(filmId) {
  return `lx-player:${filmId || 'default'}`;
}

function readSavedPosition(filmId) {
  if (!filmId) return null;
  try {
    const raw = window.sessionStorage.getItem(getStorageKey(filmId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.positionMs === 'number') {
      return {
        restoreSceneId: typeof parsed.sceneId === 'string' ? parsed.sceneId : undefined,
        restorePositionMs: parsed.positionMs,
      };
    }
  } catch {
    // ignore sessionStorage errors
  }
  return null;
}

function writeSavedPosition(filmId, sceneId, positionMs) {
  if (!filmId) return;
  try {
    window.sessionStorage.setItem(
      getStorageKey(filmId),
      JSON.stringify({ sceneId: sceneId || null, positionMs: Math.round(positionMs || 0) })
    );
  } catch {
    // ignore sessionStorage errors
  }
}

function clearElement(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function initPlayer() {
  const appEl = document.getElementById('app');
  const stageViewport = document.getElementById('stage-viewport');
  const stageFrame = document.getElementById('stage-frame');
  const stageHost = document.getElementById('stage-host');

  // Overlays
  const overlayConnecting = document.getElementById('overlay-connecting');
  const overlayWaiting = document.getElementById('overlay-waiting');
  const waitingTitle = document.getElementById('waiting-title');
  const waitingSubtitle = document.getElementById('waiting-subtitle');
  const waitingStatus = document.getElementById('waiting-status');
  const waitingSound = document.getElementById('waiting-sound');
  const waitingOutlineWrap = document.getElementById('waiting-outline-wrap');
  const waitingOutline = document.getElementById('waiting-outline');

  const overlayGesture = document.getElementById('overlay-gesture');
  const gestureTitle = document.getElementById('gesture-title');
  const btnGesturePlay = document.getElementById('btn-gesture-play');

  const overlayHolding = document.getElementById('overlay-holding');
  const holdingNextChapter = document.getElementById('holding-next-chapter');
  const holdingNoteWrap = document.getElementById('holding-note-wrap');
  const holdingNote = document.getElementById('holding-note');

  const overlayEnded = document.getElementById('overlay-ended');
  const endedTitle = document.getElementById('ended-title');
  const endedMeta = document.getElementById('ended-meta');
  const btnReplay = document.getElementById('btn-replay');
  const btnEndedExport = document.getElementById('btn-ended-export');
  const exportDownloadLink = document.getElementById('export-download-link');
  const endedExportStatus = document.getElementById('ended-export-status');
  const endedExportCmd = document.getElementById('ended-export-cmd');
  const exportCommand = document.getElementById('export-command');
  const btnCopyExport = document.getElementById('btn-copy-export');

  // Chapters drawer
  const chapterDrawer = document.getElementById('chapter-drawer');
  const drawerFilmStatus = document.getElementById('drawer-film-status');
  const chaptersList = document.getElementById('chapters-list');
  const btnChapters = document.getElementById('btn-chapters');
  const btnChaptersClose = document.getElementById('btn-chapters-close');

  // Transport controls
  const scrubber = document.getElementById('scrubber');
  const scrubberTrack = document.getElementById('scrubber-track');
  const scrubberKnown = document.getElementById('scrubber-known');
  const scrubberProgress = document.getElementById('scrubber-progress');
  const scrubberTicks = document.getElementById('scrubber-ticks');
  const scrubberLiveEdge = document.getElementById('scrubber-live-edge');
  const scrubberThumb = document.getElementById('scrubber-thumb');
  const scrubberTooltip = document.getElementById('scrubber-tooltip');

  const btnPlayPause = document.getElementById('btn-play-pause');
  const btnPrev = document.getElementById('btn-prev');
  const btnNext = document.getElementById('btn-next');
  const timeElapsed = document.getElementById('time-elapsed');
  const timeTotal = document.getElementById('time-total');
  const livePill = document.getElementById('live-pill');

  const btnCaptions = document.getElementById('btn-captions');
  const btnSpeed = document.getElementById('btn-speed');
  const btnMute = document.getElementById('btn-mute');
  const volumeSlider = document.getElementById('volume-slider');
  const btnExport = document.getElementById('btn-export');
  const transportExportLink = document.getElementById('transport-export-link');
  const btnFullscreen = document.getElementById('btn-fullscreen');

  const viewerToken = getViewerToken();
  const playerState = createPlayerState();
  const stage = createStage(stageHost, { captions: true });

  let captionsEnabled = true;
  let speedIndex = 0;
  let playbackRate = SPEED_OPTIONS[0];
  let volume = 1;
  let muted = false;
  let soundState = 'unknown'; // 'blocked' once the browser refuses to play, then 'allowed' after a click
  let chaptersOpen = false;

  let activeAudio = null;
  let audioErrorFallback = false;
  let preloaded = { url: null, audio: null };
  let loadGeneration = 0;
  let loadedSceneId = null;
  let loadedSceneRev = null;
  let perfLastTs = performance.now();
  let rafId = null;
  let eventSource = null;
  let telemetryTimer = null;
  let lastTelemetryKey = '';
  let lastChaptersSig = '';
  let lastTicksSig = '';
  let lastWaitingOutlineSig = '';
  let isScrubbing = false;
  let exportRequestInFlight = false;

  async function triggerExport() {
    if (exportRequestInFlight) return;
    if (playerState.film.exportState?.status === 'running') return;
    if (playerState.film.scenes.length === 0) return;

    exportRequestInFlight = true;
    playerState.applyExportStart();
    renderUI();
    try {
      const res = await fetch('/api/viewer/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Viewer-Token': viewerToken,
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        let errMsg = `Export failed (HTTP ${res.status})`;
        try {
          const data = await res.json();
          if (data && data.error) errMsg = data.error;
        } catch {
          // ignore
        }
        if (res.status === 409) {
          playerState.applyExportStart();
        } else {
          playerState.applyExportError(errMsg);
        }
        renderUI();
      }
    } catch (err) {
      playerState.applyExportError(err?.message || 'Export request failed');
      renderUI();
    } finally {
      exportRequestInFlight = false;
    }
  }

  // 16:9 letterbox stage scaling
  function updateStageScale() {
    const vw = stageViewport.clientWidth || window.innerWidth;
    const vh = stageViewport.clientHeight || window.innerHeight;
    const scale = Math.max(0.05, Math.min(vw / 1920, vh / 1080));
    stageFrame.style.transform = `translate(-50%, -50%) scale(${scale})`;
  }

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => updateStageScale());
    ro.observe(stageViewport);
  }
  window.addEventListener('resize', updateStageScale);
  updateStageScale();

  // Telemetry reporting
  function sendTelemetry(force = false) {
    if (!viewerToken) return;
    const st = playerState.state;
    const sceneId = playerState.sceneId;
    const pos = Math.round(playerState.scenePositionMs);
    const key = `${st}:${sceneId || ''}`;
    if (!force && key === lastTelemetryKey && st !== PLAYER_STATES.PLAYING) {
      return;
    }
    lastTelemetryKey = key;
    fetch('/api/viewer', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Viewer-Token': viewerToken,
      },
      body: JSON.stringify({
        state: st,
        sceneId,
        positionMs: pos,
      }),
      keepalive: true,
    }).catch(() => {});
  }

  function detachAudio(audio) {
    if (!audio) return;
    audio.onended = null;
    audio.onerror = null;
    try {
      audio.pause();
    } catch {
      // ignore
    }
  }

  function preloadNextAudio() {
    const scenes = playerState.film.scenes;
    const nextScene = scenes[playerState.activeSceneIndex + 1];
    if (!nextScene || !nextScene.audioUrl) return;
    if (preloaded.url === nextScene.audioUrl) return;
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = nextScene.audioUrl;
    audio.load();
    preloaded = { url: nextScene.audioUrl, audio };
  }

  async function loadScene(scene, positionMs, autoPlay) {
    if (!scene) return;
    const gen = ++loadGeneration;
    detachAudio(activeAudio);
    activeAudio = null;
    audioErrorFallback = false;

    await stage.load(scene);
    if (gen !== loadGeneration) return;

    loadedSceneId = scene.id;
    loadedSceneRev = scene.rev;
    stage.seek(positionMs);

    if (scene.audioUrl) {
      let audio;
      if (preloaded.url === scene.audioUrl && preloaded.audio) {
        audio = preloaded.audio;
        preloaded = { url: null, audio: null };
      } else {
        audio = new Audio();
        audio.preload = 'auto';
        audio.src = scene.audioUrl;
      }

      audio.playbackRate = playbackRate;
      audio.volume = volume;
      audio.muted = muted;

      const seekSeconds = Math.max(0, positionMs / 1000);
      let pendingSeek = false;
      if (seekSeconds > 0) {
        if (audio.readyState >= 1) {
          audio.currentTime = seekSeconds;
        } else {
          pendingSeek = true;
          audio._lxPendingSeek = true;
          const onMeta = () => {
            audio.removeEventListener('loadedmetadata', onMeta);
            audio._lxPendingSeek = false;
            if (gen === loadGeneration) {
              audio.currentTime = seekSeconds;
            }
          };
          audio.addEventListener('loadedmetadata', onMeta);
        }
      }

      audio.onended = () => {
        if (gen !== loadGeneration) return;
        if (playerState.state === PLAYER_STATES.PLAYING) {
          handleSceneEnded();
        }
      };

      audio.onerror = () => {
        if (gen !== loadGeneration) return;
        audio._lxPendingSeek = false;
        audioErrorFallback = true;
        perfLastTs = performance.now();
      };

      activeAudio = audio;
      preloadNextAudio();

      if (autoPlay && playerState.state === PLAYER_STATES.PLAYING) {
        try {
          await audio.play();
          if (gen !== loadGeneration || playerState.state !== PLAYER_STATES.PLAYING) {
            audio.pause();
            return;
          }
          if (pendingSeek && !audio._lxPendingSeek && audio.currentTime < seekSeconds - 0.1) {
            audio.currentTime = seekSeconds;
          }
        } catch (err) {
          if (gen !== loadGeneration) return;
          if (err && err.name === 'NotAllowedError') {
            playerState.setNeedsGesture();
            renderUI();
            sendTelemetry(true);
          } else {
            audioErrorFallback = true;
            perfLastTs = performance.now();
          }
        }
      }
    } else {
      perfLastTs = performance.now();
      preloadNextAudio();
    }

    renderUI();
  }

  function applyEffect(effect) {
    if (!effect) {
      preloadNextAudio();
      renderUI();
      return;
    }

    switch (effect.type) {
      case 'load-scene':
      case 'reload-scene':
        loadScene(effect.scene, effect.positionMs || 0, Boolean(effect.autoPlay));
        break;
      case 'seek-scene':
        stage.seek(effect.positionMs || 0);
        if (activeAudio && !audioErrorFallback) {
          activeAudio.currentTime = Math.max(0, (effect.positionMs || 0) / 1000);
          if (effect.autoPlay && activeAudio.paused) {
            activeAudio.play().catch((err) => {
              if (err && err.name === 'NotAllowedError') {
                playerState.setNeedsGesture();
                renderUI();
                sendTelemetry(true);
              }
            });
          } else if (!effect.autoPlay && !activeAudio.paused) {
            activeAudio.pause();
          }
        } else {
          perfLastTs = performance.now();
        }
        renderUI();
        break;
      case 'unload-scene':
        loadGeneration++;
        detachAudio(activeAudio);
        activeAudio = null;
        loadedSceneId = null;
        loadedSceneRev = null;
        renderUI();
        break;
      case 'scene-buffered':
        preloadNextAudio();
        renderUI();
        break;
      default:
        renderUI();
        break;
    }
  }

  function handleSceneEnded() {
    const prevState = playerState.state;
    const res = playerState.completeActiveScene();
    applyEffect(res.effect);
    if (playerState.state !== prevState) {
      sendTelemetry(true);
    }
    writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
  }

  function handlePlay() {
    const res = playerState.play();
    if (res.effect?.type === 'resume') {
      if (activeAudio && !audioErrorFallback) {
        activeAudio.playbackRate = playbackRate;
        activeAudio.play().catch((err) => {
          if (err && err.name === 'NotAllowedError') {
            playerState.setNeedsGesture();
            renderUI();
            sendTelemetry(true);
          }
        });
      } else {
        perfLastTs = performance.now();
      }
      renderUI();
    } else {
      applyEffect(res.effect);
    }
    sendTelemetry(true);
  }

  function handlePause() {
    const res = playerState.pause();
    if (res.effect?.type === 'pause' && activeAudio) {
      try {
        activeAudio.pause();
      } catch {
        // ignore
      }
    }
    renderUI();
    sendTelemetry(true);
    writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
  }

  function handleTogglePlayPause() {
    if (playerState.state === PLAYER_STATES.PLAYING) {
      handlePause();
    } else {
      handlePlay();
    }
  }

  function handleSeekGlobal(globalMs, opts) {
    const res = playerState.seekGlobal(globalMs, opts);
    applyEffect(res.effect);
    sendTelemetry(true);
    writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
  }

  function handleSeekRelative(deltaMs) {
    const res = playerState.seekRelative(deltaMs);
    applyEffect(res.effect);
    sendTelemetry(true);
    writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
  }

  function handlePrevScene() {
    const res = playerState.prevScene();
    applyEffect(res.effect);
    sendTelemetry(true);
    writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
  }

  function handleNextScene() {
    const res = playerState.nextScene();
    applyEffect(res.effect);
    sendTelemetry(true);
    writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
  }

  function handleReplay() {
    const res = playerState.replay();
    applyEffect(res.effect);
    sendTelemetry(true);
    writeSavedPosition(playerState.film.id, playerState.sceneId, 0);
  }

  function toggleCaptions() {
    captionsEnabled = !captionsEnabled;
    stage.setCaptions(captionsEnabled);
    btnCaptions.setAttribute('aria-pressed', String(captionsEnabled));
  }

  function cycleSpeed() {
    speedIndex = (speedIndex + 1) % SPEED_OPTIONS.length;
    playbackRate = SPEED_OPTIONS[speedIndex];
    btnSpeed.textContent = `${playbackRate}×`;
    if (activeAudio) {
      activeAudio.playbackRate = playbackRate;
    }
  }

  function toggleMute() {
    muted = !muted;
    appEl.dataset.muted = String(muted);
    btnMute.setAttribute('aria-pressed', String(muted));
    if (activeAudio) {
      activeAudio.muted = muted;
    }
  }

  function setVolume(val) {
    volume = Math.max(0, Math.min(1, Number(val)));
    volumeSlider.value = String(volume);
    if (volume === 0 && !muted) {
      muted = true;
      appEl.dataset.muted = 'true';
      btnMute.setAttribute('aria-pressed', 'true');
    } else if (volume > 0 && muted) {
      muted = false;
      appEl.dataset.muted = 'false';
      btnMute.setAttribute('aria-pressed', 'false');
    }
    if (activeAudio) {
      activeAudio.volume = volume;
      activeAudio.muted = muted;
    }
  }

  function setChaptersOpen(open) {
    chaptersOpen = Boolean(open);
    appEl.dataset.chaptersOpen = String(chaptersOpen);
    chapterDrawer.hidden = !chaptersOpen;
    btnChapters.setAttribute('aria-expanded', String(chaptersOpen));
    // Re-measure viewport scale after drawer opens/closes
    requestAnimationFrame(updateStageScale);
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      appEl.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  document.addEventListener('fullscreenchange', () => {
    const isFs = Boolean(document.fullscreenElement);
    appEl.dataset.fullscreen = String(isFs);
    btnFullscreen.setAttribute('aria-pressed', String(isFs));
  });

  // Render UI
  function renderWaitingOutline(outline) {
    const sig = JSON.stringify(outline);
    if (sig === lastWaitingOutlineSig) return;
    lastWaitingOutlineSig = sig;
    clearElement(waitingOutline);
    waitingOutlineWrap.hidden = outline.length === 0;
    outline.forEach((ch, idx) => {
      const li = document.createElement('li');
      li.className = 'lx-outline-item';
      const num = document.createElement('span');
      num.className = 'lx-outline-num';
      num.textContent = String(idx + 1).padStart(2, '0');
      const body = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'lx-outline-item-title';
      title.textContent = ch.title || ch.id;
      body.appendChild(title);
      if (ch.summary) {
        const sum = document.createElement('div');
        sum.className = 'lx-outline-item-summary';
        sum.textContent = ch.summary;
        body.appendChild(sum);
      }
      li.appendChild(num);
      li.appendChild(body);
      waitingOutline.appendChild(li);
    });
  }

  function renderChaptersDrawer(chapters, filmStatus) {
    drawerFilmStatus.textContent = filmStatus === 'finished' ? 'Finished' : 'Live';
    drawerFilmStatus.dataset.status = filmStatus;

    const sig = JSON.stringify(chapters);
    if (sig === lastTicksSig) {
      // no-op for ticks, handled below
    }
    if (sig === lastChaptersSig) return;
    lastChaptersSig = sig;

    clearElement(chaptersList);
    chapters.forEach((ch, idx) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lx-chapter-item';
      btn.dataset.status = ch.status;
      btn.disabled = ch.sceneCount === 0;

      const top = document.createElement('div');
      top.className = 'lx-chapter-top';

      const name = document.createElement('span');
      name.className = 'lx-chapter-name';
      name.textContent = `${idx + 1}. ${ch.title || ch.id}`;

      const badge = document.createElement('span');
      badge.className = 'lx-chapter-badge';
      badge.dataset.status = ch.status;
      badge.textContent = ch.status;

      top.appendChild(name);
      top.appendChild(badge);

      const meta = document.createElement('div');
      meta.className = 'lx-chapter-meta';
      const countText = document.createElement('span');
      countText.textContent =
        ch.sceneCount > 0
          ? `${ch.sceneCount} scene${ch.sceneCount === 1 ? '' : 's'}`
          : 'No scenes yet';
      const durText = document.createElement('span');
      durText.textContent = ch.durationMs > 0 ? formatTime(ch.durationMs) : '—';
      meta.appendChild(countText);
      meta.appendChild(durText);

      btn.appendChild(top);
      btn.appendChild(meta);

      if (ch.sceneCount > 0) {
        btn.addEventListener('click', () => {
          const res = playerState.jumpToChapter(ch.id);
          applyEffect(res.effect);
          sendTelemetry(true);
        });
      }

      li.appendChild(btn);
      chaptersList.appendChild(li);
    });
  }

  function renderChapterTicks(chapters, totalDurationMs) {
    const sig = `${totalDurationMs}:${chapters.map((c) => `${c.id}:${c.startMs}`).join(',')}`;
    if (sig === lastTicksSig) return;
    lastTicksSig = sig;
    clearElement(scrubberTicks);
    if (totalDurationMs <= 0) return;

    for (const ch of chapters) {
      if (ch.startMs === null || ch.startMs <= 0) continue;
      const pct = Math.max(0, Math.min(100, (ch.startMs / totalDurationMs) * 100));
      const tick = document.createElement('div');
      tick.className = 'lx-scrubber-tick';
      tick.style.left = `${pct}%`;
      tick.title = ch.title || ch.id;
      scrubberTicks.appendChild(tick);
    }
  }

  function updateTimelineUI() {
    const pos = playerState.positionMs;
    const total = playerState.totalDurationMs;
    const isOpen = playerState.film.status === 'open';

    timeElapsed.textContent = formatTime(pos);
    timeTotal.textContent = formatTime(total);

    scrubberLiveEdge.hidden = !isOpen;
    livePill.hidden = !isOpen;

    const pct = total > 0 ? Math.max(0, Math.min(100, (pos / total) * 100)) : 0;
    scrubberProgress.style.width = `${pct}%`;

    // Align thumb against scrubber-known's fraction of the full scrubberTrack
    const trackRect = scrubberTrack.getBoundingClientRect();
    const knownRect = scrubberKnown.getBoundingClientRect();
    const knownRatio = trackRect.width > 0 ? knownRect.width / trackRect.width : 1;
    scrubberThumb.style.left = `${pct * knownRatio}%`;

    scrubber.setAttribute('aria-valuemax', String(Math.round(total)));
    scrubber.setAttribute('aria-valuenow', String(Math.round(pos)));
  }

  function renderUI() {
    const snap = playerState.getSnapshot();
    const st = snap.state;
    const film = snap.film;

    appEl.dataset.state = st;
    if (film.title) {
      document.title = `${film.title} — Live Explainer`;
    }

    const isHolding = st === PLAYER_STATES.HOLDING;
    btnPlayPause.disabled =
      isHolding || st === PLAYER_STATES.CONNECTING || st === PLAYER_STATES.WAITING_FIRST;
    btnPlayPause.dataset.holding = String(isHolding);
    if (isHolding) {
      btnPlayPause.setAttribute('aria-label', 'Waiting for next scene');
      btnPlayPause.title = 'Waiting for next scene';
    } else if (st === PLAYER_STATES.PLAYING) {
      btnPlayPause.setAttribute('aria-label', 'Pause');
      btnPlayPause.title = 'Pause (Space)';
    } else {
      btnPlayPause.setAttribute('aria-label', 'Play');
      btnPlayPause.title = 'Play (Space)';
    }

    const exp = film.exportState || { status: 'idle' };
    const hasScenes = film.scenes.length > 0;
    const isExporting = exp.status === 'running';
    const exportReadyUrl = exp.exportUrl || film.exportUrl || null;
    const exportOutPath = exp.outPath || film.exportPath || null;

    btnExport.disabled = !hasScenes || isExporting;
    btnExport.textContent = isExporting ? formatExportProgress(exp) : 'Export MP4';
    if (exportReadyUrl && !isExporting) {
      transportExportLink.href = exportReadyUrl;
      transportExportLink.hidden = false;
      transportExportLink.title = exportOutPath ? `Download ${exportOutPath}` : 'Download MP4';
    } else {
      transportExportLink.hidden = true;
    }

    overlayConnecting.hidden = st !== PLAYER_STATES.CONNECTING;
    overlayWaiting.hidden = st !== PLAYER_STATES.WAITING_FIRST;
    overlayGesture.hidden = st !== PLAYER_STATES.NEEDS_GESTURE;
    overlayHolding.hidden = st !== PLAYER_STATES.HOLDING;
    overlayEnded.hidden = st !== PLAYER_STATES.ENDED;

    if (st === PLAYER_STATES.WAITING_FIRST) {
      waitingTitle.textContent = film.title || 'Preparing Film';
      waitingSubtitle.textContent = film.subtitle || '';
      waitingSubtitle.hidden = !film.subtitle;
      waitingStatus.textContent = getWaitingStatusText(film);
      waitingSound.hidden = soundState === 'unknown';
      waitingSound.disabled = soundState === 'allowed';
      waitingSound.textContent =
        soundState === 'allowed'
          ? 'Sound is on. The film will start by itself.'
          : 'Turn on sound, so the film can start by itself';
      renderWaitingOutline(film.outline);
    } else if (st === PLAYER_STATES.NEEDS_GESTURE) {
      gestureTitle.textContent = film.title || 'Live Explainer';
    } else if (st === PLAYER_STATES.HOLDING) {
      const nextCh = snap.nextChapter;
      holdingNextChapter.textContent = nextCh ? nextCh.title : 'Next scene';
      holdingNote.textContent = film.note || '';
      holdingNoteWrap.hidden = !film.note;
    } else if (st === PLAYER_STATES.ENDED) {
      endedTitle.textContent = film.title || 'Live Explainer';
      const count = film.scenes.length;
      endedMeta.textContent = `${count} scene${count === 1 ? '' : 's'} · ${formatTime(snap.totalDurationMs)}`;

      btnEndedExport.disabled = !hasScenes || isExporting;
      btnEndedExport.textContent = isExporting ? formatExportProgress(exp) : 'Export MP4';

      if (exportReadyUrl && !isExporting) {
        exportDownloadLink.href = exportReadyUrl;
        exportDownloadLink.hidden = false;
      } else {
        exportDownloadLink.hidden = true;
      }

      const statusText = formatExportProgress(exp);
      if (statusText) {
        endedExportStatus.textContent = statusText;
        endedExportStatus.dataset.status = exp.status;
        endedExportStatus.hidden = false;
      } else {
        endedExportStatus.hidden = true;
      }

      const cliCmdBase = film.cliPath
        ? (film.cliPath.includes(' ') ? `"${film.cliPath}"` : film.cliPath)
        : 'live-explainer';
      exportCommand.textContent = film.id
        ? `${cliCmdBase} export --film ${film.id}`
        : `${cliCmdBase} export`;
      endedExportCmd.hidden = false;
    }

    renderChaptersDrawer(snap.chapters, film.status);
    renderChapterTicks(snap.chapters, snap.totalDurationMs);
    updateTimelineUI();
  }

  // rAF clock loop
  function tick(now) {
    rafId = requestAnimationFrame(tick);
    if (playerState.state !== PLAYER_STATES.PLAYING) {
      perfLastTs = now;
      return;
    }

    const scene = playerState.activeScene;
    if (!scene) return;
    if (loadedSceneId !== scene.id || loadedSceneRev !== scene.rev) return;

    const durationMs = scene.timing?.durationMs || 0;
    let t = playerState.scenePositionMs;

    if (scene.audioUrl && activeAudio && !audioErrorFallback) {
      if (activeAudio._lxPendingSeek) return;
      t = Math.min(durationMs, Math.max(0, (activeAudio.currentTime || 0) * 1000));
      playerState.setPositionMs(t);
      stage.seek(t);
      updateTimelineUI();
      if (activeAudio.ended) {
        handleSceneEnded();
      }
    } else {
      const dt = Math.max(0, now - perfLastTs) * playbackRate;
      perfLastTs = now;
      t = Math.min(durationMs, t + dt);
      playerState.setPositionMs(t);
      stage.seek(t);
      updateTimelineUI();
      if (durationMs > 0 && t >= durationMs) {
        handleSceneEnded();
      }
    }
  }

  // Scrubber pointer interactions
  function clientXToGlobalMs(clientX) {
    const rect = scrubberKnown.getBoundingClientRect();
    const total = playerState.totalDurationMs;
    if (rect.width <= 0 || total <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * total;
  }

  function updateScrubTooltip(clientX) {
    const total = playerState.totalDurationMs;
    if (total <= 0) {
      scrubberTooltip.hidden = true;
      return;
    }
    const ms = clientXToGlobalMs(clientX);
    const wrapRect = scrubberTrack.getBoundingClientRect();
    const x = Math.max(16, Math.min(wrapRect.width - 16, clientX - wrapRect.left));
    scrubberTooltip.style.left = `${x}px`;
    scrubberTooltip.textContent = formatTime(ms);
    scrubberTooltip.hidden = false;
  }

  scrubber.addEventListener('pointerdown', (e) => {
    if (playerState.totalDurationMs <= 0) return;
    isScrubbing = true;
    scrubber.setPointerCapture?.(e.pointerId);
    const ms = clientXToGlobalMs(e.clientX);
    handleSeekGlobal(ms);
    updateScrubTooltip(e.clientX);
  });

  scrubber.addEventListener('pointermove', (e) => {
    updateScrubTooltip(e.clientX);
    if (!isScrubbing) return;
    const ms = clientXToGlobalMs(e.clientX);
    handleSeekGlobal(ms);
  });

  scrubber.addEventListener('pointerup', (e) => {
    if (!isScrubbing) return;
    isScrubbing = false;
    scrubber.releasePointerCapture?.(e.pointerId);
  });

  scrubber.addEventListener('pointerleave', () => {
    if (!isScrubbing) {
      scrubberTooltip.hidden = true;
    }
  });

  // Many browsers block sound until the page is clicked. Find out while the viewer is still waiting,
  // so one early click is enough and the first scene starts by itself.
  const soundProbe = new Audio('/silence.wav');
  soundProbe.play().catch((err) => {
    if (err?.name !== 'NotAllowedError' || soundState !== 'unknown') return;
    soundState = 'blocked';
    renderUI();
    const unlock = () => {
      soundProbe.play().then(
        () => {
          document.removeEventListener('pointerup', unlock);
          document.removeEventListener('keyup', unlock);
          soundState = 'allowed';
          renderUI();
        },
        () => {} // still blocked: wait for the next click
      );
    };
    document.addEventListener('pointerup', unlock);
    document.addEventListener('keyup', unlock);
  });

  // Button listeners
  btnPlayPause.addEventListener('click', handleTogglePlayPause);
  btnGesturePlay.addEventListener('click', handlePlay);
  btnReplay.addEventListener('click', handleReplay);
  btnEndedExport.addEventListener('click', triggerExport);
  btnExport.addEventListener('click', triggerExport);
  btnPrev.addEventListener('click', handlePrevScene);
  btnNext.addEventListener('click', handleNextScene);
  btnCaptions.addEventListener('click', toggleCaptions);
  btnSpeed.addEventListener('click', cycleSpeed);
  btnMute.addEventListener('click', toggleMute);
  volumeSlider.addEventListener('input', (e) => setVolume(e.target.value));
  btnChapters.addEventListener('click', () => setChaptersOpen(!chaptersOpen));
  btnChaptersClose.addEventListener('click', () => setChaptersOpen(false));
  btnFullscreen.addEventListener('click', toggleFullscreen);

  btnCopyExport.addEventListener('click', () => {
    const cmd = exportCommand.textContent || '';
    navigator.clipboard?.writeText(cmd).then(() => {
      btnCopyExport.textContent = 'Copied';
      setTimeout(() => {
        btnCopyExport.textContent = 'Copy';
      }, 1500);
    }).catch(() => {});
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && chaptersOpen) {
      e.preventDefault();
      setChaptersOpen(false);
      return;
    }

    const target = e.target;
    const isRangeInput = target && target.tagName === 'INPUT' && target.type === 'range';
    const isTextInput =
      target &&
      ((target.tagName === 'INPUT' && target.type !== 'range') ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable);
    if (isTextInput) return;

    if (e.code === 'Space') {
      e.preventDefault();
      handleTogglePlayPause();
    } else if (e.key === 'ArrowLeft' && !isRangeInput) {
      e.preventDefault();
      handleSeekRelative(-5000);
    } else if (e.key === 'ArrowRight' && !isRangeInput) {
      e.preventDefault();
      handleSeekRelative(5000);
    } else if (e.key === 'ArrowUp' && !isRangeInput) {
      e.preventDefault();
      handlePrevScene();
    } else if (e.key === 'ArrowDown' && !isRangeInput) {
      e.preventDefault();
      handleNextScene();
    } else if (e.key === 'c' || e.key === 'C') {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        toggleCaptions();
      }
    } else if (e.key === 'm' || e.key === 'M') {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        toggleMute();
      }
    } else if (e.key === 'f' || e.key === 'F') {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        toggleFullscreen();
      }
    }
  });

  // Expose window.__player for tests & automation
  window.__player = {
    get state() {
      return playerState.state;
    },
    get sceneId() {
      return playerState.sceneId;
    },
    get positionMs() {
      return playerState.positionMs;
    },
    get scenePositionMs() {
      return playerState.scenePositionMs;
    },
    get totalDurationMs() {
      return playerState.totalDurationMs;
    },
    get activeSceneIndex() {
      return playerState.activeSceneIndex;
    },
    get film() {
      return playerState.film;
    },
    get chapters() {
      return playerState.chapters;
    },
    play: handlePlay,
    pause: handlePause,
    seek: handleSeekGlobal,
  };

  function connectEvents() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    const es = new EventSource('/api/events');
    eventSource = es;

    const parseData = (e) => {
      try {
        return JSON.parse(e.data);
      } catch {
        return null;
      }
    };

    es.addEventListener('film', (e) => {
      const data = parseData(e);
      if (!data) return;
      const prevState = playerState.state;
      const res = playerState.applyFilmEvent(data);
      applyEffect(res.effect);
      if (playerState.state !== prevState) sendTelemetry(true);
    });

    es.addEventListener('outline', (e) => {
      const data = parseData(e);
      if (!data) return;
      playerState.applyOutline(data);
      renderUI();
    });

    es.addEventListener('note', (e) => {
      const data = parseData(e);
      if (data === null) return;
      playerState.applyNote(data);
      renderUI();
    });

    es.addEventListener('scene-ready', (e) => {
      const data = parseData(e);
      if (!data) return;
      const prevState = playerState.state;
      const res = playerState.applySceneReady(data);
      applyEffect(res.effect);
      if (playerState.state !== prevState) sendTelemetry(true);
    });

    es.addEventListener('scene-replaced', (e) => {
      const data = parseData(e);
      if (!data) return;
      const res = playerState.applySceneReplaced(data);
      applyEffect(res.effect);
    });

    es.addEventListener('scene-removed', (e) => {
      const data = parseData(e);
      if (!data) return;
      const prevState = playerState.state;
      const res = playerState.applySceneRemoved(data);
      applyEffect(res.effect);
      if (playerState.state !== prevState) sendTelemetry(true);
    });

    es.addEventListener('finished', (e) => {
      const data = parseData(e);
      const prevState = playerState.state;
      const res = playerState.applyFinished(data || {});
      applyEffect(res.effect);
      if (playerState.state !== prevState) sendTelemetry(true);
    });

    es.addEventListener('export-progress', (e) => {
      const data = parseData(e);
      playerState.applyExportProgress(data);
      renderUI();
    });

    es.addEventListener('export-ready', (e) => {
      const data = parseData(e);
      playerState.applyExportReady(data || {});
      renderUI();
    });

    es.addEventListener('export-error', (e) => {
      const data = parseData(e);
      playerState.applyExportError(data || {});
      renderUI();
    });
  }

  async function boot() {
    renderUI();
    rafId = requestAnimationFrame(tick);

    try {
      const res = await fetch('/api/film');
      if (res.ok) {
        const filmData = await res.json();
        const saved = readSavedPosition(filmData.id);
        const loadRes = playerState.loadFilm(filmData, saved || {});
        applyEffect(loadRes.effect);
        sendTelemetry(true);
      }
    } catch {
      // EventSource initial film event will populate on connect
    }

    connectEvents();

    telemetryTimer = setInterval(() => {
      sendTelemetry(false);
      if (playerState.film.id) {
        writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
      }
    }, TELEMETRY_INTERVAL_MS);
  }

  window.addEventListener('pagehide', () => {
    if (playerState.film.id) {
      writeSavedPosition(playerState.film.id, playerState.sceneId, playerState.positionMs);
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (telemetryTimer) {
      clearInterval(telemetryTimer);
      telemetryTimer = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  boot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initPlayer, { once: true });
} else {
  initPlayer();
}
