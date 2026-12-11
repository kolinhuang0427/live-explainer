import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempHome, createTempDir } from './helpers/temp-home.mjs';
import { requestJson, rawRequestWithHost, openSseStream } from './helpers/http.mjs';
import { createFilmRecord, saveFilm } from '../plugin/lib/store.mjs';
import { createFilmServer } from '../plugin/lib/server.mjs';

function makeFakeGate() {
  let seq = 0;
  return {
    async checkScene(spec, opts = {}) {
      if (spec.forceFail) {
        return {
          ok: false,
          errors: [
            {
              code: 'schema.too-long',
              path: '/title',
              message: 'Forced failure for test',
              hint: 'Fix it',
            },
          ],
          warnings: [],
        };
      }
      seq++;
      const id = opts.id || spec.id || `s0${seq}-${spec.type}`;
      const rev = opts.rev || 1;
      const film = opts.film;
      const ch = (film?.outline || []).find((c) => c.id === spec.chapter);
      return {
        ok: true,
        errors: [],
        warnings: [],
        record: {
          id,
          rev,
          chapter: spec.chapter,
          type: spec.type,
          spec,
          meta: {
            filmTitle: film?.title || 'Test',
            chapterTitle: ch?.title || spec.chapter,
          },
          timing: {
            durationMs: 4000,
            beats: [
              {
                startMs: 300,
                endMs: 3500,
                caption: spec.beats?.[0]?.say || 'Say one two three four.',
              },
            ],
          },
          audioUrl: null,
          audioFile: null,
        },
      };
    },
    checkFinish(film) {
      const used = new Set((film.scenes || []).map((s) => s.chapter));
      const missing = (film.outline || []).filter((c) => !used.has(c.id));
      if (missing.length > 0) {
        return {
          ok: false,
          errors: [
            {
              code: 'finish.missing-chapter',
              path: '/outline',
              message: `Missing chapter ${missing[0].id}`,
              hint: 'Add a scene',
            },
          ],
          warnings: [],
        };
      }
      return { ok: true, errors: [], warnings: [] };
    },
  };
}

describe('core HTTP server security, SSE & control API', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('enforces Host, CSP, Bearer token, viewer token, atomic batch rejection, and SSE', async () => {
    const home = createTempHome();
    const playerTmp = createTempDir('lx-player-');
    cleanups.push(async () => home.cleanup(), async () => playerTmp.cleanup());

    fs.writeFileSync(
      path.join(playerTmp.dir, 'index.html'),
      '<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>'
    );

    const { film, paths, token } = createFilmRecord({
      homeDir: home.dir,
      title: 'Server Test',
      outline: [
        { id: 'ch1', title: 'One' },
        { id: 'ch2', title: 'Two' },
      ],
      voice: { engine: 'none', resolvedEngine: 'none' },
    });

    const server = createFilmServer({
      film,
      saveFilm: (next) => saveFilm(home.dir, next),
      paths,
      playerDir: playerTmp.dir,
      controlToken: token,
      gate: makeFakeGate(),
      voice: { engine: 'none' },
      layout: { mode: 'static' },
      idleMinutes: 0,
    });

    const { port, url } = await server.start();
    cleanups.push(() => server.stop());

    // Host header check
    const badHost = await rawRequestWithHost(port, '/api/film', 'evil.com:' + port);
    assert.equal(badHost.status, 403);
    assert.ok(badHost.headers['content-security-policy']?.includes("script-src 'self'"));
    assert.equal(badHost.headers['x-content-type-options'], 'nosniff');
    assert.equal(badHost.headers['access-control-allow-origin'], undefined);

    const localhostOk = await rawRequestWithHost(port, '/api/film', `localhost:${port}`);
    assert.equal(localhostOk.status, 200);

    // Control auth check
    const unauth = await requestJson(url, '/api/control/note', {
      method: 'POST',
      body: { text: 'Hi' },
    });
    assert.equal(unauth.status, 401);

    // Viewer token extraction + check
    const indexRes = await fetch(url);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    const m = /<meta name="lx-viewer-token" content="([^"]+)">/.exec(html);
    assert.ok(m, 'viewer token meta tag should be embedded');
    const viewerToken = m[1];

    const badViewer = await requestJson(url, '/api/viewer', {
      method: 'POST',
      headers: { 'X-Viewer-Token': 'wrong' },
      body: { state: 'playing', sceneId: null, positionMs: 0 },
    });
    assert.equal(badViewer.status, 401);

    // Open SSE stream
    const sse = openSseStream(url);
    cleanups.push(() => sse.close());
    await sse.ready;
    await sse.waitFor((e) => e.event === 'film');

    // Note set & cleared on scene add
    const authHeaders = { Authorization: `Bearer ${token}` };
    const noteRes = await requestJson(url, '/api/control/note', {
      method: 'POST',
      headers: authHeaders,
      body: { text: 'Reading router' },
    });
    assert.equal(noteRes.status, 200);
    await sse.waitFor((e) => e.event === 'note' && e.data.note === 'Reading router');

    // Batch add: scene 1 ok, scene 2 fails, scene 3 skipped
    const addRes = await requestJson(url, '/api/control/add', {
      method: 'POST',
      headers: authHeaders,
      body: {
        scenes: [
          {
            id: 's01-intro',
            chapter: 'ch1',
            type: 'title',
            title: 'Intro',
            beats: [{ say: 'Welcome to the codebase.' }],
          },
          {
            id: 's02-bad',
            chapter: 'ch1',
            type: 'title',
            forceFail: true,
            title: 'Bad',
            beats: [{ say: 'This scene fails.' }],
          },
          {
            id: 's03-skip',
            chapter: 'ch1',
            type: 'title',
            title: 'Skipped',
            beats: [{ say: 'This scene skipped.' }],
          },
        ],
      },
    });
    assert.equal(addRes.status, 422);
    assert.equal(addRes.json.ok, false);
    assert.deepEqual(
      addRes.json.results.map((r) => r.status),
      ['ready', 'rejected', 'skipped']
    );

    await sse.waitFor(
      (e) => e.event === 'scene-ready' && e.data.scene.id === 's01-intro'
    );

    const filmAfter = await requestJson(url, '/api/film');
    assert.equal(filmAfter.json.scenes.length, 1);
    assert.equal(filmAfter.json.scenes[0].id, 's01-intro');
    assert.equal(filmAfter.json.note, '');

    // Viewer telemetry updates buffer
    const okViewer = await requestJson(url, '/api/viewer', {
      method: 'POST',
      headers: { 'X-Viewer-Token': viewerToken },
      body: { state: 'playing', sceneId: 's01-intro', positionMs: 1500 },
    });
    assert.equal(okViewer.status, 200);

    const statusRes = await requestJson(url, '/api/control/status', {
      headers: authHeaders,
    });
    assert.equal(statusRes.json.buffer.readyMs, 4000);
    assert.equal(statusRes.json.buffer.playedMs, 1500);
    assert.equal(statusRes.json.buffer.aheadMs, 2500);
    assert.equal(statusRes.json.buffer.viewer, 'playing');

    // Outline cannot remove ch1 (has ready scene)
    const badOutline = await requestJson(url, '/api/control/outline', {
      method: 'POST',
      headers: authHeaders,
      body: { outline: [{ id: 'ch2', title: 'Only Two' }] },
    });
    assert.equal(badOutline.status, 400);
    assert.equal(badOutline.json.error, 'outline.chapter-in-use');

    // Replace scene increments rev
    const repRes = await requestJson(url, '/api/control/replace', {
      method: 'POST',
      headers: authHeaders,
      body: {
        sceneId: 's01-intro',
        scene: {
          chapter: 'ch1',
          type: 'title',
          title: 'Intro v2',
          beats: [{ say: 'Updated intro narration.' }],
        },
      },
    });
    assert.equal(repRes.status, 200);
    assert.equal(repRes.json.rev, 2);
    await sse.waitFor(
      (e) => e.event === 'scene-replaced' && e.data.scene.rev === 2
    );

    // Finish rejects missing chapter ch2 unless force
    const finFail = await requestJson(url, '/api/control/finish', {
      method: 'POST',
      headers: authHeaders,
      body: { force: false },
    });
    assert.equal(finFail.status, 422);

    const finForce = await requestJson(url, '/api/control/finish', {
      method: 'POST',
      headers: authHeaders,
      body: { force: true },
    });
    assert.equal(finForce.status, 200);
    await sse.waitFor((e) => e.event === 'finished');
  });

  it('enforces outline text/layout re-check, persistent scene revs, media allowlist, 413 JSON, and viewer export', async () => {
    const home = createTempHome();
    const playerTmp = createTempDir('lx-player-r1-');
    cleanups.push(async () => home.cleanup(), async () => playerTmp.cleanup());

    fs.writeFileSync(
      path.join(playerTmp.dir, 'index.html'),
      '<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>'
    );

    const { film, paths, token } = createFilmRecord({
      homeDir: home.dir,
      title: 'Round 1 Server',
      outline: [{ id: 'ch1', title: 'Intro' }],
      voice: { engine: 'none', resolvedEngine: 'none' },
    });

    // Place an unreferenced WAV inside audioDir (A6 must return 404)
    fs.writeFileSync(path.join(paths.audioDir, 'orphan.wav'), 'RIFF0000WAVE');

    let failRenameLayout = false;
    let exportGateResolve = null;
    const layout = {
      mode: 'chrome',
      async check(record) {
        if (failRenameLayout && record.meta?.chapterTitle === 'Too Long Chapter Title') {
          return {
            issues: [
              {
                code: 'offstage',
                path: '/chapter',
                detail: 'Kicker exceeded right safe area',
              },
            ],
          };
        }
        return { issues: [] };
      },
    };

    const server = createFilmServer({
      film,
      saveFilm: (next) => saveFilm(home.dir, next),
      paths,
      playerDir: playerTmp.dir,
      controlToken: token,
      gate: makeFakeGate(),
      voice: { engine: 'none' },
      layout,
      exportFilmFn: async ({ out, onProgress }) => {
        onProgress?.({ type: 'scene-rendering', index: 0, total: 1 });
        await new Promise((resolve) => {
          exportGateResolve = resolve;
        });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, 'MP4DATA');
        return { out, durationMs: 4000, frames: 120, bytes: 7, hasAudio: false };
      },
      idleMinutes: 0,
    });

    const { url } = await server.start();
    cleanups.push(() => server.stop());

    const authHeaders = { Authorization: `Bearer ${token}` };

    // B4: cliPath + exportState in /api/film
    const initFilm = await requestJson(url, '/api/film');
    assert.ok(initFilm.json.cliPath.endsWith(path.join('plugin', 'scripts', 'live-explainer')));
    assert.equal(initFilm.json.exportState.status, 'idle');

    // Extract viewer token
    const html = await (await fetch(url)).text();
    const viewerToken = /<meta name="lx-viewer-token" content="([^"]+)">/.exec(html)[1];

    // B4: POST /api/viewer/export rejects empty film with 400 and bad token with 401
    const unauthExport = await requestJson(url, '/api/viewer/export', { method: 'POST' });
    assert.equal(unauthExport.status, 401);
    const emptyExport = await requestJson(url, '/api/viewer/export', {
      method: 'POST',
      headers: { 'X-Viewer-Token': viewerToken },
    });
    assert.equal(emptyExport.status, 400);

    // A6: orphan WAV in audioDir is NOT served (404)
    const orphanRes = await fetch(new URL('/media/orphan.wav', url));
    assert.equal(orphanRes.status, 404);

    // A10: oversized body returns JSON 413 instead of socket reset
    const bigBody = JSON.stringify({ text: 'a'.repeat(2_300_000) });
    const overRes = await fetch(new URL('/api/control/note', url), {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: bigBody,
    });
    assert.equal(overRes.status, 413);
    const overJson = await overRes.json();
    assert.equal(overJson.ok, false);
    assert.match(overJson.error, /too large/i);

    // Add scene s01, remove it, re-add with same id -> rev must be 2 (A2)
    const add1 = await requestJson(url, '/api/control/add', {
      method: 'POST',
      headers: authHeaders,
      body: {
        scenes: [
          {
            id: 's01',
            chapter: 'ch1',
            type: 'title',
            title: 'First',
            beats: [{ say: 'Opening title scene narration.' }],
          },
        ],
      },
    });
    assert.equal(add1.status, 200);

    await requestJson(url, '/api/control/remove', {
      method: 'POST',
      headers: authHeaders,
      body: { sceneId: 's01' },
    });

    const addAgain = await requestJson(url, '/api/control/add', {
      method: 'POST',
      headers: authHeaders,
      body: {
        scenes: [
          {
            id: 's01',
            chapter: 'ch1',
            type: 'title',
            title: 'Second',
            beats: [{ say: 'Reused id gets rev two.' }],
          },
        ],
      },
    });
    assert.equal(addAgain.status, 200);
    const filmAfterReadd = await requestJson(url, '/api/film');
    assert.equal(filmAfterReadd.json.scenes[0].rev, 2);

    // A1: outline rejects >48 char chapter title and newlines
    const badOutlineLen = await requestJson(url, '/api/control/outline', {
      method: 'POST',
      headers: authHeaders,
      body: { outline: [{ id: 'ch1', title: 'X'.repeat(49) }] },
    });
    assert.equal(badOutlineLen.status, 400);

    // A1: outline rename triggers layout re-check; if layout fails, film.json stays unchanged
    failRenameLayout = true;
    const badRename = await requestJson(url, '/api/control/outline', {
      method: 'POST',
      headers: authHeaders,
      body: { outline: [{ id: 'ch1', title: 'Too Long Chapter Title' }] },
    });
    assert.equal(badRename.status, 422);
    assert.equal(badRename.json.error, 'outline.layout-failed');
    const filmUnchanged = await requestJson(url, '/api/film');
    assert.equal(filmUnchanged.json.outline[0].title, 'Intro');
    assert.equal(filmUnchanged.json.scenes[0].meta.chapterTitle, 'Intro');

    // A1: valid outline rename passes layout check and updates meta.chapterTitle
    failRenameLayout = false;
    const okRename = await requestJson(url, '/api/control/outline', {
      method: 'POST',
      headers: authHeaders,
      body: { outline: [{ id: 'ch1', title: 'Renamed Intro' }] },
    });
    assert.equal(okRename.status, 200);
    const filmRenamed = await requestJson(url, '/api/film');
    assert.equal(filmRenamed.json.outline[0].title, 'Renamed Intro');
    assert.equal(filmRenamed.json.scenes[0].meta.chapterTitle, 'Renamed Intro');

    // B4: viewer export runs once, rejects concurrent 409, emits SSE export-ready
    const sse = openSseStream(url);
    cleanups.push(() => sse.close());
    await sse.ready;

    const expStart = await requestJson(url, '/api/viewer/export', {
      method: 'POST',
      headers: { 'X-Viewer-Token': viewerToken },
    });
    assert.equal(expStart.status, 202);

    const expConflict = await requestJson(url, '/api/viewer/export', {
      method: 'POST',
      headers: { 'X-Viewer-Token': viewerToken },
    });
    assert.equal(expConflict.status, 409);

    await sse.waitFor((e) => e.event === 'export-progress');
    exportGateResolve();
    const readyEv = await sse.waitFor((e) => e.event === 'export-ready');
    assert.ok(readyEv.data.exportUrl.startsWith('/export/'));

    const dlRes = await fetch(new URL(readyEv.data.exportUrl, url));
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'MP4DATA');
  });

  it('rejects constructor prototype rev corruption, invalid notes, fps 0, concurrent control export, and post-finish mutations', async () => {
    const home = createTempHome();
    const playerTmp = createTempDir('lx-player-r2-');
    cleanups.push(async () => home.cleanup(), async () => playerTmp.cleanup());

    fs.writeFileSync(
      path.join(playerTmp.dir, 'index.html'),
      '<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>'
    );

    const { film, paths, token } = createFilmRecord({
      homeDir: home.dir,
      title: 'Round 2 Server',
      outline: [{ id: 'ch1', title: 'Intro' }],
      voice: { engine: 'none', resolvedEngine: 'none' },
    });

    let releaseExport = null;
    const server = createFilmServer({
      film,
      saveFilm: (next) => saveFilm(home.dir, next),
      paths,
      playerDir: playerTmp.dir,
      controlToken: token,
      gate: makeFakeGate(),
      voice: { engine: 'none' },
      layout: { mode: 'static' },
      exportFilmFn: async ({ out }) => {
        await new Promise((resolve) => {
          releaseExport = resolve;
        });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, 'MP4DATA');
        return { out, durationMs: 3000, frames: 90, bytes: 7, hasAudio: false };
      },
      idleMinutes: 0,
    });

    const { url } = await server.start();
    cleanups.push(() => server.stop());

    const authHeaders = { Authorization: `Bearer ${token}` };

    // Finding #2: id: "constructor" gets integer rev 1 (never NaN/null)
    const addCtor = await requestJson(url, '/api/control/add', {
      method: 'POST',
      headers: authHeaders,
      body: {
        scenes: [
          {
            id: 'constructor',
            chapter: 'ch1',
            type: 'title',
            title: 'Proto Safe',
            beats: [{ say: 'Constructor scene id works safely.' }],
          },
        ],
      },
    });
    assert.equal(addCtor.status, 200);
    const filmAfterCtor = await requestJson(url, '/api/film');
    assert.equal(filmAfterCtor.json.scenes[0].id, 'constructor');
    assert.equal(filmAfterCtor.json.scenes[0].rev, 1);

    // Finding #4: note rejects newlines, tabs, and bidi controls
    for (const badNote of ['Line 1\nLine 2', 'Tab\there', 'Evil \u202E bidi', 'ZW\u200Bspace']) {
      const badNoteRes = await requestJson(url, '/api/control/note', {
        method: 'POST',
        headers: authHeaders,
        body: { text: badNote },
      });
      assert.equal(badNoteRes.status, 400);
    }

    // Finding #10: export rejects fps <= 0 with 400
    const badFpsRes = await requestJson(url, '/api/control/export', {
      method: 'POST',
      headers: authHeaders,
      body: { fps: 0 },
    });
    assert.equal(badFpsRes.status, 400);
    assert.equal(badFpsRes.json.error, 'export.invalid-fps');

    // Finding #10: concurrent /api/control/export returns 409 immediately
    const ctrlExp1 = fetch(new URL('/api/control/export', url), {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fps: 30 }),
    });
    while (!releaseExport) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ctrlExp2 = await requestJson(url, '/api/control/export', {
      method: 'POST',
      headers: authHeaders,
      body: { fps: 30 },
    });
    assert.equal(ctrlExp2.status, 409);
    assert.equal(ctrlExp2.json.error, 'export.already-running');
    releaseExport();
    const exp1Res = await ctrlExp1;
    assert.equal(exp1Res.status, 200);

    // Finding #6: finish locks note, replace, and remove
    const fin = await requestJson(url, '/api/control/finish', {
      method: 'POST',
      headers: authHeaders,
      body: { force: false },
    });
    assert.equal(fin.status, 200);

    const lockedNote = await requestJson(url, '/api/control/note', {
      method: 'POST',
      headers: authHeaders,
      body: { text: 'Late note' },
    });
    assert.equal(lockedNote.status, 400);
    assert.equal(lockedNote.json.error, 'film.already-finished');

    const lockedReplace = await requestJson(url, '/api/control/replace', {
      method: 'POST',
      headers: authHeaders,
      body: {
        sceneId: 'constructor',
        scene: {
          chapter: 'ch1',
          type: 'title',
          title: 'Too late',
          beats: [{ say: 'Cannot replace after finish.' }],
        },
      },
    });
    assert.equal(lockedReplace.status, 400);
    assert.equal(lockedReplace.json.error, 'film.already-finished');

    const lockedRemove = await requestJson(url, '/api/control/remove', {
      method: 'POST',
      headers: authHeaders,
      body: { sceneId: 'constructor' },
    });
    assert.equal(lockedRemove.status, 400);
    assert.equal(lockedRemove.json.error, 'film.already-finished');
  });

  it('runs export on snapshot without blocking add, guards concurrent viewer exports synchronously, and restricts /export/ (R2, R3, R7)', async () => {
    const home = createTempHome();
    const playerTmp = createTempDir('lx-player-r2-conc-');
    cleanups.push(async () => home.cleanup(), async () => playerTmp.cleanup());

    fs.writeFileSync(
      path.join(playerTmp.dir, 'index.html'),
      '<!doctype html><html><head><title>Test</title></head><body>Hi</body></html>'
    );

    const { film, paths, token } = createFilmRecord({
      homeDir: home.dir,
      title: 'Concurrent Export',
      outline: [{ id: 'ch1', title: 'Intro' }],
      voice: { engine: 'none', resolvedEngine: 'none' },
    });

    // Create internal export temp/segment artifacts that /export/ must NOT expose (R7)
    fs.mkdirSync(path.join(paths.exportDir, 'segments'), { recursive: true });
    fs.writeFileSync(path.join(paths.exportDir, 'segments', 'seg.mp4'), 'SEG');
    fs.writeFileSync(path.join(paths.exportDir, 'stale.tmp'), 'TMP');

    let releaseExport = null;
    let exportedSceneIds = [];
    const server = createFilmServer({
      film,
      saveFilm: (next) => saveFilm(home.dir, next),
      paths,
      playerDir: playerTmp.dir,
      controlToken: token,
      gate: makeFakeGate(),
      voice: { engine: 'none' },
      layout: { mode: 'static' },
      exportFilmFn: async ({ film: snap, out }) => {
        exportedSceneIds = snap.scenes.map((s) => s.id);
        await new Promise((resolve) => {
          releaseExport = resolve;
        });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, 'FINAL_MP4');
        return { out, durationMs: 4000, frames: 120, bytes: 9, hasAudio: false };
      },
      idleMinutes: 0,
    });

    const { url } = await server.start();
    cleanups.push(() => server.stop());

    const authHeaders = { Authorization: `Bearer ${token}` };
    const html = await (await fetch(url)).text();
    const viewerToken = /<meta name="lx-viewer-token" content="([^"]+)">/.exec(html)[1];

    // Add s01 before export starts
    const add1 = await requestJson(url, '/api/control/add', {
      method: 'POST',
      headers: authHeaders,
      body: {
        scenes: [
          {
            id: 's01',
            chapter: 'ch1',
            type: 'title',
            title: 'Scene One',
            beats: [{ say: 'First scene before export.' }],
          },
        ],
      },
    });
    assert.equal(add1.status, 200);

    // R7: unreferenced files under /export/ return 404
    const segRes = await fetch(new URL('/export/segments/seg.mp4', url));
    assert.equal(segRes.status, 404);
    const tmpRes = await fetch(new URL('/export/stale.tmp', url));
    assert.equal(tmpRes.status, 404);

    // R3: two concurrent POST /api/viewer/export calls -> one 202, one 409
    const [expA, expB] = await Promise.all([
      requestJson(url, '/api/viewer/export', {
        method: 'POST',
        headers: { 'X-Viewer-Token': viewerToken },
      }),
      requestJson(url, '/api/viewer/export', {
        method: 'POST',
        headers: { 'X-Viewer-Token': viewerToken },
      }),
    ]);
    const statuses = [expA.status, expB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [202, 409]);

    while (!releaseExport) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // R2: add s02 while export is blocked -> must complete immediately without waiting for export!
    const add2 = await requestJson(url, '/api/control/add', {
      method: 'POST',
      headers: authHeaders,
      body: {
        scenes: [
          {
            id: 's02',
            chapter: 'ch1',
            type: 'title',
            title: 'Scene Two',
            beats: [{ say: 'Second scene added during export.' }],
          },
        ],
      },
    });
    assert.equal(add2.status, 200);

    // Finish export and verify it used the snapshot (only s01) AND film still keeps s02!
    const sse = openSseStream(url);
    cleanups.push(() => sse.close());
    await sse.ready;

    releaseExport();
    const readyEv = await sse.waitFor((e) => e.event === 'export-ready');
    assert.deepEqual(exportedSceneIds, ['s01']);

    const filmAfter = await requestJson(url, '/api/film');
    assert.deepEqual(
      filmAfter.json.scenes.map((s) => s.id),
      ['s01', 's02']
    );
    assert.equal(filmAfter.json.hasExport, true);

    // Only the finished MP4 is served under /export/
    const mp4Res = await fetch(new URL(readyEv.data.exportUrl, url));
    assert.equal(mp4Res.status, 200);
    assert.equal(await mp4Res.text(), 'FINAL_MP4');
    const stillBlockedTmp = await fetch(new URL('/export/stale.tmp', url));
    assert.equal(stillBlockedTmp.status, 404);
  });
});
