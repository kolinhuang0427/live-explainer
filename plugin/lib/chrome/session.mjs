import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findChrome } from './find.mjs';
import { connectCdp } from './cdp.mjs';

const SIGNAL_EXIT_CODES = process.platform === 'win32'
  ? { SIGINT: 130, SIGTERM: 143 }
  : { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

const activeSessions = new Set();
const installedSignalHandlers = new Map();

function uninstallSignalHandlers() {
  for (const [sig, handler] of installedSignalHandlers) {
    process.off(sig, handler);
  }
  installedSignalHandlers.clear();
}

function installSignalHandlers() {
  if (installedSignalHandlers.size > 0) return;
  for (const [sig, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
    const handler = () => {
      // Never interfere when the host application (e.g. daemon.mjs / cli.mjs) owns this signal.
      const otherListeners = process.listeners(sig).filter((fn) => fn !== handler);
      if (otherListeners.length > 0) {
        return;
      }
      for (const entry of [...activeSessions]) {
        entry.forceCleanupSync();
      }
      activeSessions.clear();
      uninstallSignalHandlers();
      process.exit(exitCode);
    };
    installedSignalHandlers.set(sig, handler);
    // Prepend so our check sees any process.once() listener before it self-removes.
    process.prependListener(sig, handler);
  }
}

function registerActiveSession(entry) {
  activeSessions.add(entry);
  if (activeSessions.size === 1) {
    installSignalHandlers();
  }
}

function unregisterActiveSession(entry) {
  activeSessions.delete(entry);
  if (activeSessions.size === 0) {
    uninstallSignalHandlers();
  }
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      proc.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    proc.once('exit', onExit);
  });
}

async function discoverWsUrl(proc, userDataDir, timeoutMs, signal) {
  let stderrBuffer = '';
  let settled = false;

  if (signal?.aborted) {
    const err = new Error('Chrome launch aborted');
    err.code = 'CHROME_ABORTED';
    throw err;
  }

  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      cleanup();
      const err = new Error(
        `Timed out waiting for Chrome DevTools WebSocket URL after ${timeoutMs}ms` +
        (stderrBuffer ? `\nstderr:\n${stderrBuffer.slice(-800)}` : '')
      );
      err.code = 'CHROME_LAUNCH_TIMEOUT';
      reject(err);
    }, timeoutMs);
    deadline.unref?.();

    const pollInterval = setInterval(async () => {
      if (settled) return;
      try {
        const portFile = path.join(userDataDir, 'DevToolsActivePort');
        const content = await fs.readFile(portFile, 'utf8');
        const lines = content.trim().split(/\r?\n/);
        if (lines.length >= 2) {
          const port = lines[0].trim();
          const wsPath = lines[1].trim();
          if (port && wsPath) {
            finish(`ws://127.0.0.1:${port}${wsPath}`);
          }
        }
      } catch {
        // file not written yet
      }
    }, 80);
    pollInterval.unref?.();

    function cleanup() {
      settled = true;
      clearTimeout(deadline);
      clearInterval(pollInterval);
      proc.stderr?.off('data', onStderr);
      proc.off('exit', onExit);
      proc.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    }

    function finish(wsUrl) {
      if (settled) return;
      cleanup();
      resolve(wsUrl);
    }

    function onStderr(chunk) {
      const text = chunk.toString('utf8');
      stderrBuffer += text;
      const match = stderrBuffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        finish(match[1]);
      }
    }

    function onExit(code, signalName) {
      if (settled) return;
      cleanup();
      const err = new Error(
        `Chrome exited prematurely (code=${code}, signal=${signalName})` +
        (stderrBuffer ? `\nstderr:\n${stderrBuffer.slice(-800)}` : '')
      );
      err.code = 'CHROME_EXITED';
      reject(err);
    }

    function onError(err) {
      if (settled) return;
      cleanup();
      reject(err);
    }

    function onAbort() {
      if (settled) return;
      cleanup();
      const err = new Error('Chrome launch aborted');
      err.code = 'CHROME_ABORTED';
      reject(err);
    }

    proc.stderr?.on('data', onStderr);
    proc.once('exit', onExit);
    proc.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function spawnAndAttach({
  executable,
  width,
  height,
  autoplay,
  noSandbox,
  launchTimeoutMs,
  commandTimeoutMs,
  signal,
  onSpawn,
  onClose,
}) {
  if (signal?.aborted) {
    const err = new Error('Chrome launch aborted');
    err.code = 'CHROME_ABORTED';
    throw err;
  }

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-chrome-'));

  if (signal?.aborted) {
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    const err = new Error('Chrome launch aborted');
    err.code = 'CHROME_ABORTED';
    throw err;
  }

  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--no-crash-upload',
    `--crash-dumps-dir=${path.join(userDataDir, 'crashpad')}`,
    '--use-mock-keychain',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
  ];

  if (noSandbox) {
    args.push('--no-sandbox');
  }

  if (autoplay) {
    args.push('--autoplay-policy=no-user-gesture-required');
  } else {
    args.push('--mute-audio');
  }

  args.push('about:blank');

  const useProcessGroup = process.platform !== 'win32';
  const proc = spawn(executable, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: useProcessGroup,
  });

  if (typeof onSpawn === 'function') {
    try {
      onSpawn({ pid: proc.pid, userDataDir, kind: 'chrome' });
    } catch {
      // ignore observer errors
    }
  }

  function signalTree(sig) {
    if (useProcessGroup && proc.pid) {
      try {
        process.kill(-proc.pid, sig);
        return;
      } catch {
        // fallback to direct pid
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // ignore
    }
  }

  const forceCleanupSync = () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      signalTree('SIGKILL');
    }
    try {
      fsSync.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  const activeEntry = { forceCleanupSync };
  registerActiveSession(activeEntry);

  const onProcessExit = () => {
    forceCleanupSync();
  };
  process.once('exit', onProcessExit);
  proc.once('exit', () => {
    // Release signal watchers if Chrome exits on its own so they cannot keep the event loop alive.
    unregisterActiveSession(activeEntry);
  });

  let cdp = null;
  let closed = false;
  let closePromise = null;

  async function doClose() {
    if (cdp) {
      const activeCdp = cdp;
      cdp = null;
      let closeTimer = null;
      try {
        await Promise.race([
          activeCdp.send('Browser.close', {}, { timeoutMs: 2000 }).catch(() => {}),
          new Promise((r) => {
            closeTimer = setTimeout(r, 1500);
            closeTimer.unref?.();
          }),
        ]);
      } catch {
        // ignore
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
      await activeCdp.close().catch(() => {});
    }

    if (proc.stderr && !proc.stderr.destroyed) {
      try {
        proc.stderr.destroy();
      } catch {
        // ignore
      }
    }

    if (proc.exitCode === null && proc.signalCode === null) {
      signalTree('SIGTERM');
      const exited = await waitForExit(proc, 3000);
      if (!exited && proc.exitCode === null && proc.signalCode === null) {
        signalTree('SIGKILL');
        await waitForExit(proc, 2000);
      }
    } else {
      // Clean up any helper/crashpad children still in the Chrome process group
      signalTree('SIGTERM');
    }

    try {
      proc.unref();
    } catch {
      // ignore
    }
    unregisterActiveSession(activeEntry);
    process.off('exit', onProcessExit);
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    if (typeof onClose === 'function') {
      try {
        onClose({ pid: proc.pid, userDataDir, kind: 'chrome' });
      } catch {
        // ignore observer errors
      }
    }
  }

  function close() {
    if (!closePromise) {
      closed = true;
      closePromise = doClose();
    }
    return closePromise;
  }

  function checkAborted() {
    if (signal?.aborted) {
      const err = new Error('Chrome launch aborted');
      err.code = 'CHROME_ABORTED';
      throw err;
    }
  }

  const onStartupAbort = () => {
    close().catch(() => {});
  };
  signal?.addEventListener('abort', onStartupAbort, { once: true });

  try {
    const wsUrl = await discoverWsUrl(proc, userDataDir, launchTimeoutMs, signal);
    if (proc.stderr && !proc.stderr.destroyed) {
      proc.stderr.destroy();
    }
    checkAborted();

    cdp = await connectCdp(wsUrl, { timeoutMs: commandTimeoutMs, signal });
    checkAborted();

    const { targetInfos } = await cdp.send('Target.getTargets');
    checkAborted();

    let pageTarget = (targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      pageTarget = { targetId };
    }
    checkAborted();

    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    const page = cdp.createSession(sessionId);

    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    checkAborted();

    signal?.removeEventListener('abort', onStartupAbort);
    if (closed) {
      const err = new Error('Chrome session closed during startup');
      err.code = 'CHROME_ABORTED';
      throw err;
    }

    async function navigate(url, { waitForLoad = true, timeoutMs = commandTimeoutMs } = {}) {
      const loadPromise = waitForLoad
        ? page.once('Page.loadEventFired', { timeoutMs })
        : null;
      if (loadPromise) {
        loadPromise.catch(() => {});
      }
      let res;
      try {
        res = await page.send('Page.navigate', { url }, { timeoutMs });
      } catch (err) {
        loadPromise?.cancel?.();
        throw err;
      }
      if (res.errorText) {
        loadPromise?.cancel?.();
        const err = new Error(`Navigation to ${url} failed: ${res.errorText}`);
        err.code = 'NAV_FAILED';
        throw err;
      }
      if (loadPromise) {
        await loadPromise;
      }
      return res;
    }

    async function evaluate(expression, { awaitPromise = true, timeoutMs = commandTimeoutMs } = {}) {
      const res = await page.send('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true,
      }, { timeoutMs });
      if (res.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Evaluation failed';
        const err = new Error(desc);
        err.code = 'EVAL_EXCEPTION';
        err.exceptionDetails = res.exceptionDetails;
        throw err;
      }
      return res.result?.value;
    }

    async function screenshot({ format = 'png', optimizeForSpeed = false, timeoutMs = commandTimeoutMs } = {}) {
      const params = {
        format,
        fromSurface: true,
      };
      if (format === 'png' && optimizeForSpeed) {
        params.optimizeForSpeed = true;
      }
      const { data } = await page.send('Page.captureScreenshot', params, { timeoutMs });
      return Buffer.from(data, 'base64');
    }

    function isAlive() {
      return !closed && proc.exitCode === null && proc.signalCode === null && cdp !== null && cdp.isOpen();
    }

    return {
      cdp,
      page,
      pid: proc.pid,
      userDataDir,
      navigate,
      evaluate,
      screenshot,
      isAlive,
      close,
    };
  } catch (err) {
    signal?.removeEventListener('abort', onStartupAbort);
    await close();
    throw err;
  }
}

/**
 * Launch a headless Chrome instance with an isolated temporary user-data-dir
 * and attach a CDP session to a 1920x1080 page target.
 */
export async function launchChrome({
  chromePath,
  width = 1920,
  height = 1080,
  autoplay = false,
  launchTimeoutMs = 15000,
  commandTimeoutMs = 15000,
  signal,
  onSpawn,
  onClose,
} = {}) {
  if (signal?.aborted) {
    const err = new Error('Chrome launch aborted');
    err.code = 'CHROME_ABORTED';
    throw err;
  }

  let executable = chromePath;
  if (!executable) {
    const info = await findChrome();
    if (!info.found || !info.path) {
      const err = new Error('Chrome/Chromium executable not found');
      err.code = 'CHROME_NOT_FOUND';
      throw err;
    }
    executable = info.path;
  }

  try {
    return await spawnAndAttach({
      executable,
      width,
      height,
      autoplay,
      noSandbox: false,
      launchTimeoutMs,
      commandTimeoutMs,
      signal,
      onSpawn,
      onClose,
    });
  } catch (err) {
    // Nested sandboxes / containers can cause Chromium's internal sandbox to SIGTRAP on launch.
    if (err?.code === 'CHROME_EXITED' && !signal?.aborted) {
      return await spawnAndAttach({
        executable,
        width,
        height,
        autoplay,
        noSandbox: true,
        launchTimeoutMs,
        commandTimeoutMs,
        signal,
        onSpawn,
        onClose,
      });
    }
    throw err;
  }
}
