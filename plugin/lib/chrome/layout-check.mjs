import { findChromeSync } from './find.mjs';
import { launchChrome } from './session.mjs';

function withTimeout(promise, ms, label, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (typeof onTimeout === 'function') {
        try {
          onTimeout();
        } catch {
          // ignore
        }
      }
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'LAYOUT_TIMEOUT';
      reject(err);
    }, ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function raceWithAbort(promise, signal, message = 'Chrome layout operation cancelled') {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    const err = new Error(message);
    err.code = 'LAYOUT_CANCELLED';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error(message);
      err.code = 'LAYOUT_CANCELLED';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function buildSampleTimes(record) {
  const durationMs = Math.max(0, Number(record?.timing?.durationMs || 0));
  const beats = Array.isArray(record?.timing?.beats) ? record.timing.beats : [];
  const times = new Set();

  for (const beat of beats) {
    if (typeof beat?.endMs === 'number' && Number.isFinite(beat.endMs)) {
      times.add(Math.max(0, Math.min(durationMs, Math.round(beat.endMs))));
    }
  }

  if (durationMs > 260) {
    // Sample right before the 250ms fade-out so final elements are fully visible.
    times.add(durationMs - 260);
  }
  times.add(durationMs);

  return [...times].sort((a, b) => a - b);
}

/**
 * Create a headless-Chrome layout checker (falls back to static mode when Chrome is absent).
 * Separates Chrome cold-start (`startupTimeoutMs`, default 30s) from per-scene measurement
 * (`timeoutMs`, default 8s), supports eager `warmUp()`, and reports active child PIDs/tempDirs.
 */
export function createLayoutChecker({
  stageUrl,
  startupTimeoutMs = 30000,
  timeoutMs = 8000,
  onResourcesChange,
  findChromeSyncImpl = findChromeSync,
  launchChromeImpl = launchChrome,
} = {}) {
  const chromeInfo = findChromeSyncImpl();
  const mode = chromeInfo.found ? 'chrome' : 'static';

  if (mode === 'static') {
    return {
      mode: 'static',
      async warmUp() {
        return false;
      },
      async check() {
        return { issues: [] };
      },
      getResources() {
        return { pids: [], tempDirs: [], children: [] };
      },
      async close() {},
    };
  }

  let session = null;
  let loadedUrl = null;
  let closed = false;
  let queue = Promise.resolve();
  let warmUpPromise = null;
  let warmUpController = null;
  const activeTokens = new Set();
  const pendingLaunches = new Set();
  const trackedResources = new Map();
  const closePromises = new WeakMap();

  function closeSessionOnce(sess) {
    if (!sess) return Promise.resolve();
    if (!closePromises.has(sess)) {
      closePromises.set(
        sess,
        Promise.resolve().then(() => sess.close()).catch(() => {})
      );
    }
    return closePromises.get(sess);
  }

  function resourceKey(info) {
    return `${info?.pid ?? 'none'}:${info?.userDataDir ?? ''}`;
  }

  function getResources() {
    const children = [...trackedResources.values()];
    const pids = [...new Set(children.map((c) => c.pid).filter((p) => Number.isInteger(p) && p > 0))];
    const tempDirs = [...new Set(children.map((c) => c.userDataDir).filter(Boolean))];
    return { pids, tempDirs, children };
  }

  function notifyResources() {
    if (typeof onResourcesChange === 'function') {
      try {
        onResourcesChange(getResources());
      } catch {
        // ignore observer errors
      }
    }
  }

  function trackResource(info) {
    if (!info || (!info.pid && !info.userDataDir)) return;
    const key = resourceKey(info);
    trackedResources.set(key, {
      pid: info.pid ?? null,
      kind: info.kind || 'chrome',
      userDataDir: info.userDataDir ?? null,
    });
    notifyResources();
  }

  function untrackResource(info) {
    if (!info) return;
    const key = resourceKey(info);
    if (trackedResources.delete(key)) {
      notifyResources();
    }
  }

  function resolveStageUrl() {
    const raw = typeof stageUrl === 'function' ? stageUrl() : stageUrl;
    if (!raw) {
      throw new Error('stageUrl is required for Chrome layout checker');
    }
    const url = new URL(raw);
    if (!url.searchParams.has('captions')) {
      url.searchParams.set('captions', '1');
    }
    return url.toString();
  }

  function cancelAllActive() {
    for (const tok of activeTokens) {
      tok.cancelled = true;
      try {
        tok.controller.abort();
      } catch {
        // ignore
      }
    }
  }

  async function waitForPendingLaunches() {
    while (pendingLaunches.size > 0) {
      await Promise.allSettled([...pendingLaunches]);
    }
  }

  async function resetSession() {
    const old = session;
    session = null;
    loadedUrl = null;
    if (old) {
      await closeSessionOnce(old);
      untrackResource({ pid: old.pid, userDataDir: old.userDataDir });
    }
    await waitForPendingLaunches();
    if (session) {
      const stray = session;
      session = null;
      loadedUrl = null;
      await closeSessionOnce(stray);
      untrackResource({ pid: stray.pid, userDataDir: stray.userDataDir });
    }
  }

  async function launchManagedSession(budgetMs, token) {
    const rawLaunch = Promise.resolve().then(() =>
      launchChromeImpl({
        chromePath: chromeInfo.path,
        width: 1920,
        height: 1080,
        autoplay: false,
        launchTimeoutMs: budgetMs,
        commandTimeoutMs: budgetMs,
        signal: token.controller.signal,
        onSpawn: (info) => trackResource(info),
        onClose: (info) => untrackResource(info),
      })
    );

    const managed = rawLaunch.then(async (launched) => {
      if (launched && (launched.pid || launched.userDataDir)) {
        trackResource({ pid: launched.pid, userDataDir: launched.userDataDir, kind: 'chrome' });
      }
      if (token.cancelled || closed) {
        await closeSessionOnce(launched);
        if (launched) untrackResource({ pid: launched.pid, userDataDir: launched.userDataDir });
        const err = new Error('Chrome layout launch cancelled');
        err.code = 'LAYOUT_CANCELLED';
        throw err;
      }
      session = launched;
      loadedUrl = null;
      return launched;
    });

    const tracker = managed.then(() => {}, () => {});
    pendingLaunches.add(tracker);
    tracker.finally(() => {
      pendingLaunches.delete(tracker);
    });

    return managed;
  }

  async function ensureReady(budgetMs, token) {
    const targetUrl = resolveStageUrl();
    if (!session || !session.isAlive()) {
      await resetSession();
      if (token.cancelled || closed) {
        const err = new Error('Chrome layout setup cancelled');
        err.code = 'LAYOUT_CANCELLED';
        throw err;
      }
      await launchManagedSession(budgetMs, token);
    }

    if (loadedUrl !== targetUrl) {
      const activeSession = session;
      const onAbortSession = () => {
        closeSessionOnce(activeSession);
      };
      token.controller.signal.addEventListener('abort', onAbortSession, { once: true });
      try {
        const navPromise = Promise.resolve().then(() =>
          activeSession.navigate(targetUrl, { waitForLoad: true, timeoutMs: budgetMs })
        );
        navPromise.catch(() => {});
        await raceWithAbort(navPromise, token.controller.signal, 'Chrome layout setup cancelled');
        if (token.cancelled || closed || session !== activeSession) {
          const err = new Error('Chrome layout setup cancelled');
          err.code = 'LAYOUT_CANCELLED';
          throw err;
        }
        const evalReadyPromise = Promise.resolve().then(() =>
          activeSession.evaluate(
            `(async () => {
              const deadline = performance.now() + ${Math.max(1000, budgetMs - 500)};
              while (!window.__lx) {
                if (performance.now() > deadline) return false;
                await new Promise((r) => setTimeout(r, 20));
              }
              if (window.__lx.readyPromise && typeof window.__lx.readyPromise.then === 'function') {
                await window.__lx.readyPromise;
              } else if (window.__lx.ready && typeof window.__lx.ready.then === 'function') {
                await window.__lx.ready;
              } else {
                while (!window.__lx.ready) {
                  if (performance.now() > deadline) return false;
                  await new Promise((r) => setTimeout(r, 20));
                }
              }
              return Boolean(window.__lx.ready);
            })()`,
            { awaitPromise: true, timeoutMs: budgetMs }
          )
        );
        evalReadyPromise.catch(() => {});
        const ready = await raceWithAbort(
          evalReadyPromise,
          token.controller.signal,
          'Chrome layout setup cancelled'
        );
        if (token.cancelled || closed || session !== activeSession) {
          const err = new Error('Chrome layout setup cancelled');
          err.code = 'LAYOUT_CANCELLED';
          throw err;
        }
        if (!ready) {
          throw new Error('Stage page did not expose ready window.__lx');
        }
        loadedUrl = targetUrl;
      } finally {
        token.controller.signal.removeEventListener('abort', onAbortSession);
      }
    }
  }

  async function runWarmUp() {
    if (closed) {
      const err = new Error('Layout checker has been closed');
      err.code = 'layout.unavailable';
      throw err;
    }

    const targetUrl = resolveStageUrl();
    if (session && session.isAlive() && loadedUrl === targetUrl) {
      return true;
    }

    const startedAt = Date.now();
    const minStartupBudget = Math.min(500, Math.max(10, startupTimeoutMs));
    const remainingStartup = () => Math.max(minStartupBudget, startupTimeoutMs - (Date.now() - startedAt));
    const controller = new AbortController();
    const token = { cancelled: false, controller };
    warmUpController = controller;
    activeTokens.add(token);

    const cancelToken = () => {
      token.cancelled = true;
      try {
        controller.abort();
      } catch {
        // ignore
      }
    };

    try {
      const setupPromise = ensureReady(remainingStartup(), token);
      setupPromise.catch(() => {});
      const abortableSetup = raceWithAbort(setupPromise, controller.signal, 'Chrome layout setup cancelled');
      abortableSetup.catch(() => {});
      await withTimeout(abortableSetup, remainingStartup(), 'Chrome layout setup', cancelToken);
      if (token.cancelled || closed || !session || !session.isAlive()) {
        const err = new Error('Chrome layout setup cancelled');
        err.code = 'LAYOUT_CANCELLED';
        throw err;
      }
      return true;
    } catch (err) {
      cancelToken();
      await resetSession();
      throw err;
    } finally {
      cancelToken();
      if (warmUpController === controller) {
        warmUpController = null;
      }
      activeTokens.delete(token);
    }
  }

  function warmUp() {
    if (closed) {
      const err = new Error('Layout checker has been closed');
      err.code = 'layout.unavailable';
      return Promise.reject(err);
    }
    const targetUrl = resolveStageUrl();
    if (session && session.isAlive() && loadedUrl === targetUrl) {
      return Promise.resolve(true);
    }
    if (!warmUpPromise) {
      warmUpPromise = runWarmUp().finally(() => {
        warmUpPromise = null;
      });
    }
    return warmUpPromise;
  }

  async function checkOnce(record) {
    // 1. Warm up Chrome + stage.html using its own startupTimeoutMs (not charged to the scene budget).
    await warmUp();

    if (closed || !session || !session.isAlive()) {
      const err = new Error('Chrome layout session unavailable after warm-up');
      err.code = 'LAYOUT_CANCELLED';
      throw err;
    }

    // 2. Measure the scene within the dedicated per-scene timeoutMs budget (default 8s).
    const startedAt = Date.now();
    const minBudget = Math.min(500, Math.max(10, timeoutMs));
    const remaining = () => Math.max(minBudget, timeoutMs - (Date.now() - startedAt));
    const token = { cancelled: false, controller: new AbortController() };
    activeTokens.add(token);

    const cancelToken = () => {
      token.cancelled = true;
      try {
        token.controller.abort();
      } catch {
        // ignore
      }
    };

    const activeSession = session;
    const onAbortCheck = () => {
      closeSessionOnce(activeSession);
    };
    token.controller.signal.addEventListener('abort', onAbortCheck, { once: true });

    try {
      const fallbackTimes = buildSampleTimes(record);
      const recordJson = JSON.stringify(record);
      const timesJson = JSON.stringify(fallbackTimes);

      const evalPromise = activeSession.evaluate(
        `(async () => {
          const rec = ${recordJson};
          const fallbackTimes = ${timesJson};
          await window.__lx.load(rec);
          const merged = new Set(fallbackTimes);
          if (typeof window.__lx.getSampleTimes === 'function') {
            const stageTimes = window.__lx.getSampleTimes();
            if (Array.isArray(stageTimes)) {
              for (const t of stageTimes) {
                if (typeof t === 'number' && Number.isFinite(t)) {
                  merged.add(Math.max(0, Math.round(t)));
                }
              }
            }
          }
          const sampleTimes = [...merged].sort((a, b) => a - b);
          const seen = new Set();
          const collected = [];
          for (const t of sampleTimes) {
            window.__lx.seek(t);
            const res = await window.__lx.measure();
            const list = Array.isArray(res?.issues) ? res.issues : [];
            for (const issue of list) {
              const key = [issue.code || '', issue.path || '', issue.selector || ''].join('|');
              if (seen.has(key)) continue;
              seen.add(key);
              collected.push({
                code: issue.code,
                path: issue.path || '',
                selector: issue.selector || '',
                detail: issue.detail ?? {},
                atMs: t,
              });
            }
          }
          return collected;
        })()`,
        { awaitPromise: true, timeoutMs: remaining() }
      );
      evalPromise.catch(() => {});

      const abortableEval = raceWithAbort(evalPromise, token.controller.signal, 'Chrome layout check cancelled');
      abortableEval.catch(() => {});
      const issues = await withTimeout(abortableEval, remaining(), 'Chrome layout check', cancelToken);
      return { issues: Array.isArray(issues) ? issues : [] };
    } finally {
      token.controller.signal.removeEventListener('abort', onAbortCheck);
      cancelToken();
      activeTokens.delete(token);
    }
  }

  async function runSerialized(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  return {
    mode: 'chrome',
    warmUp,
    getResources,
    async check(record) {
      if (closed) {
        const err = new Error('Layout checker has been closed');
        err.code = 'layout.unavailable';
        throw err;
      }
      return runSerialized(async () => {
        if (closed) {
          const err = new Error('Layout checker has been closed');
          err.code = 'layout.unavailable';
          throw err;
        }
        try {
          return await checkOnce(record);
        } catch (firstErr) {
          await resetSession();
          if (closed) {
            const err = new Error(`Layout checker closed: ${firstErr.message}`);
            err.code = 'layout.unavailable';
            throw err;
          }
          try {
            return await checkOnce(record);
          } catch (retryErr) {
            await resetSession();
            const err = new Error(`Layout check unavailable: ${retryErr.message}`);
            err.code = 'layout.unavailable';
            err.cause = retryErr;
            throw err;
          }
        }
      });
    },
    async close() {
      closed = true;
      if (warmUpController) {
        try {
          warmUpController.abort();
        } catch {
          // ignore
        }
      }
      cancelAllActive();
      const closingSession = session ? closeSessionOnce(session) : null;
      const inFlightWarmUp = warmUpPromise;
      if (inFlightWarmUp) {
        await inFlightWarmUp.catch(() => {});
      }
      if (closingSession) {
        await closingSession;
      }
      await runSerialized(async () => {
        await resetSession();
      });
      await waitForPendingLaunches();
      if (trackedResources.size > 0) {
        trackedResources.clear();
        notifyResources();
      }
    },
  };
}
