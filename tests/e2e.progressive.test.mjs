import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTempHome, createTempDir } from './helpers/temp-home.mjs';
import { requestJson, rawRequestWithHost, openSseStream } from './helpers/http.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';
import { isPidAlive, readDaemonInfo } from '../plugin/lib/store.mjs';
import { getFilmPaths } from '../plugin/lib/paths.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('plugin/scripts/live-explainer');

async function runCli(args, { env, cwd, input, expectFail = false } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(CLI_PATH, args, {
      env,
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      ...(input !== undefined ? { input } : {}),
    });
    const json = JSON.parse(stdout.trim());
    if (expectFail) {
      throw new Error(`Expected CLI to fail for ${args.join(' ')}, but exited 0: ${stdout}`);
    }
    return { code: 0, json, stdout, stderr };
  } catch (err) {
    if (!expectFail) {
      throw new Error(
        `CLI failed (${args.join(' ')}): code=${err.code}\nstdout=${err.stdout}\nstderr=${err.stderr}\n${err.message}`
      );
    }
    const stdout = String(err.stdout || '');
    const json = stdout.trim() ? JSON.parse(stdout.trim()) : null;
    return { code: err.code ?? 1, json, stdout, stderr: String(err.stderr || '') };
  }
}

describe('e2e progressive playback, gate, security & lifecycle', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('streams scenes progressively, enforces batch rejection, security, replace, finish, and clean stop', async () => {
    const home = createTempHome('lx-e2e-home-');
    const repo = createTempDir('lx-e2e-repo-');
    cleanups.push(
      async () => home.cleanup(),
      async () => repo.cleanup()
    );

    const sampleCode = [
      'export function add(a, b) {',
      '  return a + b;',
      '}',
      '',
      'export function multiply(a, b) {',
      '  return a * b;',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(repo.dir, 'math.mjs'), sampleCode + '\n', 'utf8');

    const outlinePath = path.join(repo.dir, 'outline.json');
    fs.writeFileSync(
      outlinePath,
      JSON.stringify([
        { id: 'ch1', title: 'Introduction' },
        { id: 'ch2', title: 'Core Math' },
      ]),
      'utf8'
    );

    // 0. Check doctor, schema, setup-voice (dry-run), and start guards (A1, A9, B10)
    const doc = await runCli(['doctor'], { env: home.env, cwd: repo.dir });
    assert.equal(doc.json.ok, true);
    assert.equal(doc.json.node.ok, true);
    assert.equal(doc.json.home.writable, true);
    assert.equal(typeof doc.json.advice, 'string');
    assert.ok(doc.json.advice.length > 0);

    // A9: refuse sensitive --root (e.g., .ssh directory)
    const sshRoot = path.join(repo.dir, '.ssh');
    fs.mkdirSync(sshRoot, { recursive: true });
    const sensStart = await runCli(
      ['start', '--title', 'Bad Root', '--root', sshRoot, '--voice', 'fake', '--no-open'],
      { env: home.env, cwd: repo.dir, expectFail: true }
    );
    assert.equal(sensStart.code, 1);
    assert.equal(sensStart.json.code, 'grounding.sensitive');

    // A1: refuse invalid title (>60 chars or bidi control) on start
    const badTitleStart = await runCli(
      ['start', '--title', 'A'.repeat(61), '--voice', 'fake', '--no-open'],
      { env: home.env, cwd: repo.dir, expectFail: true }
    );
    assert.equal(badTitleStart.code, 1);
    assert.equal(badTitleStart.json.ok, false);

    const sch = await runCli(['schema', 'title'], { env: home.env, cwd: repo.dir });
    assert.equal(sch.json.ok, true);
    assert.equal(sch.json.type, 'title');

    const sv = await runCli(['setup-voice'], { env: home.env, cwd: repo.dir });
    assert.equal(sv.json.ok, true);
    assert.equal(sv.json.installed, false);

    // 1. Start daemon with fake voice and --no-open
    const started = await runCli(
      [
        'start',
        '--title',
        'Math Explainer',
        '--subtitle',
        'A progressive test',
        '--root',
        repo.dir,
        '--outline',
        outlinePath,
        '--voice',
        'fake',
        '--no-open',
      ],
      { env: home.env, cwd: repo.dir }
    );
    assert.equal(started.json.ok, true);
    assert.equal(typeof started.json.advice, 'string');
    assert.ok(started.json.advice.includes('fake'));
    const filmId = started.json.film;
    const baseUrl = started.json.url;
    const port = started.json.port;
    const filmPaths = getFilmPaths(home.dir, filmId);
    const daemonInfo = readDaemonInfo(filmPaths.daemonJson);
    assert.ok(daemonInfo && daemonInfo.alive);

    cleanups.push(async () => {
      try {
        await runCli(['stop', '--film', filmId], { env: home.env, cwd: repo.dir });
      } catch {
        if (isPidAlive(daemonInfo.pid)) {
          try {
            process.kill(daemonInfo.pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
      assertNoLeakedProcessesAndDirs({
        patterns: [home.dir, repo.dir],
      });
    });

    // Token file has mode 0600
    assert.equal(fs.statSync(filmPaths.tokenFile).mode & 0o777, 0o600);

    // Connect SSE stream before any scene is added
    const sse = openSseStream(baseUrl);
    cleanups.push(() => sse.close());
    await sse.ready;
    const initFilmEv = await sse.waitFor((e) => e.event === 'film');
    assert.equal(initFilmEv.data.scenes.length, 0);

    // Set note
    const noteRes = await runCli(['note', 'Reading math.mjs'], {
      env: home.env,
      cwd: repo.dir,
    });
    assert.equal(noteRes.json.ok, true);
    await sse.waitFor((e) => e.event === 'note' && e.data.note === 'Reading math.mjs');

    // 2. Add scene 1 (title) and assert scene-ready arrives BEFORE scene 2 is submitted
    const scene1File = path.join(repo.dir, 's1.json');
    fs.writeFileSync(
      scene1File,
      JSON.stringify({
        id: 's01-intro',
        chapter: 'ch1',
        type: 'title',
        title: 'Math Explainer',
        subtitle: 'Progressive walkthrough',
        beats: [
          {
            say: 'Welcome to this concise walkthrough of the math module.',
          },
        ],
      }),
      'utf8'
    );

    const add1 = await runCli(['add', scene1File], { env: home.env, cwd: repo.dir });
    assert.equal(add1.json.ok, true);
    assert.equal(add1.json.results[0].status, 'ready');

    const ready1 = await sse.waitFor(
      (e) => e.event === 'scene-ready' && e.data.scene.id === 's01-intro'
    );
    assert.equal(ready1.data.scene.meta.filmTitle, 'Math Explainer');
    assert.equal(ready1.data.scene.meta.chapterTitle, 'Introduction');

    // /api/film holds only scene 1 and note was cleared
    const filmAfter1 = await requestJson(baseUrl, '/api/film');
    assert.equal(filmAfter1.json.scenes.length, 1);
    assert.equal(filmAfter1.json.note, '');

    // 3. Batch add: valid bullets -> broken scene -> skipped scene
    const batchFile = path.join(repo.dir, 'batch.json');
    fs.writeFileSync(
      batchFile,
      JSON.stringify([
        {
          id: 's02-overview',
          chapter: 'ch1',
          type: 'bullets',
          heading: 'What this module exports',
          items: [
            { text: 'Addition helper for numbers' },
            { text: 'Multiplication helper for numbers' },
          ],
          beats: [
            { say: 'First, it provides a clean addition helper.' },
            { say: 'Second, it provides a multiplication helper.' },
          ],
        },
        {
          id: 's03-broken',
          chapter: 'ch1',
          type: 'code',
          source: { file: '../outside.js', start: 1, end: 2 },
          beats: [{ say: 'This scene attempts a path escape.', focus: 'all' }],
        },
        {
          id: 's04-skipped',
          chapter: 'ch2',
          type: 'bullets',
          heading: 'Skipped scene',
          items: [{ text: 'First point' }, { text: 'Second point' }],
          beats: [
            { say: 'This first beat should be skipped.' },
            { say: 'This second beat should also be skipped.' },
          ],
        },
      ]),
      'utf8'
    );

    const addBatch = await runCli(['add', batchFile], {
      env: home.env,
      cwd: repo.dir,
      expectFail: true,
    });
    assert.equal(addBatch.code, 1);
    assert.equal(addBatch.json.ok, false);
    assert.deepEqual(
      addBatch.json.results.map((r) => r.status),
      ['ready', 'rejected', 'skipped']
    );
    assert.ok(addBatch.json.results[1].errors.length > 0);

    await sse.waitFor(
      (e) => e.event === 'scene-ready' && e.data.scene.id === 's02-overview'
    );

    // Neither broken nor skipped scene appears in /api/film or SSE
    const filmAfterBatch = await requestJson(baseUrl, '/api/film');
    assert.deepEqual(
      filmAfterBatch.json.scenes.map((s) => s.id),
      ['s01-intro', 's02-overview']
    );
    assert.ok(
      !sse.events.some(
        (e) =>
          e.event === 'scene-ready' &&
          (e.data?.scene?.id === 's03-broken' || e.data?.scene?.id === 's04-skipped')
      )
    );

    // 4. Replace scene 1 -> re-gated, rev increments, scene-replaced emitted
    const repFile = path.join(repo.dir, 's1-v2.json');
    fs.writeFileSync(
      repFile,
      JSON.stringify({
        chapter: 'ch1',
        type: 'title',
        title: 'Math Explainer Revised',
        beats: [{ say: 'Welcome to the revised math module walkthrough.' }],
      }),
      'utf8'
    );
    const rep = await runCli(['replace', 's01-intro', repFile], {
      env: home.env,
      cwd: repo.dir,
    });
    assert.equal(rep.json.ok, true);
    assert.equal(rep.json.rev, 2);
    await sse.waitFor(
      (e) => e.event === 'scene-replaced' && e.data.scene.id === 's01-intro' && e.data.scene.rev === 2
    );

    // 5. Finish fails while ch2 has no scene
    const finFail = await runCli(['finish'], {
      env: home.env,
      cwd: repo.dir,
      expectFail: true,
    });
    assert.equal(finFail.code, 1);
    assert.equal(finFail.json.ok, false);
    assert.ok(finFail.json.errors.some((e) => e.code === 'finish.missing-chapter'));

    // 6. Add valid code scene for ch2, verify source text from disk, then finish
    const codeFile = path.join(repo.dir, 's3-code.json');
    fs.writeFileSync(
      codeFile,
      JSON.stringify({
        id: 's03-math-code',
        chapter: 'ch2',
        type: 'code',
        source: { file: 'math.mjs', start: 1, end: 7 },
        beats: [
          { say: 'The add function returns the sum of two numbers.', focus: [1, 3] },
          { say: 'The multiply function returns the product of two numbers.', focus: [5, 7] },
        ],
      }),
      'utf8'
    );
    const addCode = await runCli(['add', codeFile], { env: home.env, cwd: repo.dir });
    assert.equal(addCode.json.ok, true);

    const filmBeforeFinish = await requestJson(baseUrl, '/api/film');
    const codeRec = filmBeforeFinish.json.scenes.find((s) => s.id === 's03-math-code');
    assert.equal(codeRec.spec.source.text, sampleCode);

    // Audio WAV is served with Range support
    const audioRes = await fetch(new URL(codeRec.audioUrl, baseUrl), {
      headers: { Range: 'bytes=0-11' },
    });
    assert.equal(audioRes.status, 206);
    const audioHead = Buffer.from(await audioRes.arrayBuffer()).toString('ascii');
    assert.equal(audioHead.slice(0, 4), 'RIFF');

    const finOk = await runCli(['finish'], { env: home.env, cwd: repo.dir });
    assert.equal(finOk.json.ok, true);
    assert.equal(finOk.json.status, 'finished');
    await sse.waitFor((e) => e.event === 'finished');

    // 7. Security checks: wrong Host, wrong Bearer token, wrong Viewer token, traversal
    const badHost = await rawRequestWithHost(port, '/api/film', `evil.example:${port}`);
    assert.equal(badHost.status, 403);
    assert.ok(badHost.headers['content-security-policy']?.includes("script-src 'self'"));
    assert.equal(badHost.headers['x-content-type-options'], 'nosniff');
    assert.equal(badHost.headers['access-control-allow-origin'], undefined);

    const badBearer = await requestJson(baseUrl, '/api/control/status', {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(badBearer.status, 401);

    const badViewer = await requestJson(baseUrl, '/api/viewer', {
      method: 'POST',
      headers: { 'X-Viewer-Token': 'invalid-viewer-token' },
      body: { state: 'playing', sceneId: 's01-intro', positionMs: 0 },
    });
    assert.equal(badViewer.status, 401);

    // List shows running daemon
    const listed = await runCli(['list'], { env: home.env, cwd: repo.dir });
    assert.equal(listed.json.ok, true);
    assert.equal(listed.json.films[0].running, true);

    // 8. Stop ends daemon and cleans up
    const stopped = await runCli(['stop'], { env: home.env, cwd: repo.dir });
    assert.equal(stopped.json.ok, true);
    assert.equal(isPidAlive(daemonInfo.pid), false);
    assert.equal(fs.existsSync(filmPaths.daemonJson), false);

    const listedAfter = await runCli(['list'], { env: home.env, cwd: repo.dir });
    assert.equal(listedAfter.json.films[0].running, false);
  });
});
