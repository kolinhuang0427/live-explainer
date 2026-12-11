import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPlayerState,
  PLAYER_STATES,
  CHAPTER_STATUSES,
  getTotalDurationMs,
  mapGlobalToScene,
  mapSceneToGlobal,
  formatExportProgress,
  getWaitingStatusText,
} from '../plugin/player/state.js';

function makeScene(id, chapter, durationMs = 5000, rev = 1) {
  return {
    id,
    rev,
    chapter,
    type: 'bullets',
    spec: { heading: id },
    meta: { filmTitle: 'Test Film', chapterTitle: chapter },
    timing: {
      durationMs,
      beats: [{ startMs: 300, endMs: durationMs - 500, caption: `Say ${id}` }],
    },
    audioUrl: `/media/${id}.${rev}.wav`,
  };
}

function makeOutline() {
  return [
    { id: 'ch1', title: 'Intro', summary: 'First chapter' },
    { id: 'ch2', title: 'Architecture', summary: 'Second chapter' },
    { id: 'ch3', title: 'Wrap-up', summary: 'Third chapter' },
  ];
}

test('starts in connecting, transitions to waiting-first on empty open film, then plays on scene-ready', () => {
  const ps = createPlayerState();
  assert.equal(ps.state, PLAYER_STATES.CONNECTING);
  assert.equal(ps.sceneId, null);
  assert.equal(ps.positionMs, 0);

  ps.loadFilm({
    id: 'film-1',
    title: 'My Codebase',
    subtitle: 'Overview',
    status: 'open',
    outline: makeOutline(),
    note: 'Reading router.js',
    scenes: [],
  });

  assert.equal(ps.state, PLAYER_STATES.WAITING_FIRST);
  assert.equal(ps.film.note, 'Reading router.js');
  assert.deepEqual(
    ps.chapters.map((c) => c.status),
    [CHAPTER_STATUSES.BEING_WRITTEN, CHAPTER_STATUSES.QUEUED, CHAPTER_STATUSES.QUEUED]
  );

  const s1 = makeScene('s01-title', 'ch1', 4000);
  const res = ps.applySceneReady({ scene: s1, index: 0 });
  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's01-title');
  assert.equal(ps.activeSceneIndex, 0);
  assert.equal(ps.scenePositionMs, 0);
  assert.equal(ps.film.note, '');
  assert.equal(res.effect.type, 'load-scene');
  assert.deepEqual(
    ps.chapters.map((c) => c.status),
    [CHAPTER_STATUSES.PLAYING, CHAPTER_STATUSES.BEING_WRITTEN, CHAPTER_STATUSES.QUEUED]
  );
});

test('progressive playback: playing -> holding -> playing -> ended', () => {
  const ps = createPlayerState();
  const s1 = makeScene('s01-title', 'ch1', 4000);
  ps.loadFilm({
    id: 'film-2',
    title: 'Progressive Film',
    status: 'open',
    outline: makeOutline(),
    scenes: [s1],
  });

  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  ps.setPositionMs(2500);
  assert.equal(ps.positionMs, 2500);

  // Scene 1 ends while film is open and no scene 2 yet -> holding
  const endRes = ps.completeActiveScene();
  assert.equal(ps.state, PLAYER_STATES.HOLDING);
  assert.equal(endRes.effect.state, PLAYER_STATES.HOLDING);
  assert.equal(ps.positionMs, 4000);
  assert.equal(ps.nextChapter.id, 'ch2');
  assert.deepEqual(
    ps.chapters.map((c) => c.status),
    [CHAPTER_STATUSES.WATCHED, CHAPTER_STATUSES.BEING_WRITTEN, CHAPTER_STATUSES.QUEUED]
  );

  // Note updates during holding
  ps.applyNote({ note: 'Inspecting auth middleware' });
  assert.equal(ps.film.note, 'Inspecting auth middleware');

  // Scene 2 arrives while holding -> automatically resumes playing!
  const s2 = makeScene('s02-arch', 'ch2', 6000);
  const s2Res = ps.applySceneReady({ scene: s2, index: 1 });
  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's02-arch');
  assert.equal(ps.activeSceneIndex, 1);
  assert.equal(ps.scenePositionMs, 0);
  assert.equal(ps.positionMs, 4000);
  assert.equal(ps.film.note, '');
  assert.equal(s2Res.effect.type, 'load-scene');
  assert.deepEqual(
    ps.chapters.map((c) => c.status),
    [CHAPTER_STATUSES.WATCHED, CHAPTER_STATUSES.PLAYING, CHAPTER_STATUSES.BEING_WRITTEN]
  );

  // Scene 2 ends -> holding again
  ps.completeActiveScene();
  assert.equal(ps.state, PLAYER_STATES.HOLDING);
  assert.equal(ps.positionMs, 10000);

  // Film finishes while holding -> immediately transitions to ended
  const finRes = ps.applyFinished({
    status: 'finished',
    hasExport: true,
    exportUrl: '/export/film.mp4',
  });
  assert.equal(ps.state, PLAYER_STATES.ENDED);
  assert.equal(finRes.effect.type, 'ended');
  assert.equal(ps.film.hasExport, true);
  assert.equal(ps.film.exportUrl, '/export/film.mp4');
  assert.deepEqual(
    ps.chapters.map((c) => c.status),
    [CHAPTER_STATUSES.WATCHED, CHAPTER_STATUSES.WATCHED, CHAPTER_STATUSES.QUEUED]
  );
});

test('advances seamlessly between buffered scenes and handles finished during playback', () => {
  const ps = createPlayerState();
  const s1 = makeScene('s01', 'ch1', 3000);
  const s2 = makeScene('s02', 'ch2', 5000);
  const s3 = makeScene('s03', 'ch3', 4000);

  ps.loadFilm({
    id: 'film-3',
    title: 'Buffered',
    status: 'open',
    outline: makeOutline(),
    scenes: [s1, s2, s3],
  });

  assert.deepEqual(
    ps.chapters.map((c) => c.status),
    [CHAPTER_STATUSES.PLAYING, CHAPTER_STATUSES.READY, CHAPTER_STATUSES.READY]
  );

  // Film finishes while still playing scene 1 -> should NOT jump to ended yet
  ps.applyFinished({ status: 'finished' });
  assert.equal(ps.state, PLAYER_STATES.PLAYING);

  ps.completeActiveScene();
  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's02');

  ps.completeActiveScene();
  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's03');

  ps.completeActiveScene();
  assert.equal(ps.state, PLAYER_STATES.ENDED);
  assert.equal(ps.positionMs, 12000);

  // Replay from ended
  const rep = ps.replay();
  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's01');
  assert.equal(ps.positionMs, 0);
  assert.equal(rep.effect.type, 'load-scene');
});

test('needs-gesture -> play -> pause -> togglePlayPause', () => {
  const ps = createPlayerState();
  ps.loadFilm({
    id: 'film-4',
    title: 'Gesture',
    status: 'finished',
    outline: [{ id: 'ch1', title: 'One' }],
    scenes: [makeScene('s01', 'ch1', 4000)],
  });

  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  ps.setNeedsGesture();
  assert.equal(ps.state, PLAYER_STATES.NEEDS_GESTURE);
  assert.equal(ps.chapters[0].status, CHAPTER_STATUSES.PLAYING);

  ps.play();
  assert.equal(ps.state, PLAYER_STATES.PLAYING);

  ps.pause();
  assert.equal(ps.state, PLAYER_STATES.PAUSED);

  ps.togglePlayPause();
  assert.equal(ps.state, PLAYER_STATES.PLAYING);

  ps.togglePlayPause();
  assert.equal(ps.state, PLAYER_STATES.PAUSED);
});

test('scene-replaced before played, after watched, and while active', () => {
  const ps = createPlayerState();
  const s1 = makeScene('s01', 'ch1', 3000, 1);
  const s2 = makeScene('s02', 'ch2', 4000, 1);
  const s3 = makeScene('s03', 'ch3', 5000, 1);

  ps.loadFilm({
    id: 'film-5',
    title: 'Replace',
    status: 'open',
    outline: makeOutline(),
    scenes: [s1, s2, s3],
  });

  // Finish s01 so we are playing s02
  ps.completeActiveScene();
  assert.equal(ps.sceneId, 's02');
  ps.setPositionMs(1500);

  // Replace s03 (not yet played) -> swapped silently, active s02 unaffected
  const s3v2 = makeScene('s03', 'ch3', 7000, 2);
  const rFuture = ps.applySceneReplaced({ scene: s3v2, index: 2 });
  assert.equal(rFuture.effect.type, 'scene-updated-silently');
  assert.equal(rFuture.effect.wasWatched, false);
  assert.equal(ps.sceneId, 's02');
  assert.equal(ps.scenePositionMs, 1500);
  assert.equal(ps.film.scenes[2].rev, 2);

  // Replace s01 (already watched) -> updated for replay silently, active s02 unaffected
  const s1v2 = makeScene('s01', 'ch1', 3500, 2);
  const rPast = ps.applySceneReplaced({ scene: s1v2, index: 0 });
  assert.equal(rPast.effect.type, 'scene-updated-silently');
  assert.equal(rPast.effect.wasWatched, true);
  assert.equal(ps.sceneId, 's02');
  assert.equal(ps.scenePositionMs, 1500);
  assert.equal(ps.film.scenes[0].rev, 2);

  // Replay uses new s01 rev 2
  ps.replay();
  assert.equal(ps.activeScene.rev, 2);
  assert.equal(ps.activeScene.timing.durationMs, 3500);

  // Replace currently active s01 with shorter duration while at 3000ms
  ps.setPositionMs(3000);
  const s1v3 = makeScene('s01', 'ch1', 2500, 3);
  const rActive = ps.applySceneReplaced({ scene: s1v3, index: 0 });
  assert.equal(rActive.effect.type, 'reload-scene');
  assert.equal(ps.scenePositionMs, 2500);
  assert.equal(ps.activeScene.rev, 3);
});

test('scene-removed handles earlier, active, last, and empty cleanly', () => {
  const ps = createPlayerState();
  const s1 = makeScene('s01', 'ch1', 3000);
  const s2 = makeScene('s02', 'ch2', 4000);
  const s3 = makeScene('s03', 'ch3', 5000);

  ps.loadFilm({
    id: 'film-6',
    title: 'Remove',
    status: 'open',
    outline: makeOutline(),
    scenes: [s1, s2, s3],
  });

  // Move to s02
  ps.completeActiveScene();
  ps.setPositionMs(1000);
  assert.equal(ps.activeSceneIndex, 1);

  // Remove earlier s01 -> activeSceneIndex shifts to 0, still on s02 at 1000ms
  ps.applySceneRemoved({ id: 's01' });
  assert.equal(ps.sceneId, 's02');
  assert.equal(ps.activeSceneIndex, 0);
  assert.equal(ps.scenePositionMs, 1000);

  // Remove active s02 -> advances to s03 at 0ms
  ps.applySceneRemoved({ id: 's02' });
  assert.equal(ps.sceneId, 's03');
  assert.equal(ps.activeSceneIndex, 0);
  assert.equal(ps.scenePositionMs, 0);
  assert.equal(ps.state, PLAYER_STATES.PLAYING);

  // Remove last remaining s03 while open -> waiting-first
  ps.applySceneRemoved({ id: 's03' });
  assert.equal(ps.state, PLAYER_STATES.WAITING_FIRST);
  assert.equal(ps.sceneId, null);
  assert.equal(ps.activeSceneIndex, -1);
});

test('seeking, next/prev scene, jumpToChapter, and sessionStorage restore', () => {
  const ps = createPlayerState();
  const s1 = makeScene('s01', 'ch1', 4000);
  const s2 = makeScene('s02', 'ch2', 6000);
  const s3 = makeScene('s03', 'ch3', 5000);

  assert.equal(getTotalDurationMs([s1, s2, s3]), 15000);
  assert.deepEqual(mapGlobalToScene([s1, s2, s3], 5500), {
    sceneIndex: 1,
    scenePositionMs: 1500,
    atEnd: false,
  });
  assert.equal(mapSceneToGlobal([s1, s2, s3], 1, 1500), 5500);

  // Restore position on reload
  ps.loadFilm(
    {
      id: 'film-7',
      title: 'Seek',
      status: 'open',
      outline: makeOutline(),
      scenes: [s1, s2, s3],
    },
    { restoreSceneId: 's02', restorePositionMs: 6500 }
  );

  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's02');
  assert.equal(ps.scenePositionMs, 2500);
  assert.equal(ps.positionMs, 6500);

  // Seek relative -5s -> lands inside s01 at 1500ms
  ps.seekRelative(-5000);
  assert.equal(ps.sceneId, 's01');
  assert.equal(ps.scenePositionMs, 1500);

  // Next / prev scene
  ps.nextScene();
  assert.equal(ps.sceneId, 's02');
  assert.equal(ps.scenePositionMs, 0);

  ps.prevScene();
  assert.equal(ps.sceneId, 's01');
  assert.equal(ps.scenePositionMs, 0);

  // Jump to chapter
  ps.jumpToChapter('ch3');
  assert.equal(ps.sceneId, 's03');
  assert.equal(ps.scenePositionMs, 0);

  // Complete last scene -> holding, then seek backward -> resumes playing
  ps.completeActiveScene();
  assert.equal(ps.state, PLAYER_STATES.HOLDING);
  ps.seekRelative(-2000);
  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.sceneId, 's03');
  assert.equal(ps.scenePositionMs, 3000);
});

test('applyOutline and applyFilmEvent handle updates cleanly', () => {
  const ps = createPlayerState();
  ps.loadFilm({
    id: 'film-8',
    title: 'Film',
    status: 'open',
    outline: [{ id: 'ch1', title: 'One' }],
    scenes: [],
  });

  ps.applyOutline({
    outline: [
      { id: 'ch1', title: 'One' },
      { id: 'ch2', title: 'Two' },
    ],
  });
  assert.equal(ps.film.outline.length, 2);

  ps.applyFilmEvent({
    id: 'film-8',
    title: 'Film Updated',
    status: 'open',
    outline: [
      { id: 'ch1', title: 'One' },
      { id: 'ch2', title: 'Two' },
    ],
    scenes: [makeScene('s01', 'ch1', 3000)],
  });

  assert.equal(ps.state, PLAYER_STATES.PLAYING);
  assert.equal(ps.film.title, 'Film Updated');
  assert.equal(ps.sceneId, 's01');
});

test('handles edge cases: finish on empty film, insert before active, replace while holding, restore at end', () => {
  // 1. Finish on empty film
  const ps1 = createPlayerState();
  ps1.loadFilm({ id: 'e1', title: 'Empty', status: 'open', outline: [], scenes: [] });
  assert.equal(ps1.state, PLAYER_STATES.WAITING_FIRST);
  ps1.applyFinished({ status: 'finished' });
  assert.equal(ps1.state, PLAYER_STATES.ENDED);

  // 2. Insert scene before currently active scene keeps active scene intact
  const ps2 = createPlayerState();
  const s1 = makeScene('s01', 'ch1', 4000);
  const s2 = makeScene('s02', 'ch2', 5000);
  ps2.loadFilm({ id: 'e2', title: 'Insert', status: 'open', outline: makeOutline(), scenes: [s2] });
  assert.equal(ps2.sceneId, 's02');
  assert.equal(ps2.activeSceneIndex, 0);
  ps2.applySceneReady({ scene: s1, index: 0 });
  assert.equal(ps2.sceneId, 's02');
  assert.equal(ps2.activeSceneIndex, 1);

  // 3. Replace active scene while holding stays holding and updates duration for replay
  ps2.completeActiveScene();
  assert.equal(ps2.state, PLAYER_STATES.HOLDING);
  const s2v2 = makeScene('s02', 'ch2', 8000, 2);
  ps2.applySceneReplaced({ scene: s2v2, index: 1 });
  assert.equal(ps2.state, PLAYER_STATES.HOLDING);
  assert.equal(ps2.scenePositionMs, 8000);
  assert.equal(ps2.activeScene.rev, 2);

  // 4. Restore at exact end of finished film -> ended
  const ps3 = createPlayerState();
  ps3.loadFilm(
    {
      id: 'e3',
      title: 'RestoreEnd',
      status: 'finished',
      outline: makeOutline(),
      scenes: [makeScene('s01', 'ch1', 3000), makeScene('s02', 'ch2', 4000)],
    },
    { restorePositionMs: 7000 }
  );
  assert.equal(ps3.state, PLAYER_STATES.ENDED);
  assert.equal(ps3.positionMs, 7000);

  // 5. Restore at exact end of open film -> holding
  const ps4 = createPlayerState();
  ps4.loadFilm(
    {
      id: 'e4',
      title: 'RestoreHold',
      status: 'open',
      outline: makeOutline(),
      scenes: [makeScene('s01', 'ch1', 3000)],
    },
    { restorePositionMs: 3000 }
  );
  assert.equal(ps4.state, PLAYER_STATES.HOLDING);
});

test('tracks cliPath and exportState transitions across start, progress, ready, and error', () => {
  const ps = createPlayerState();
  ps.loadFilm({
    id: 'exp-1',
    title: 'Export State',
    status: 'finished',
    cliPath: '/abs/path/to/plugin/scripts/live-explainer',
    outline: makeOutline(),
    scenes: [makeScene('s01', 'ch1', 3000)],
    exportState: { status: 'idle', progress: null, exportUrl: null, outPath: null, error: null },
  });

  assert.equal(ps.film.cliPath, '/abs/path/to/plugin/scripts/live-explainer');
  assert.equal(ps.film.exportState.status, 'idle');

  ps.applyExportStart();
  assert.equal(ps.film.exportState.status, 'running');

  ps.applyExportProgress({ type: 'scene-rendering', index: 0, total: 1 });
  assert.equal(ps.film.exportState.status, 'running');
  assert.equal(ps.film.exportState.progress.type, 'scene-rendering');

  ps.applyExportReady({
    exportUrl: '/export/exp-1.mp4',
    outPath: '/tmp/home/films/exp-1/export/exp-1.mp4',
  });
  assert.equal(ps.film.hasExport, true);
  assert.equal(ps.film.exportUrl, '/export/exp-1.mp4');
  assert.equal(ps.film.exportPath, '/tmp/home/films/exp-1/export/exp-1.mp4');
  assert.equal(ps.film.exportState.status, 'done');
  assert.equal(ps.film.exportState.outPath, '/tmp/home/films/exp-1/export/exp-1.mp4');

  ps.applyExportError({ error: 'ffmpeg failed' });
  assert.equal(ps.film.exportState.status, 'error');
  assert.equal(ps.film.exportState.error, 'ffmpeg failed');
});

test('formatExportProgress is strictly monotonic across out-of-order parallel render events', () => {
  const ps = createPlayerState();
  ps.loadFilm({
    id: 'exp-mono',
    title: 'Monotonic Export',
    status: 'finished',
    outline: makeOutline(),
    scenes: [
      makeScene('s01', 'ch1', 3000),
      makeScene('s02', 'ch2', 3000),
      makeScene('s03', 'ch3', 3000),
    ],
  });

  ps.applyExportStart();
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 0/3…');

  ps.applyExportProgress({ type: 'start', scenes: 3 });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 0/3…');

  // Out-of-order parallel scene-rendering must not move count from 0
  ps.applyExportProgress({ type: 'scene-rendering', index: 2, total: 3, sceneId: 's03' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 0/3…');
  ps.applyExportProgress({ type: 'scene-rendering', index: 0, total: 3, sceneId: 's01' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 0/3…');

  // Scene 2 finishes first
  ps.applyExportProgress({ type: 'scene-rendered', index: 2, total: 3, sceneId: 's03' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 1/3…');

  // Duplicate completion or lower-index scene-rendering must not go backwards
  ps.applyExportProgress({ type: 'scene-rendering', index: 1, total: 3, sceneId: 's02' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 1/3…');
  ps.applyExportProgress({ type: 'scene-rendered', index: 2, total: 3, sceneId: 's03' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 1/3…');

  // Scene 0 cached, then scene 1 rendered
  ps.applyExportProgress({ type: 'scene-cached', index: 0, total: 3, sceneId: 's01' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 2/3…');
  ps.applyExportProgress({ type: 'scene-rendered', index: 1, total: 3, sceneId: 's02' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 3/3…');

  // Late film snapshot broadcast must not regress monotonic count
  ps.applyFilmEvent({
    id: 'exp-mono',
    title: 'Monotonic Export',
    status: 'finished',
    outline: makeOutline(),
    scenes: ps.film.scenes,
    exportState: { status: 'running', progress: { type: 'start', scenes: 3 }, completedCount: 0, totalCount: 3 },
  });
  assert.equal(formatExportProgress(ps.film.exportState), 'Exporting 3/3…');

  // Muxing phase
  ps.applyExportProgress({ type: 'muxing', scenes: 3, frames: 270 });
  assert.equal(formatExportProgress(ps.film.exportState), 'Finishing…');

  // Done
  ps.applyExportReady({ exportUrl: '/export/exp-mono.mp4', outPath: '/tmp/exp-mono.mp4' });
  assert.equal(formatExportProgress(ps.film.exportState), 'Saved to /tmp/exp-mono.mp4');
});

test('getWaitingStatusText prefers the note, then says whether the project is still being read', () => {
  const outline = makeOutline();
  assert.equal(
    getWaitingStatusText({ note: '', outline: [] }),
    'Reading the project and writing the opening scene'
  );
  assert.equal(getWaitingStatusText(), 'Reading the project and writing the opening scene');
  assert.equal(getWaitingStatusText({ note: '', outline }), 'Writing the opening scene');
  assert.equal(getWaitingStatusText({ note: 'Reading the router', outline: [] }), 'Reading the router');
  assert.equal(getWaitingStatusText({ note: 'Reading the router', outline }), 'Reading the router');
});
