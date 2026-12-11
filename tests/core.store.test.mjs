import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createTempHome, createTempDir } from './helpers/temp-home.mjs';
import {
  atomicWriteJson,
  createFilmRecord,
  findDefaultFilmId,
  inspectProcess,
  isPidAlive,
  listFilms,
  loadFilm,
  saveFilm,
  sweepStaleDaemon,
  toPublicFilm,
} from '../plugin/lib/store.mjs';

describe('core store & paths', () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()();
  });

  it('creates film atomically with 0600 token and no leftover tmp files', () => {
    const home = createTempHome();
    cleanups.push(() => home.cleanup());

    const { film, paths, token } = createFilmRecord({
      homeDir: home.dir,
      title: 'Test Film',
      subtitle: 'Sub',
      root: '/tmp/example-root',
      cwd: '/tmp/cwd-a',
      outline: [{ id: 'ch1', title: 'Intro' }],
      voice: { engine: 'fake', rate: 185 },
    });

    assert.ok(film.id);
    assert.equal(film.title, 'Test Film');
    assert.equal(film.status, 'open');
    assert.ok(token.length >= 32);

    const tokenStat = fs.statSync(paths.tokenFile);
    assert.equal(tokenStat.mode & 0o777, 0o600);

    const dirFiles = fs.readdirSync(paths.dir);
    assert.ok(!dirFiles.some((f) => f.startsWith('.tmp.')));

    const loaded = loadFilm(home.dir, film.id);
    assert.equal(loaded.film.id, film.id);
    assert.equal(loaded.film.title, 'Test Film');

    const pub = toPublicFilm({
      ...loaded.film,
      scenes: [
        {
          id: 's01-title',
          rev: 1,
          chapter: 'ch1',
          type: 'title',
          spec: { title: 'Hi', beats: [{ say: 'Hello world here now.' }] },
          timing: { durationMs: 3000, beats: [{ startMs: 300, endMs: 2500, caption: 'Hello world here now.' }] },
          audioUrl: '/media/s01-title.1.wav',
          audioFile: 's01-title.1.wav',
        },
      ],
    });
    assert.equal(pub.root, undefined);
    assert.equal(pub.cwd, undefined);
    assert.equal(pub.scenes[0].meta.filmTitle, 'Test Film');
    assert.equal(pub.scenes[0].meta.chapterTitle, 'Intro');
  });

  it('resolves the default film: newest running one for cwd, else newest for cwd, else newest', () => {
    const home = createTempHome();
    cleanups.push(() => home.cleanup());
    const cwdA = createTempDir();
    const cwdB = createTempDir();
    cleanups.push(() => cwdA.cleanup(), () => cwdB.cleanup());

    const f1 = createFilmRecord({
      homeDir: home.dir,
      id: 'film-1',
      title: 'F1',
      cwd: cwdA.dir,
    });
    f1.film.createdAt = '2026-01-01T00:00:00.000Z';
    saveFilm(home.dir, f1.film);

    const f2 = createFilmRecord({
      homeDir: home.dir,
      id: 'film-2',
      title: 'F2',
      cwd: cwdB.dir,
    });
    f2.film.createdAt = '2026-01-02T00:00:00.000Z';
    saveFilm(home.dir, f2.film);

    assert.equal(findDefaultFilmId(home.dir, cwdA.dir), 'film-1');
    assert.equal(findDefaultFilmId(home.dir, cwdB.dir), 'film-2');

    // Finishing a film does not hand "export" or "stop" to a film from another folder
    f1.film.status = 'finished';
    saveFilm(home.dir, f1.film);
    assert.equal(findDefaultFilmId(home.dir, cwdA.dir), 'film-1');

    // ... nor to an older film in the same folder that was abandoned while still open
    const f0 = createFilmRecord({ homeDir: home.dir, id: 'film-0', title: 'F0', cwd: cwdA.dir });
    f0.film.createdAt = '2025-12-31T00:00:00.000Z';
    saveFilm(home.dir, f0.film);
    assert.equal(findDefaultFilmId(home.dir, cwdA.dir), 'film-1');

    // With two players running here, changes go to the open film; stop and export go to the newest
    for (const { paths } of [f0, f1]) {
      fs.writeFileSync(paths.daemonJson, JSON.stringify({ pid: process.pid, port: 1 }));
    }
    const running = listFilms(home.dir).filter((f) => f.running).map((f) => f.id);
    assert.deepEqual(running, ['film-1', 'film-0']);
    assert.equal(findDefaultFilmId(home.dir, cwdA.dir), 'film-1');
    assert.equal(findDefaultFilmId(home.dir, cwdA.dir, { changesFilm: true }), 'film-0');

    const elsewhere = createTempDir();
    cleanups.push(() => elsewhere.cleanup());
    assert.equal(findDefaultFilmId(home.dir, elsewhere.dir), 'film-1');
  });

  it('detects stale daemon pid in listFilms', () => {
    const home = createTempHome();
    cleanups.push(() => home.cleanup());

    const { film, paths } = createFilmRecord({
      homeDir: home.dir,
      id: 'film-stale',
      title: 'Stale',
    });

    atomicWriteJson(paths.daemonJson, {
      pid: 99999999,
      port: 12345,
      url: 'http://127.0.0.1:12345/',
    });

    const list = listFilms(home.dir);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, film.id);
    assert.equal(list[0].running, false);
    assert.equal(list[0].staleDaemon, true);
  });

  it('refuses to signal unrelated live PID with mismatched lstart or delete unsafe tempDirs (R1)', async () => {
    const home = createTempHome();
    const outsideTmpDir = fs.mkdtempSync(path.resolve('tests', 'lx-outside-tmpdir-'));
    const nonLxTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-lx-prefix-'));
    const safeLxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-safe-sweep-'));
    const sleepChild = spawn('sleep', ['30'], { stdio: 'ignore' });

    cleanups.push(
      () => {
        try {
          sleepChild.kill('SIGKILL');
        } catch {
          // ignore
        }
      },
      () => fs.rmSync(outsideTmpDir, { recursive: true, force: true }),
      () => fs.rmSync(nonLxTmpDir, { recursive: true, force: true }),
      () => fs.rmSync(safeLxDir, { recursive: true, force: true }),
      () => home.cleanup()
    );

    const liveSleep = inspectProcess(sleepChild.pid);
    assert.ok(liveSleep && liveSleep.lstart && liveSleep.command);

    const { paths } = createFilmRecord({
      homeDir: home.dir,
      id: 'film-r1-safety',
      title: 'Safety Test',
    });

    atomicWriteJson(paths.daemonJson, {
      pid: 99999999,
      lstart: 'Thu Jan  1 00:00:00 1970',
      command: 'node fake-daemon',
      children: [
        {
          pid: sleepChild.pid,
          kind: 'sleep-decoy',
          lstart: 'Thu Jan  1 00:00:00 1970', // mismatched lstart
          command: liveSleep.command,
          userDataDir: nonLxTmpDir,
        },
        {
          pid: process.ppid, // protected ppid even if metadata matched
          kind: 'protected-ppid',
          lstart: 'Thu Jan  1 00:00:00 1970',
          command: 'parent',
        },
      ],
      tempDirs: [outsideTmpDir, nonLxTmpDir, safeLxDir],
    });

    const swept = sweepStaleDaemon(paths.dir);
    assert.equal(swept.swept, true);
    assert.equal(isPidAlive(sleepChild.pid), true, 'Unrelated sleep process must survive');
    assert.ok(swept.skippedPids.includes(sleepChild.pid));
    assert.equal(fs.existsSync(outsideTmpDir), true, 'Dir outside os.tmpdir() must survive');
    assert.equal(fs.existsSync(nonLxTmpDir), true, 'Dir without lx- prefix must survive');
    assert.equal(fs.existsSync(safeLxDir), false, 'Safe lx- dir in os.tmpdir() should be removed');
    assert.ok(swept.skippedDirs.includes(outsideTmpDir));
    assert.ok(swept.skippedDirs.includes(nonLxTmpDir));
    assert.equal(fs.existsSync(paths.daemonJson), false);
  });
});
