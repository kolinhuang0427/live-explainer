import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempHome, createTempDir } from './helpers/temp-home.mjs';
import { requestJson, openSseStream } from './helpers/http.mjs';
import { createFilmRecord, loadFilm, saveFilm } from '../plugin/lib/store.mjs';
import { createFilmServer } from '../plugin/lib/server.mjs';

const OUTLINE = [
  { id: 'ch1', title: 'One' },
  { id: 'ch2', title: 'Two' },
];

function scene(id, extra = {}) {
  return { id, chapter: 'ch1', type: 'title', title: id, beats: [{ say: 'One two three four.' }], ...extra };
}

describe('add envelope and pace over the control API', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
  });

  async function setup({ outline = [], layout = { mode: 'static' }, durationMs = 4000, voice = { engine: 'none' } } = {}) {
    const home = createTempHome();
    const player = createTempDir('lx-player-env-');
    cleanups.push(() => home.cleanup(), () => player.cleanup());
    const { film, paths, token } = createFilmRecord({
      homeDir: home.dir,
      title: 'Working Title',
      outline,
      voice: { engine: 'none', resolvedEngine: 'none' },
    });

    const checked = [];
    const holds = new Map();
    const gate = {
      async checkScene(spec, opts) {
        checked.push(spec.id ?? null);
        if (holds.has(spec.id)) await holds.get(spec.id);
        if (spec.bad) {
          return {
            ok: false,
            errors: [{ code: 'schema.too-long', path: '/title', message: 'Too long', hint: 'Shorten' }],
            warnings: [],
          };
        }
        const chapter = opts.film.outline.find((c) => c.id === spec.chapter);
        return {
          ok: true,
          errors: [],
          warnings: [],
          record: {
            id: spec.id,
            rev: opts.rev,
            chapter: spec.chapter,
            type: spec.type,
            spec,
            meta: { filmTitle: opts.film.title, chapterTitle: chapter?.title ?? spec.chapter },
            timing: { durationMs, beats: [] },
            audioUrl: null,
            audioFile: null,
          },
        };
      },
      checkFinish: () => ({ ok: true, errors: [], warnings: [] }),
    };

    const server = createFilmServer({
      film,
      saveFilm: (next) => saveFilm(home.dir, next),
      paths,
      playerDir: player.dir,
      controlToken: token,
      viewerToken: 'viewer',
      gate,
      voice,
      layout,
      idleMinutes: 0,
    });
    const { url } = await server.start();
    cleanups.push(() => server.stop());

    const sse = openSseStream(url);
    cleanups.push(() => sse.close());
    await sse.ready;
    await sse.waitFor((e) => e.event === 'film');

    const post = (endpoint, body) =>
      requestJson(url, `/api/control/${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body,
      });
    return {
      sse,
      checked,
      holds,
      post,
      add: (envelope, after) => post('add', { envelope, after }),
      getFilm: async () => (await requestJson(url, '/api/film')).json,
      getSaved: () => loadFilm(home.dir, film.id).film,
      getStatus: async () =>
        (await requestJson(url, '/api/control/status', { headers: { Authorization: `Bearer ${token}` } })).json,
      report: (body) =>
        requestJson(url, '/api/viewer', { method: 'POST', headers: { 'X-Viewer-Token': 'viewer' }, body }),
    };
  }

  it('applies title, subtitle and outline, then scenes, then the note', async () => {
    const t = await setup();
    const res = await t.add({
      title: 'Final Title',
      subtitle: 'From request to row',
      outline: OUTLINE,
      note: 'Reading the router',
      scenes: [scene('s01'), scene('s02')],
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.addedCount, 2);
    assert.deepEqual(res.json.results.map((r) => r.status), ['ready', 'ready']);
    assert.equal(res.json.buffer.readyMs, 8000);
    assert.equal(res.json.pace.aheadMs, res.json.buffer.aheadMs);
    assert.equal(res.json.pace.viewer, res.json.buffer.viewer);
    assert.equal(res.json.pace.urgency, 'now');

    await t.sse.waitFor((e) => e.event === 'note' && e.data.note === 'Reading the router');
    const names = t.sse.events.slice(1).map((e) => e.event);
    assert.deepEqual(names, ['outline', 'film', 'scene-ready', 'scene-ready', 'note']);
    const filmEvent = t.sse.events[2].data;
    assert.equal(filmEvent.title, 'Final Title');
    assert.equal(filmEvent.subtitle, 'From request to row');
    assert.deepEqual(filmEvent.outline, OUTLINE);

    for (const film of [await t.getFilm(), t.getSaved()]) {
      assert.equal(film.title, 'Final Title');
      assert.equal(film.note, 'Reading the router');
      assert.deepEqual(film.scenes[0].meta, { filmTitle: 'Final Title', chapterTitle: 'One' });
    }
  });

  it('accepts film-level fields without scenes, and rejects an envelope with nothing in it', async () => {
    const t = await setup();
    const titled = await t.add({ title: 'Renamed', scenes: [] });
    assert.equal(titled.status, 200);
    assert.deepEqual(titled.json.results, []);
    assert.match(titled.json.pace.advice, /^No scene is ready yet/);
    await t.sse.waitFor((e) => e.event === 'film' && e.data.title === 'Renamed');

    assert.equal((await t.add({ note: 'Planning', scenes: [] })).status, 200);
    assert.equal((await t.getFilm()).note, 'Planning');

    const empty = await t.add({ scenes: [] });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'add.empty-input');
    assert.equal(empty.json.details[0].path, '/scenes');
  });

  it('applies nothing and checks no scene when any envelope field is invalid', async () => {
    const t = await setup({ outline: OUTLINE });
    const valid = {
      title: 'New Title',
      subtitle: 'New subtitle',
      outline: [{ id: 'ch1', title: 'Renamed' }],
      note: 'New note',
      scenes: [scene('s01')],
    };
    const before = await t.getFilm();
    const cases = [
      [{ scene: {} }, 'schema.unknown-field', '/scene'],
      [{ after: 's00' }, 'schema.unknown-field', '/after'],
      [{ title: 'A'.repeat(61) }, 'schema.too-long', '/title'],
      [{ title: null }, 'schema.invalid-type', '/title'],
      [{ subtitle: 7 }, 'schema.invalid-type', '/subtitle'],
      [{ subtitle: 'Two\nlines' }, 'text.newline', '/subtitle'],
      [{ outline: [] }, 'schema.too-short', '/outline'],
      [{ outline: [{ id: 'ch1', title: 'One', extra: 1 }] }, 'schema.unknown-field', '/outline/0/extra'],
      [{ note: 'n'.repeat(81) }, 'note.too-long', '/note'],
      [{ note: null }, 'note.invalid-type', '/note'],
      [{ scenes: 'none' }, 'schema.invalid-type', '/scenes'],
    ];
    for (const [patch, code, path] of cases) {
      const res = await t.add({ ...valid, ...patch });
      assert.equal(res.status, 400, code);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error, code);
      assert.equal(res.json.details[0].code, code);
      assert.equal(res.json.details[0].path, path);
      assert.ok(res.json.details[0].message && res.json.details[0].hint);
    }

    const several = await t.add({ ...valid, title: '', note: 'n'.repeat(81), typo: 1 });
    assert.deepEqual(several.json.details.map((d) => d.path), ['/typo', '/title', '/note']);

    const badAfter = await t.add(valid, 'missing');
    assert.equal(badAfter.status, 404);

    assert.deepEqual(await t.getFilm(), before);
    assert.deepEqual(t.checked, []);
    assert.equal(t.sse.events.length, 1);
  });

  it('locks title and subtitle once scenes are ready, but accepts unchanged values', async () => {
    const t = await setup({ outline: OUTLINE });
    const first = { title: 'Kept', subtitle: 'Same', scenes: [scene('s01')] };
    assert.equal((await t.add(first)).status, 200);

    for (const [patch, path] of [
      [{ title: 'Changed' }, '/title'],
      [{ subtitle: 'Changed' }, '/subtitle'],
      [{ subtitle: null }, '/subtitle'],
    ]) {
      const res = await t.add({ ...patch, note: 'Nope', scenes: [scene('s02')] });
      assert.equal(res.status, 400);
      assert.equal(res.json.error, 'film.title-locked');
      assert.equal(res.json.details[0].path, path);
      assert.ok(res.json.details[0].hint);
    }
    const film = await t.getFilm();
    assert.equal(film.title, 'Kept');
    assert.equal(film.subtitle, 'Same');
    assert.equal(film.note, '');
    assert.deepEqual(t.checked, ['s01']);

    // Resending a first envelope after a rejection repeats the title; that is not a change.
    assert.equal((await t.add({ ...first, scenes: [scene('s02')] })).status, 200);
  });

  it('sets the note and keeps the outline when a scene is rejected', async () => {
    const t = await setup();
    const res = await t.add({
      outline: OUTLINE,
      note: 'Fixing the overview',
      scenes: [scene('s01'), scene('s02', { bad: true }), scene('s03')],
    });
    assert.equal(res.status, 422);
    assert.equal(res.json.ok, false);
    assert.deepEqual(res.json.results.map((r) => r.status), ['ready', 'rejected', 'skipped']);
    assert.match(res.json.pace.advice, /^Fix the rejected scene "s02" first/);
    const film = await t.getFilm();
    assert.equal(film.note, 'Fixing the overview');
    assert.deepEqual(film.outline, OUTLINE);
    assert.equal(film.scenes.length, 1);
  });

  it('checks the scenes behind a rejected one, narrates the good ones ahead, and publishes neither', async () => {
    const narrated = [];
    const voice = { engine: 'fake', synthBeats: async (texts) => { narrated.push(...texts); throw new Error('ignored'); } };
    const t = await setup({ outline: OUTLINE, voice });
    const res = await t.add({
      scenes: [
        scene('s01', { bad: true }),
        scene('s02', { bad: true }),
        scene('s03', { beats: [{ say: 'Narrate this one early.' }] }),
      ],
    });
    assert.deepEqual(res.json.results.map((r) => [r.id, r.status, r.errors?.[0].code]), [
      ['s01', 'rejected', 'schema.too-long'],
      ['s02', 'skipped', 'schema.too-long'],
      ['s03', 'skipped', undefined],
    ]);
    assert.deepEqual(narrated, ['Narrate this one early.']);
    assert.equal((await t.getFilm()).scenes.length, 0);
    assert.equal((await t.add({ scenes: [scene('s03')] })).status, 200);
  });

  it('applies the outline rules of the outline command', async () => {
    let layoutIssues = [];
    const layout = { mode: 'chrome', check: async () => ({ issues: layoutIssues }) };
    const t = await setup({ outline: OUTLINE, layout });
    await t.add({ scenes: [scene('s01')] });

    const removed = { outline: [OUTLINE[1]], note: 'Nope', scenes: [scene('s02', { chapter: 'ch2' })] };
    const inUse = await t.add(removed);
    assert.equal(inUse.status, 400);
    assert.equal(inUse.json.error, 'outline.chapter-in-use');
    assert.deepEqual(inUse.json, (await t.post('outline', { outline: removed.outline })).json);

    const renamed = [{ id: 'ch1', title: 'First' }, OUTLINE[1]];
    layoutIssues = [{ code: 'offstage', path: '/chapter', detail: 'Too wide' }];
    const unfit = await t.add({ outline: renamed, note: 'Nope', scenes: [scene('s02')] });
    assert.equal(unfit.status, 422);
    assert.equal(unfit.json.error, 'outline.layout-failed');

    let film = await t.getFilm();
    assert.deepEqual(film.outline, OUTLINE);
    assert.equal(film.note, '');
    assert.deepEqual(t.checked, ['s01']);

    layoutIssues = [];
    assert.equal((await t.add({ outline: renamed, scenes: [scene('s02')] })).status, 200);
    film = await t.getFilm();
    assert.deepEqual(film.scenes.map((s) => s.meta.chapterTitle), ['First', 'First']);
  });

  it('publishes the first scene of an envelope while the second is still being checked', async () => {
    const t = await setup();
    let release;
    t.holds.set('s02', new Promise((resolve) => (release = resolve)));
    const pending = t.add({ outline: OUTLINE, note: 'Next', scenes: [scene('s01'), scene('s02')] });
    await t.sse.waitFor((e) => e.event === 'scene-ready' && e.data.scene.id === 's01');
    const during = await t.getFilm();
    assert.deepEqual(during.scenes.map((s) => s.id), ['s01']);
    assert.equal(during.note, '');
    release();
    assert.equal((await pending).json.addedCount, 2);
  });

  it('leaves plain scene input unchanged apart from pace', async () => {
    const t = await setup({ outline: OUTLINE });
    await t.post('note', { text: 'Reading' });
    const list = await t.post('add', { scenes: [scene('s01')], after: null });
    assert.equal(list.status, 200);
    assert.deepEqual(Object.keys(list.json), ['ok', 'results', 'addedCount', 'buffer', 'pace']);
    assert.equal((await t.getFilm()).note, '');

    const none = await t.post('add', { scenes: [], after: null });
    assert.equal(none.status, 400);
    assert.deepEqual(none.json, { ok: false, error: 'add.empty-input' });
  });

  it('reports pace in status and replace, and after finish', async () => {
    const t = await setup({ outline: OUTLINE, durationMs: 30_000 });
    assert.equal((await t.getStatus()).pace.urgency, 'now');

    await t.add({ scenes: [scene('s01')] });
    assert.equal((await t.getStatus()).pace.urgency, 'soon');
    const ok = await t.post('replace', { sceneId: 's01', scene: scene('s01') });
    assert.equal(ok.json.pace.urgency, 'soon');
    const bad = await t.post('replace', { sceneId: 's01', scene: scene('s01', { bad: true }) });
    assert.equal(bad.status, 422);
    assert.equal(bad.json.pace.urgency, 'soon');

    await t.post('finish', { force: true });
    const done = (await t.getStatus()).pace;
    assert.equal(done.urgency, 'ok');
    assert.match(done.advice, /finished/);
  });

  it('gives a holding viewer a moment to report that it resumed', async () => {
    const t = await setup({ outline: OUTLINE, durationMs: 30_000 });
    await t.add({ scenes: [scene('s01')] });
    await t.report({ state: 'holding', sceneId: 's01', positionMs: 30_000 });
    assert.equal((await t.getStatus()).pace.urgency, 'now');

    const pending = t.add({ scenes: [scene('s02')] });
    await t.sse.waitFor((e) => e.event === 'scene-ready' && e.data.scene.id === 's02');
    await t.report({ state: 'playing', sceneId: 's02', positionMs: 0 });
    const { pace } = (await pending).json;
    assert.equal(pace.viewer, 'playing');
    assert.equal(pace.urgency, 'soon');
  });
});
