import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  findChrome,
  findChromeSync,
  findFfmpeg,
  findFfprobe,
} from '../plugin/lib/chrome/find.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';
import { createLayoutChecker } from '../plugin/lib/chrome/layout-check.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_MODULE_URL = pathToFileURL(
  path.resolve(__dirname, '..', 'plugin', 'lib', 'chrome', 'session.mjs')
).href;

function waitForFirstJsonLine(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for child ready JSON\nstderr:\n${stderrBuf}`));
    }, timeoutMs);
    timer.unref?.();

    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
    }

    function onStdout(chunk) {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        cleanup();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(new Error(`Invalid JSON line from child: ${line} (${err.message})`));
        }
      }
    }

    function onStderr(chunk) {
      stderrBuf += chunk.toString('utf8');
    }

    function onExit(code, signal) {
      cleanup();
      reject(new Error(`Child exited early (code=${code}, signal=${signal})\nstderr:\n${stderrBuf}`));
    }

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
  });
}

function waitForChildExit(child, timeoutMs = 8000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error(`Timed out waiting for child process ${child.pid} to exit`));
    }, timeoutMs);
    timer.unref?.();
    function onExit(code, signal) {
      clearTimeout(timer);
      resolve({ code, signal });
    }
    child.once('exit', onExit);
  });
}

describe('chrome find + session + layout-check fallback', () => {
  const seenTempDirs = new Set();

  after(() => {
    const dirs = [...seenTempDirs];
    if (dirs.length > 0) {
      assertNoLeakedProcessesAndDirs({
        patterns: dirs,
        tempDirs: dirs,
      });
    }
  });

  it('finds Chrome, ffmpeg, and ffprobe on this host', async () => {
    const syncInfo = findChromeSync();
    assert.equal(syncInfo.found, true, 'Chrome should be found synchronously');
    assert.ok(syncInfo.path);

    const chrome = await findChrome();
    assert.equal(chrome.found, true);
    assert.match(chrome.version || '', /Chrome|Chromium/i);

    const ffmpeg = await findFfmpeg();
    assert.equal(ffmpeg.found, true);
    assert.match(ffmpeg.version || '', /ffmpeg/i);

    const ffprobe = await findFfprobe();
    assert.equal(ffprobe.found, true);
    assert.match(ffprobe.version || '', /ffprobe/i);
  });

  it('respects LIVE_EXPLAINER_CHROME override when missing', async () => {
    const prev = process.env.LIVE_EXPLAINER_CHROME;
    process.env.LIVE_EXPLAINER_CHROME = '/nonexistent/path/to/chrome';
    try {
      const syncInfo = findChromeSync();
      assert.equal(syncInfo.found, false);
      assert.equal(syncInfo.path, null);

      const checker = createLayoutChecker({ stageUrl: 'http://127.0.0.1:1/stage.html' });
      assert.equal(checker.mode, 'static');
      assert.equal(await checker.warmUp(), false);
      assert.deepEqual(checker.getResources(), { pids: [], tempDirs: [], children: [] });
      const res = await checker.check({ id: 's1', timing: { durationMs: 1000, beats: [] } });
      assert.deepEqual(res, { issues: [] });
      await checker.close();
    } finally {
      if (prev === undefined) delete process.env.LIVE_EXPLAINER_CHROME;
      else process.env.LIVE_EXPLAINER_CHROME = prev;
    }
  });

  it('launches headless Chrome, navigates, screenshots, and cleans up temp user-data-dir', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body style="margin:0;background:#0b0e14;color:#fff;font:40px sans-serif"><div id="msg">hello-cdp</div></body></html>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    let userDataDir = null;
    const session = await launchChrome({ width: 1920, height: 1080 });
    try {
      userDataDir = session.userDataDir;
      seenTempDirs.add(userDataDir);
      assert.equal(session.isAlive(), true);
      await session.navigate(`http://127.0.0.1:${port}/`);
      const text = await session.evaluate('document.getElementById("msg").textContent');
      assert.equal(text, 'hello-cdp');

      const dims = await session.evaluate('({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio })');
      assert.deepEqual(dims, { w: 1920, h: 1080, dpr: 1 });

      const png = await session.screenshot();
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    } finally {
      await session.close();
      server.closeAllConnections?.();
      server.close();
    }

    assert.equal(session.isAlive(), false);
    await assert.rejects(() => fs.stat(userDataDir), { code: 'ENOENT' });
  });

  it('layout checker throws layout.unavailable when Chrome cannot reach stageUrl', async () => {
    const checker = createLayoutChecker({
      stageUrl: 'http://127.0.0.1:1/stage.html',
      startupTimeoutMs: 2500,
      timeoutMs: 2500,
      onResourcesChange: (res) => {
        for (const d of res.tempDirs) seenTempDirs.add(d);
      },
    });
    assert.equal(checker.mode, 'chrome');
    try {
      await assert.rejects(
        () => checker.check({ id: 's1', timing: { durationMs: 2000, beats: [{ startMs: 0, endMs: 1500 }] } }),
        (err) => err && err.code === 'layout.unavailable'
      );
    } finally {
      await checker.close();
    }
    assert.deepEqual(checker.getResources().pids, []);
    assert.deepEqual(checker.getResources().tempDirs, []);
  });

  it('closes late-resolving Chrome sessions when layout-check times out mid-launch', async () => {
    let launchCount = 0;
    let closeCount = 0;
    let abortSignalsSeen = 0;

    const checker = createLayoutChecker({
      stageUrl: 'http://127.0.0.1:1/stage.html',
      startupTimeoutMs: 80,
      timeoutMs: 80,
      findChromeSyncImpl: () => ({ found: true, path: '/fake/chrome' }),
      launchChromeImpl: ({ signal }) => {
        launchCount++;
        signal?.addEventListener('abort', () => {
          abortSignalsSeen++;
        }, { once: true });
        // Intentionally ignore signal and resolve AFTER startupTimeoutMs to test the leak race
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              isAlive: () => true,
              async navigate() {},
              async evaluate() { return true; },
              async close() {
                closeCount++;
              },
            });
          }, 180);
        });
      },
    });

    try {
      await assert.rejects(
        () => checker.check({ id: 's-race', timing: { durationMs: 2000, beats: [{ startMs: 0, endMs: 1500 }] } }),
        (err) => err && err.code === 'layout.unavailable'
      );
    } finally {
      await checker.close();
    }

    assert.equal(launchCount, 2, 'Expected initial attempt + 1 retry');
    assert.equal(closeCount, launchCount, 'Every late-resolving session must be closed');
    assert.equal(abortSignalsSeen, launchCount, 'Expected AbortSignal fired on every timed-out launch');
  });

  it('separates cold-start startupTimeoutMs from per-scene timeoutMs and deduplicates warmUp()', async () => {
    let launchCount = 0;
    let closeCount = 0;
    const snapshots = [];

    const checker = createLayoutChecker({
      stageUrl: 'http://127.0.0.1:9999/stage.html',
      startupTimeoutMs: 600,
      timeoutMs: 120,
      onResourcesChange: (res) => snapshots.push(res),
      findChromeSyncImpl: () => ({ found: true, path: '/fake/chrome' }),
      launchChromeImpl: async ({ onSpawn, onClose }) => {
        launchCount++;
        const fakePid = 900000 + launchCount;
        const fakeDir = `/tmp/fake-warm-${launchCount}`;
        onSpawn?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
        // Cold start takes 220ms (> 120ms per-scene budget, < 600ms startup budget)
        await new Promise((r) => setTimeout(r, 220));
        let alive = true;
        return {
          pid: fakePid,
          userDataDir: fakeDir,
          isAlive: () => alive,
          async navigate() {},
          async evaluate(expr) {
            await new Promise((r) => setTimeout(r, 15));
            if (expr.includes('window.__lx.ready')) return true;
            return [];
          },
          async close() {
            alive = false;
            closeCount++;
            onClose?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
          },
        };
      },
    });

    try {
      // Trigger eager warmUp() concurrently with check() — both must share one launch
      const warmPromise = checker.warmUp();
      const checkPromise = checker.check({
        id: 's1',
        timing: { durationMs: 3000, beats: [{ startMs: 300, endMs: 2200 }] },
      });
      const [warmed, checkRes] = await Promise.all([warmPromise, checkPromise]);
      assert.equal(warmed, true);
      assert.deepEqual(checkRes, { issues: [] });
      assert.equal(launchCount, 1, 'warmUp() and concurrent check() must share a single Chrome launch');
      assert.equal(checker.getResources().pids.length, 1);
      assert.ok(snapshots.some((s) => s.pids.length === 1), 'onResourcesChange should report active Chrome PID');
    } finally {
      await checker.close();
    }

    assert.equal(closeCount, 1);
    assert.deepEqual(checker.getResources().pids, []);
    assert.deepEqual(checker.getResources().tempDirs, []);
  });

  it('cleans up Chrome and user-data-dir on unhandled SIGTERM without interfering with custom app handlers (R4)', async () => {
    // 1. Direct caller WITHOUT its own SIGTERM handler: session.mjs must kill Chrome, remove temp dir, and exit 143.
    const unhandledScript = `
      import { launchChrome } from ${JSON.stringify(SESSION_MODULE_URL)};
      const sess = await launchChrome({ width: 1280, height: 720 });
      console.log(JSON.stringify({ pid: sess.pid, userDataDir: sess.userDataDir }));
      setInterval(() => {}, 1000);
    `;
    const child1 = spawn(process.execPath, ['--input-type=module', '-e', unhandledScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let dir1 = null;
    try {
      const info = await waitForFirstJsonLine(child1);
      dir1 = info.userDataDir;
      seenTempDirs.add(dir1);
      assert.ok(Number.isInteger(info.pid) && info.pid > 0);
      await fs.stat(dir1);

      child1.kill('SIGTERM');
      const exit1 = await waitForChildExit(child1, 6000);
      assert.equal(exit1.code, 143, `Expected exit code 143 on unhandled SIGTERM, got ${JSON.stringify(exit1)}`);

      await assert.rejects(() => fs.stat(dir1), { code: 'ENOENT' });
      assertNoLeakedProcessesAndDirs({
        patterns: [dir1],
        tempDirs: [dir1],
      });
    } finally {
      if (child1.exitCode === null && child1.signalCode === null) {
        child1.kill('SIGKILL');
      }
      if (dir1) {
        await fs.rm(dir1, { recursive: true, force: true }).catch(() => {});
      }
    }

    // 2. Host app WITH its own process.once('SIGTERM') handler (like daemon.mjs): session.mjs must NOT hijack it.
    const handledScript = `
      import { launchChrome } from ${JSON.stringify(SESSION_MODULE_URL)};
      let sess = null;
      process.once('SIGTERM', async () => {
        if (sess) await sess.close();
        process.stdout.write('APP_HANDLER_OK\\n');
        process.exit(0);
      });
      sess = await launchChrome({ width: 1280, height: 720 });
      console.log(JSON.stringify({ pid: sess.pid, userDataDir: sess.userDataDir }));
      setInterval(() => {}, 1000);
    `;
    const child2 = spawn(process.execPath, ['--input-type=module', '-e', handledScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let dir2 = null;
    let extraOut = '';
    try {
      const info = await waitForFirstJsonLine(child2);
      dir2 = info.userDataDir;
      seenTempDirs.add(dir2);
      child2.stdout.on('data', (chunk) => {
        extraOut += chunk.toString('utf8');
      });

      child2.kill('SIGTERM');
      const exit2 = await waitForChildExit(child2, 8000);
      assert.equal(exit2.code, 0, `Expected custom app SIGTERM handler to exit 0, got ${JSON.stringify(exit2)}`);
      assert.match(extraOut, /APP_HANDLER_OK/);
      await assert.rejects(() => fs.stat(dir2), { code: 'ENOENT' });
      assertNoLeakedProcessesAndDirs({
        patterns: [dir2],
        tempDirs: [dir2],
      });
    } finally {
      if (child2.exitCode === null && child2.signalCode === null) {
        child2.kill('SIGKILL');
      }
      if (dir2) {
        await fs.rm(dir2, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  it('aborts in-flight warmUp() cleanly when close() is called mid-launch or mid-navigate (R5)', async () => {
    // Case A: close() called while launchChromeImpl is still pending
    let abortFired = false;
    let fakeCloseCount = 0;
    const checkerA = createLayoutChecker({
      stageUrl: 'http://127.0.0.1:9999/stage.html',
      startupTimeoutMs: 30000,
      timeoutMs: 8000,
      findChromeSyncImpl: () => ({ found: true, path: '/fake/chrome' }),
      launchChromeImpl: ({ signal, onSpawn, onClose }) => {
        const fakePid = 910001;
        const fakeDir = '/tmp/fake-r5-launch';
        onSpawn?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({
              pid: fakePid,
              userDataDir: fakeDir,
              isAlive: () => true,
              async navigate() {},
              async evaluate() { return true; },
              async close() {
                fakeCloseCount++;
                onClose?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
              },
            });
          }, 15000);
          timer.unref?.();
          signal?.addEventListener('abort', () => {
            abortFired = true;
            clearTimeout(timer);
            onClose?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
            const err = new Error('Chrome launch aborted');
            err.code = 'CHROME_ABORTED';
            reject(err);
          }, { once: true });
        });
      },
    });

    const warmA = checkerA.warmUp();
    warmA.catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    const tA0 = Date.now();
    await checkerA.close();
    const closeAMs = Date.now() - tA0;
    await assert.rejects(() => warmA);
    assert.equal(abortFired, true, 'close() must abort warmUp() AbortSignal');
    assert.equal(fakeCloseCount, 0);
    assert.ok(closeAMs < 1500, `Expected close() during warmUp launch to settle fast, took ${closeAMs}ms`);
    assert.deepEqual(checkerA.getResources().pids, []);
    assert.deepEqual(checkerA.getResources().tempDirs, []);

    // Case B: close() called while session.navigate() is hanging during warmUp()
    let navStartedResolve;
    const navStarted = new Promise((r) => { navStartedResolve = r; });
    let navSessionClosed = false;
    const checkerB = createLayoutChecker({
      stageUrl: 'http://127.0.0.1:9999/stage.html',
      startupTimeoutMs: 30000,
      timeoutMs: 8000,
      findChromeSyncImpl: () => ({ found: true, path: '/fake/chrome' }),
      launchChromeImpl: async ({ onSpawn, onClose }) => {
        const fakePid = 910002;
        const fakeDir = '/tmp/fake-r5-nav';
        onSpawn?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
        let alive = true;
        return {
          pid: fakePid,
          userDataDir: fakeDir,
          isAlive: () => alive,
          navigate() {
            navStartedResolve();
            return new Promise(() => {}); // intentionally hangs until aborted
          },
          async evaluate() { return true; },
          async close() {
            alive = false;
            navSessionClosed = true;
            onClose?.({ pid: fakePid, userDataDir: fakeDir, kind: 'chrome' });
          },
        };
      },
    });

    const warmB = checkerB.warmUp();
    warmB.catch(() => {});
    await navStarted;
    const tB0 = Date.now();
    await checkerB.close();
    const closeBMs = Date.now() - tB0;
    await assert.rejects(() => warmB);
    assert.equal(navSessionClosed, true, 'close() must close active session during hung navigate()');
    assert.ok(closeBMs < 1500, `Expected close() during warmUp navigate to settle fast, took ${closeBMs}ms`);
    assert.deepEqual(checkerB.getResources().pids, []);
    assert.deepEqual(checkerB.getResources().tempDirs, []);

    // Case C: Real headless Chrome warmUp() aborted mid-flight by close() leaves zero leaked processes/dirs
    const slowServer = http.createServer((req, res) => {
      // Hold connection open so Chrome stays inside navigate() until closed
      req.on('close', () => {
        res.end();
      });
    });
    await new Promise((r) => slowServer.listen(0, '127.0.0.1', r));
    const slowPort = slowServer.address().port;
    const realDirs = new Set();
    const checkerReal = createLayoutChecker({
      stageUrl: `http://127.0.0.1:${slowPort}/stage.html`,
      startupTimeoutMs: 30000,
      timeoutMs: 8000,
      onResourcesChange: (res) => {
        for (const d of res.tempDirs) {
          realDirs.add(d);
          seenTempDirs.add(d);
        }
      },
    });

    try {
      const warmReal = checkerReal.warmUp();
      warmReal.catch(() => {});
      // Let Chrome spawn and enter startup/navigation before calling close()
      await new Promise((r) => setTimeout(r, 250));
      const tR0 = Date.now();
      await checkerReal.close();
      const closeRealMs = Date.now() - tR0;
      await assert.rejects(() => warmReal);
      assert.ok(closeRealMs < 6000, `Expected real Chrome warmUp abort to settle cleanly, took ${closeRealMs}ms`);
      assert.deepEqual(checkerReal.getResources().pids, []);
      assert.deepEqual(checkerReal.getResources().tempDirs, []);
      if (realDirs.size > 0) {
        assertNoLeakedProcessesAndDirs({
          patterns: [...realDirs],
          tempDirs: [...realDirs],
        });
      }
    } finally {
      await checkerReal.close().catch(() => {});
      slowServer.closeAllConnections?.();
      slowServer.close();
    }
  });
});
