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
  const opts = { env, timeout: 20000 };
  if (stdinText !== undefined) {
    return new Promise((resolve, reject) => {
      const proc = execFile(process.execPath, [CLI_PATH, ...args], opts, (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ json: JSON.parse(stdout.trim()), stderr });
      });
      proc.stdin.write(typeof stdinText === 'string' ? stdinText : JSON.stringify(stdinText));
      proc.stdin.end();
    });
  }
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], opts);
  return { json: JSON.parse(stdout.trim()), stderr };
}

async function waitFor(fn, timeoutMs = 10000, intervalMs = 80) {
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

describe('player browser UI, controls, shortcuts, and reload restore', () => {
  let tempHome = null;
  let chrome = null;
  let filmId = null;
  let daemonPid = null;

  after(async () => {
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
    let leakedDir = null;
    if (tempHome) {
      leakedDir = tempHome.dir;
      tempHome.cleanup();
      tempHome = null;
    }
    if (leakedDir) {
      assertNoLeakedProcessesAndDirs({
        patterns: [leakedDir],
        tempDirs: [leakedDir],
      });
    }
  });

  it('supports transport controls, chapter drawer, keyboard shortcuts, reload restore, and ended overlay', async () => {
    tempHome = createTempHome('lx-player-ui-');
    const outline = [
      { id: 'ch1', title: 'Opening', summary: 'How it begins' },
      { id: 'ch2', title: 'Mechanics', summary: 'Core flow' },
    ];
    const outlinePath = path.join(tempHome.dir, 'outline.json');
    await fs.writeFile(outlinePath, JSON.stringify(outline), 'utf8');

    const startRes = await runCli(
      [
        'start',
        '--title', 'UI Controls Film',
        '--outline', outlinePath,
        '--voice', 'none',
        '--no-open',
      ],
      { ...tempHome.env, LIVE_EXPLAINER_INTERNAL_TEST_PRESET: 'ultrafast' }
    );
    assert.equal(startRes.json.ok, true);
    filmId = startRes.json.film;
    const baseUrl = startRes.json.url;

    const daemonMeta = JSON.parse(
      await fs.readFile(path.join(tempHome.dir, 'films', filmId, 'daemon.json'), 'utf8')
    );
    daemonPid = daemonMeta.pid;

    // Add 2 scenes across 2 chapters and finish film
    const addRes = await runCli(
      ['add', '--film', filmId, '-'],
      tempHome.env,
      [
        {
          id: 's01-title',
          chapter: 'ch1',
          type: 'title',
          title: 'UI Controls Film',
          subtitle: 'Testing shortcuts and transport',
          beats: [{ say: 'Welcome to the automated player control verification.' }],
        },
        {
          id: 's02-callout',
          chapter: 'ch2',
          type: 'callout',
          label: 'Verified',
          value: '100%',
          text: 'Second scene in the second chapter.',
          beats: [{ say: 'This scene tests chapter navigation and seeking.' }],
        },
      ]
    );
    assert.equal(addRes.json.ok, true);

    chrome = await launchChrome({ width: 1280, height: 720, autoplay: true });
    const consoleErrors = [];
    const pageExceptions = [];
    chrome.page.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push(params.args?.map((a) => a.value ?? a.description).join(' '));
      }
    });
    chrome.page.on('Runtime.exceptionThrown', (params) => {
      pageExceptions.push(params.exceptionDetails?.text || 'exception');
    });

    await chrome.navigate(baseUrl, { waitForLoad: true });

    await waitFor(async () => {
      const st = await chrome.evaluate('window.__player?.state');
      return st === 'playing';
    });

    // Verify stage is scaled inside viewport (16:9 letterbox)
    const scaleTransform = await chrome.evaluate(
      `document.getElementById('stage-frame').style.transform`
    );
    assert.match(scaleTransform, /scale\(/);

    // Pause via Space shortcut
    await chrome.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))`
    );
    assert.equal(await chrome.evaluate('window.__player.state'), 'paused');

    // Toggle captions (C) and verify aria-pressed flips
    assert.equal(
      await chrome.evaluate(`document.getElementById('btn-captions').getAttribute('aria-pressed')`),
      'true'
    );
    await chrome.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', bubbles: true }))`
    );
    assert.equal(
      await chrome.evaluate(`document.getElementById('btn-captions').getAttribute('aria-pressed')`),
      'false'
    );

    // Toggle mute (M)
    await chrome.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true }))`
    );
    assert.equal(
      await chrome.evaluate(`document.getElementById('btn-mute').getAttribute('aria-pressed')`),
      'true'
    );

    // Cycle speed (1x -> 1.25x -> 1.5x)
    await chrome.evaluate(`document.getElementById('btn-speed').click()`);
    assert.equal(await chrome.evaluate(`document.getElementById('btn-speed').textContent`), '1.25×');
    await chrome.evaluate(`document.getElementById('btn-speed').click()`);
    assert.equal(await chrome.evaluate(`document.getElementById('btn-speed').textContent`), '1.5×');

    // Open chapter drawer and inspect statuses
    await chrome.evaluate(`document.getElementById('btn-chapters').click()`);
    assert.equal(
      await chrome.evaluate(`document.getElementById('chapter-drawer').hidden`),
      false
    );
    const chapterStatuses = await chrome.evaluate(
      `Array.from(document.querySelectorAll('.lx-chapter-badge')).map(el => el.textContent)`
    );
    assert.deepEqual(chapterStatuses, ['playing', 'ready']);

    // Escape closes chapters panel
    await chrome.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))`
    );
    assert.equal(
      await chrome.evaluate(`document.getElementById('chapter-drawer').hidden`),
      true
    );

    // Next scene via ArrowDown shortcut
    await chrome.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true }))`
    );
    assert.equal(await chrome.evaluate('window.__player.sceneId'), 's02-callout');

    // Reload page -> verify sessionStorage restores scene s02-callout
    await chrome.navigate(baseUrl, { waitForLoad: true });
    await waitFor(async () => {
      const id = await chrome.evaluate('window.__player?.sceneId');
      return id === 's02-callout';
    });

    // Set a note and let scene 2 finish while film is open -> holding
    await runCli(['note', '--film', filmId, 'Drafting chapter three'], tempHome.env);
    await waitFor(async () => {
      const st = await chrome.evaluate('window.__player?.state');
      return st === 'holding';
    }, 10000);

    const holdCopy = await chrome.evaluate(
      `document.getElementById('overlay-holding').textContent`
    );
    assert.match(holdCopy, /The next scene is still being written\. Playback resumes on its own\./);
    assert.match(holdCopy, /Drafting chapter three/);

    // While holding, play/pause button must NOT look paused
    const holdBtnState = await chrome.evaluate(`(() => {
      const btn = document.getElementById('btn-play-pause');
      const playIcon = btn.querySelector('.lx-icon-play');
      const holdIcon = btn.querySelector('.lx-icon-holding');
      return {
        playDisplay: getComputedStyle(playIcon).display,
        holdDisplay: getComputedStyle(holdIcon).display,
        holdingAttr: btn.dataset.holding,
        disabled: btn.disabled,
      };
    })()`);
    assert.equal(holdBtnState.playDisplay, 'none');
    assert.notEqual(holdBtnState.holdDisplay, 'none');
    assert.equal(holdBtnState.holdingAttr, 'true');
    assert.equal(holdBtnState.disabled, true);

    // Finish film while holding -> transitions immediately to ended
    await runCli(['finish', '--film', filmId], tempHome.env);
    await waitFor(async () => {
      const st = await chrome.evaluate('window.__player?.state');
      return st === 'ended';
    }, 10000);

    const exportCmdText = await chrome.evaluate(
      `document.getElementById('export-command').textContent`
    );
    assert.match(exportCmdText, new RegExp(CLI_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(exportCmdText, new RegExp(`export --film ${filmId}`));
    assert.equal(
      await chrome.evaluate(`document.getElementById('overlay-ended').hidden`),
      false
    );

    // Trigger Export MP4 from the player button (B4)
    assert.equal(await chrome.evaluate(`document.getElementById('btn-export').hidden`), false);
    await chrome.evaluate(`document.getElementById('btn-ended-export').click()`);

    await waitFor(async () => {
      const state = await chrome.evaluate(`(() => {
        const link = document.getElementById('export-download-link');
        const statusEl = document.getElementById('ended-export-status');
        return {
          hidden: link ? link.hidden : true,
          status: statusEl?.dataset?.status || '',
          text: statusEl?.textContent || '',
        };
      })()`);
      if (state.status === 'error') {
        throw new Error(`Player export failed: ${state.text}`);
      }
      return state.hidden === false;
    }, 150000);

    const exportUi = await chrome.evaluate(`({
      downloadHref: document.getElementById('export-download-link').getAttribute('href'),
      transportHidden: document.getElementById('transport-export-link').hidden,
      statusText: document.getElementById('ended-export-status').textContent,
      statusAttr: document.getElementById('ended-export-status').dataset.status,
    })`);
    assert.match(exportUi.downloadHref, /\/export\/.*\.mp4/);
    assert.equal(exportUi.transportHidden, false);
    assert.equal(exportUi.statusAttr, 'done');
    assert.match(exportUi.statusText, /Saved to /);

    // Verify the download URL serves real bytes
    const mp4Status = await chrome.evaluate(
      `fetch(document.getElementById('export-download-link').href).then(r => r.status)`
    );
    assert.equal(mp4Status, 200);

    // Replay button starts scene 1 again
    await chrome.evaluate(`document.getElementById('btn-replay').click()`);
    assert.equal(await chrome.evaluate('window.__player.state'), 'playing');
    assert.equal(await chrome.evaluate('window.__player.sceneId'), 's01-title');

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageExceptions, []);

    await chrome.close();
    chrome = null;

    await runCli(['stop', '--film', filmId], tempHome.env);
    await waitFor(() => !isPidAlive(daemonPid), 5000);
    const homeDir = tempHome.dir;
    tempHome.cleanup();
    tempHome = null;
    filmId = null;

    assertNoLeakedProcessesAndDirs({
      patterns: [homeDir],
      tempDirs: [homeDir],
    });
  });
});
