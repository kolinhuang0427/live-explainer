import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTempHome } from './helpers/temp-home.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT, 'plugin', 'scripts', 'live-explainer');

async function runCli(args, env, stdinText) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    env,
    input: stdinText,
    timeout: 20000,
  });
  return {
    json: JSON.parse(stdout.trim()),
    stderr,
  };
}

async function runCliWithStdin(args, env, payload) {
  return new Promise((resolve, reject) => {
    const proc = execFile(
      process.execPath,
      [CLI_PATH, ...args],
      { env, timeout: 20000 },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        try {
          resolve({ json: JSON.parse(stdout.trim()), stderr });
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
    if (payload !== undefined) {
      proc.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
    }
    proc.stdin.end();
  });
}

async function waitForCondition(fn, timeoutMs = 15000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms (last value: ${JSON.stringify(lastVal)})`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('player smoke test in headless Chrome', () => {
  let tempHome = null;
  let chrome = null;
  let filmId = null;
  let daemonPid = null;
  const seenDirs = new Set();

  after(async () => {
    if (chrome?.userDataDir) seenDirs.add(chrome.userDataDir);
    if (tempHome?.dir) seenDirs.add(tempHome.dir);
    if (chrome) {
      await chrome.close().catch(() => {});
      chrome = null;
    }
    if (tempHome && filmId) {
      await runCli(['stop', '--film', filmId], tempHome.env).catch(() => {});
    }
    if (daemonPid && isPidAlive(daemonPid)) {
      try {
        process.kill(daemonPid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    if (tempHome) {
      tempHome.cleanup();
      tempHome = null;
    }
    const dirs = [...seenDirs];
    if (dirs.length > 0) {
      assertNoLeakedProcessesAndDirs({
        patterns: dirs,
        tempDirs: dirs,
      });
    }
  });

  it('transitions waiting-first -> playing -> holding -> playing -> ended with zero errors or off-origin requests', async () => {
    tempHome = createTempHome('lx-player-smoke-');
    seenDirs.add(tempHome.dir);
    const outline = [{ id: 'ch1', title: 'Overview' }];
    const outlinePath = path.join(tempHome.dir, 'outline.json');
    await fs.writeFile(outlinePath, JSON.stringify(outline), 'utf8');

    const startRes = await runCli(
      [
        'start',
        '--title', 'Player Smoke Test',
        '--subtitle', 'Progressive live playback',
        '--outline', outlinePath,
        '--voice', 'fake',
        '--no-open',
      ],
      tempHome.env
    );
    assert.equal(startRes.json.ok, true);
    filmId = startRes.json.film;
    const baseUrl = startRes.json.url;
    const origin = new URL(baseUrl).origin;

    const daemonMeta = JSON.parse(
      await fs.readFile(path.join(tempHome.dir, 'films', filmId, 'daemon.json'), 'utf8')
    );
    daemonPid = daemonMeta.pid;

    chrome = await launchChrome({ width: 1280, height: 720, autoplay: true });
    seenDirs.add(chrome.userDataDir);
    await chrome.page.send('Network.enable');
    await chrome.page.send('Log.enable');

    const consoleErrors = [];
    const pageExceptions = [];
    const failedRequests = [];
    const offOriginRequests = [];

    chrome.page.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push(params.args?.map((a) => a.value ?? a.description).join(' '));
      }
    });
    chrome.page.on('Runtime.exceptionThrown', (params) => {
      pageExceptions.push(params.exceptionDetails?.text || 'uncaught exception');
    });
    chrome.page.on('Network.requestWillBeSent', (params) => {
      const reqUrl = params.request?.url || '';
      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') return;
      try {
        if (new URL(reqUrl).origin !== origin) {
          offOriginRequests.push(reqUrl);
        }
      } catch {
        offOriginRequests.push(reqUrl);
      }
    });
    chrome.page.on('Network.loadingFailed', (params) => {
      // Ignore canceled SSE stream on teardown if any
      if (params.canceled) return;
      failedRequests.push(`${params.type}: ${params.errorText}`);
    });
    chrome.page.on('Network.responseReceived', (params) => {
      if (params.response && params.response.status >= 400) {
        failedRequests.push(`HTTP ${params.response.status} ${params.response.url}`);
      }
    });

    await chrome.navigate(baseUrl, { waitForLoad: true });

    // 1. waiting-first
    await waitForCondition(async () => {
      const st = await chrome.evaluate('window.__player?.state');
      return st === 'waiting-first';
    }, 8000);

    // 2. Add scene 1 (~3s with fake voice) -> playing
    const scene1 = {
      id: 's01-title',
      chapter: 'ch1',
      type: 'title',
      title: 'Smoke Test Scene One',
      subtitle: 'Waiting then playing',
      beats: [{ say: 'First scene plays live as soon as it passes.' }],
    };
    const add1 = await runCliWithStdin(['add', '--film', filmId, '-'], tempHome.env, scene1);
    assert.equal(add1.json.ok, true);

    await waitForCondition(async () => {
      const info = await chrome.evaluate('({ state: window.__player?.state, sceneId: window.__player?.sceneId })');
      return info.state === 'playing' && info.sceneId === 's01-title' ? info : null;
    }, 8000);

    // 3. Wait for scene 1 to finish -> holding
    await waitForCondition(async () => {
      const st = await chrome.evaluate('window.__player?.state');
      return st === 'holding';
    }, 10000);

    // 4. Add scene 2 -> playing scene 2
    const scene2 = {
      id: 's02-callout',
      chapter: 'ch1',
      type: 'callout',
      label: 'Progressive playback',
      value: '2',
      text: 'Second scene resumes automatically from the holding state.',
      beats: [{ say: 'Second scene resumes automatically after holding.' }],
    };
    const add2 = await runCliWithStdin(['add', '--film', filmId, '-'], tempHome.env, scene2);
    assert.equal(add2.json.ok, true);

    await waitForCondition(async () => {
      const info = await chrome.evaluate('({ state: window.__player?.state, sceneId: window.__player?.sceneId })');
      return info.state === 'playing' && info.sceneId === 's02-callout' ? info : null;
    }, 8000);

    // 5. Finish film -> wait for ended
    const finishRes = await runCli(['finish', '--film', filmId, '--force'], tempHome.env);
    assert.equal(finishRes.json.ok, true);

    await waitForCondition(async () => {
      const st = await chrome.evaluate('window.__player?.state');
      return st === 'ended';
    }, 10000);

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageExceptions, [], `Unexpected page exceptions: ${pageExceptions.join('; ')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed requests: ${failedRequests.join('; ')}`);
    assert.deepEqual(offOriginRequests, [], `Unexpected off-origin requests: ${offOriginRequests.join('; ')}`);

    await chrome.close();
    chrome = null;

    const stopRes = await runCli(['stop', '--film', filmId], tempHome.env);
    assert.equal(stopRes.json.ok, true);
    await waitForCondition(() => !isPidAlive(daemonPid), 5000);
    filmId = null;
  });
});
