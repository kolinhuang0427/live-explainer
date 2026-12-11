import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createTempHome, createTempDir } from './helpers/temp-home.mjs';
import { openSseStream, requestJson } from './helpers/http.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';
import {
  atomicWriteJson,
  createFilmRecord,
  inspectProcess,
  isPidAlive,
  readDaemonInfo,
} from '../plugin/lib/store.mjs';
import { getFilmPaths } from '../plugin/lib/paths.mjs';

const CLI_PATH = path.resolve('plugin/scripts/live-explainer');

function runCli(args, { env, cwd, input, expectFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLI_PATH, args, {
      env,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      let json = null;
      try {
        json = stdout.trim() ? JSON.parse(stdout.trim()) : null;
      } catch {
        // non-JSON (e.g., --help)
      }
      if (!expectFail && code !== 0) {
        reject(
          new Error(
            `CLI failed (${args.join(' ')}): code=${code}\nstdout=${stdout}\nstderr=${stderr}`
          )
        );
        return;
      }
      if (expectFail && code === 0) {
        reject(
          new Error(
            `Expected CLI to fail (${args.join(' ')}), but exited 0: ${stdout}`
          )
        );
        return;
      }
      resolve({ code, json, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

describe('e2e CLI commands (stdin, --after, remove, stale daemon, demo)', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('supports stdin (-), outline update, --after insertion, remove, offline status, and stale pid detection', async () => {
    const home = createTempHome('lx-cli-home-');
    const work = createTempDir('lx-cli-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup()
    );

    const started = await runCli(
      [
        'start',
        '--title',
        'CLI Ops Film',
        '--voice',
        'none',
        '--no-open',
      ],
      { env: home.env, cwd: work.dir }
    );
    assert.equal(started.json.ok, true);
    const filmId = started.json.film;
    const baseUrl = started.json.url;
    const paths = getFilmPaths(home.dir, filmId);
    const daemonInfo = readDaemonInfo(paths.daemonJson);
    assert.ok(daemonInfo && daemonInfo.alive);

    cleanups.push(async () => {
      try {
        await runCli(['stop', '--film', filmId], { env: home.env, cwd: work.dir });
      } catch {
        if (isPidAlive(daemonInfo.pid)) {
          try {
            process.kill(daemonInfo.pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    });

    const sse = openSseStream(baseUrl);
    cleanups.push(() => sse.close());
    await sse.ready;
    await sse.waitFor((e) => e.event === 'film');

    // outline via stdin (-)
    const outRes = await runCli(['outline', '-'], {
      env: home.env,
      cwd: work.dir,
      input: JSON.stringify([
        { id: 'ch1', title: 'Chapter One' },
        { id: 'ch2', title: 'Chapter Two' },
      ]),
    });
    assert.equal(outRes.json.ok, true);
    await sse.waitFor((e) => e.event === 'outline');

    // add s01 and s03 via stdin
    const add13 = await runCli(['add', '-'], {
      env: home.env,
      cwd: work.dir,
      input: JSON.stringify([
        {
          id: 's01-start',
          chapter: 'ch1',
          type: 'title',
          title: 'Start Here',
          beats: [{ say: 'Welcome to the CLI test film.' }],
        },
        {
          id: 's03-end',
          chapter: 'ch2',
          type: 'recap',
          heading: 'Summary',
          points: ['First summary point', 'Second summary point'],
          beats: [
            { say: 'First, we covered the basics cleanly.' },
            { say: 'Second, we verified progressive insertion.' },
          ],
        },
      ]),
    });
    assert.equal(add13.json.ok, true);
    assert.equal(add13.json.results.length, 2);

    // add --after s01-start s02-middle via stdin
    const addMid = await runCli(['add', '--after', 's01-start', '-'], {
      env: home.env,
      cwd: work.dir,
      input: JSON.stringify({
        id: 's02-middle',
        chapter: 'ch1',
        type: 'callout',
        value: '42',
        label: 'Test scenes',
        text: 'Inserted cleanly right after the opening title scene.',
        beats: [{ say: 'Forty two scenes can be inserted at any position.' }],
      }),
    });
    assert.equal(addMid.json.ok, true);

    const filmAfterInsert = await requestJson(baseUrl, '/api/film');
    assert.deepEqual(
      filmAfterInsert.json.scenes.map((s) => s.id),
      ['s01-start', 's02-middle', 's03-end']
    );

    // remove s02-middle
    const rem = await runCli(['remove', 's02-middle'], {
      env: home.env,
      cwd: work.dir,
    });
    assert.equal(rem.json.ok, true);
    await sse.waitFor((e) => e.event === 'scene-removed' && e.data.id === 's02-middle');

    const filmAfterRem = await requestJson(baseUrl, '/api/film');
    assert.deepEqual(
      filmAfterRem.json.scenes.map((s) => s.id),
      ['s01-start', 's03-end']
    );

    // Re-read daemon.json right before SIGKILL so we capture any Chrome child/tempDirs
    const latestDaemonInfo = readDaemonInfo(paths.daemonJson) || daemonInfo;
    const recordedDirs = Array.isArray(latestDaemonInfo.tempDirs)
      ? latestDaemonInfo.tempDirs
      : [];

    // Simulate crashed daemon (SIGKILL) and verify CLI detects stale pid and stop cleans up
    process.kill(daemonInfo.pid, 'SIGKILL');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isPidAlive(daemonInfo.pid)) {
      await new Promise((r) => setTimeout(r, 30));
    }

    const crashedErr = await runCli(['note', 'hello'], {
      env: home.env,
      cwd: work.dir,
      expectFail: true,
    });
    assert.equal(crashedErr.json.ok, false);
    assert.match(crashedErr.json.error, /crashed|stale pid/i);

    const offlineStatus = await runCli(['status'], {
      env: home.env,
      cwd: work.dir,
    });
    assert.equal(offlineStatus.json.ok, true);
    assert.equal(offlineStatus.json.running, false);
    assert.equal(offlineStatus.json.staleDaemon, true);

    const cleanupStop = await runCli(['stop'], {
      env: home.env,
      cwd: work.dir,
    });
    assert.equal(cleanupStop.json.ok, true);
    assert.equal(cleanupStop.json.staleCleaned, true);
    assert.equal(fs.existsSync(paths.daemonJson), false);

    // Assert zero leaked processes (including any warmed-up Chrome child) and zero leaked child userDataDirs!
    assertNoLeakedProcessesAndDirs({
      patterns: [home.dir, work.dir, ...recordedDirs],
      tempDirs: recordedDirs,
    });
  });

  it('runs demo --gap 0 --voice fake --no-open with real Chrome layout checking', async () => {
    const home = createTempHome('lx-demo-home-');
    const work = createTempDir('lx-demo-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup()
    );

    const demoRes = await runCli(
      ['demo', '--gap', '0', '--voice', 'fake', '--no-open'],
      { env: home.env, cwd: work.dir }
    );
    const filmId = demoRes.json?.film;
    const paths = filmId ? getFilmPaths(home.dir, filmId) : null;

    cleanups.push(async () => {
      if (!filmId) return;
      const info = paths ? readDaemonInfo(paths.daemonJson) : null;
      const dirs = Array.isArray(info?.tempDirs) ? info.tempDirs : [];
      try {
        await runCli(['stop', '--film', filmId], { env: home.env, cwd: work.dir });
      } catch {
        if (info?.pid && isPidAlive(info.pid)) {
          try {
            process.kill(info.pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
      assertNoLeakedProcessesAndDirs({
        patterns: [home.dir, work.dir, ...dirs],
        tempDirs: dirs,
      });
    });

    assert.equal(demoRes.json.ok, true);
    assert.ok(demoRes.json.results.length >= 9);
    assert.ok(demoRes.json.results.every((r) => r.status === 'ready'));
    assert.equal(demoRes.json.finish.status, 'finished');
    assert.equal(demoRes.json.capabilities.layoutCheck, 'chrome');

    // Stop cleanly
    const stopped = await runCli(['stop', '--film', filmId], {
      env: home.env,
      cwd: work.dir,
    });
    assert.equal(stopped.json.ok, true);
    const infoAfter = readDaemonInfo(paths.daemonJson);
    assert.equal(infoAfter, null);
  });

  it('rolls back failed start so no orphaned open film hijacks cwd default', async () => {
    const home = createTempHome('lx-rollback-home-');
    const work = createTempDir('lx-rollback-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup(),
      async () =>
        assertNoLeakedProcessesAndDirs({
          patterns: [home.dir, work.dir],
        })
    );

    // Neither neural voice is set up in this empty home, so asking for either by name fails at start
    for (const voice of ['phonon', 'kokoro']) {
      const failed = await runCli(
        ['start', '--title', `Fail ${voice}`, '--voice', voice, '--no-open'],
        { env: home.env, cwd: work.dir, expectFail: true }
      );
      assert.equal(failed.code, 1, voice);
      assert.equal(failed.json.ok, false, voice);
    }

    const listed = await runCli(['list'], { env: home.env, cwd: work.dir });
    assert.equal(listed.json.ok, true);
    assert.equal(listed.json.films.length, 0);
  });

  it('stops cleanly during Chrome warmUp() without leaking processes or temp dirs (R5)', async () => {
    const home = createTempHome('lx-warmup-stop-');
    const work = createTempDir('lx-warmup-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup(),
      async () =>
        assertNoLeakedProcessesAndDirs({
          patterns: [home.dir, work.dir],
        })
    );

    const started = await runCli(
      ['start', '--title', 'Warmup Stop Test', '--voice', 'fake', '--no-open'],
      { env: home.env, cwd: work.dir }
    );
    assert.equal(started.json.ok, true);
    const filmId = started.json.film;

    // Immediately stop while Chrome warmUp() is in flight
    const stopped = await runCli(['stop', '--film', filmId], {
      env: home.env,
      cwd: work.dir,
    });
    assert.equal(stopped.json.ok, true);
    assert.equal(stopped.json.stopped, true);
    const paths = getFilmPaths(home.dir, filmId);
    assert.equal(readDaemonInfo(paths.daemonJson), null);
  });

  it('protects unrelated live PIDs and unsafe dirs in CLI list/stop/start (R1)', async () => {
    const home = createTempHome('lx-cli-r1-home-');
    const work = createTempDir('lx-cli-r1-work-');
    const outsideDir = fs.mkdtempSync(path.resolve('tests', 'lx-cli-outside-'));
    const nonLxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-cli-dir-'));
    const sleepChild = spawn('sleep', ['30'], { stdio: 'ignore' });

    cleanups.push(
      async () => {
        try {
          sleepChild.kill('SIGKILL');
        } catch {
          // ignore
        }
      },
      async () => fs.rmSync(outsideDir, { recursive: true, force: true }),
      async () => fs.rmSync(nonLxDir, { recursive: true, force: true }),
      async () => home.cleanup(),
      async () => work.cleanup()
    );

    const liveSleep = inspectProcess(sleepChild.pid);
    assert.ok(liveSleep);

    const { paths } = createFilmRecord({
      homeDir: home.dir,
      id: 'decoy-film',
      title: 'Decoy Film',
      cwd: work.dir,
    });
    atomicWriteJson(paths.daemonJson, {
      pid: 99999998,
      lstart: 'Thu Jan  1 00:00:00 1970',
      command: 'node decoy',
      children: [
        {
          pid: sleepChild.pid,
          kind: 'decoy-sleep',
          lstart: 'Thu Jan  1 00:00:00 1970',
          command: liveSleep.command,
          userDataDir: nonLxDir,
        },
      ],
      tempDirs: [outsideDir, nonLxDir],
    });

    const listRes = await runCli(['list'], { env: home.env, cwd: work.dir });
    assert.equal(listRes.json.ok, true);
    assert.equal(isPidAlive(sleepChild.pid), true);
    assert.equal(fs.existsSync(outsideDir), true);
    assert.equal(fs.existsSync(nonLxDir), true);
    assert.ok(listRes.json.skippedDirs.includes(outsideDir));
    assert.ok(listRes.json.skippedDirs.includes(nonLxDir));
  });

  it('aborts offline export cleanly on SIGTERM with exit code 130 and zero leaks (R4)', async () => {
    const home = createTempHome('lx-exp-sig-home-');
    const work = createTempDir('lx-exp-sig-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup(),
      async () =>
        assertNoLeakedProcessesAndDirs({
          patterns: [home.dir, work.dir],
        })
    );

    const outlinePath = path.join(work.dir, 'outline.json');
    fs.writeFileSync(
      outlinePath,
      JSON.stringify([{ id: 'ch1', title: 'Chapter One' }]),
      'utf8'
    );

    const started = await runCli(
      [
        'start',
        '--title',
        'Offline Export Abort',
        '--outline',
        outlinePath,
        '--voice',
        'fake',
        '--no-open',
      ],
      { env: home.env, cwd: work.dir }
    );
    const filmId = started.json.film;

    await runCli(['add', '-'], {
      env: home.env,
      cwd: work.dir,
      input: JSON.stringify({
        id: 's01-title',
        chapter: 'ch1',
        type: 'title',
        title: 'Export Abort Scene',
        beats: [
          {
            say: 'This scene narration is long enough to keep rendering active while we interrupt export with a signal.',
          },
        ],
      }),
    });

    await runCli(['stop', '--film', filmId], { env: home.env, cwd: work.dir });

    // Spawn offline export, wait for rendering to begin on stderr, then send SIGTERM
    const expResult = await new Promise((resolve, reject) => {
      const child = spawn(CLI_PATH, ['export', '--film', filmId], {
        env: home.env,
        cwd: work.dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const outChunks = [];
      const errChunks = [];
      let signaled = false;

      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => {
        errChunks.push(c);
        if (!signaled && Buffer.concat(errChunks).toString('utf8').includes('scene-rendering')) {
          signaled = true;
          setTimeout(() => {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }, 150);
        }
      });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        resolve({
          code,
          signal,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
    });

    assert.equal(expResult.code, 130);
    const parsedOut = JSON.parse(expResult.stdout.trim());
    assert.equal(parsedOut.ok, false);
    assert.equal(parsedOut.interrupted, true);
  });

  it('keeps doctor output compact (<= 12 voices) by default and returns full list with --voices (T1)', async () => {
    const home = createTempHome('lx-doc-cli-');
    const work = createTempDir('lx-doc-work-');
    cleanups.push(
      async () => home.cleanup(),
      async () => work.cleanup()
    );

    const compact = await runCli(['doctor'], { env: home.env, cwd: work.dir });
    assert.equal(compact.json.ok, true);
    assert.ok(compact.stdout.length < 4096, `doctor stdout too large: ${compact.stdout.length} bytes`);
    assert.ok(compact.json.tts.say.voices.length <= 12);
    assert.ok(compact.json.tts.say.voiceCount >= compact.json.tts.say.voices.length);
    if (compact.json.tts.say.available && compact.json.tts.say.defaultVoice) {
      const def = compact.json.tts.say.voices.find((v) => v.default === true);
      assert.ok(def, 'default voice must be marked default: true');
      assert.equal(def.name, compact.json.tts.say.defaultVoice);
    }

    const full = await runCli(['doctor', '--voices'], { env: home.env, cwd: work.dir });
    assert.equal(full.json.ok, true);
    assert.equal(full.json.tts.say.voices.length, full.json.tts.say.voiceCount);
    assert.equal(full.json.tts.say.voicesTruncated, false);
  });
});
