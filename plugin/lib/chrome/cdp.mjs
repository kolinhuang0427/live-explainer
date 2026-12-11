/**
 * Zero-dependency Chrome DevTools Protocol client built on Node's global WebSocket.
 */
export async function connectCdp(wsUrl, { timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) {
    const err = new Error('CDP connection aborted');
    err.code = 'CDP_ABORTED';
    throw err;
  }

  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  let closed = false;
  let closePromise = null;

  const pending = new Map();
  const listeners = new Map();
  const activeWaiters = new Set();

  await new Promise((resolve, reject) => {
    let settled = false;

    function finish(fn, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    }

    function onOpen() {
      finish(resolve);
    }

    function onError(event) {
      const err = new Error(`CDP WebSocket error: ${event?.message || 'connection failed'}`);
      err.code = 'CDP_ERROR';
      finish(reject, err);
    }

    function onClose() {
      const err = new Error('CDP WebSocket closed before opening');
      err.code = 'CDP_CLOSED';
      finish(reject, err);
    }

    function onAbort() {
      try {
        ws.close();
      } catch {
        // ignore
      }
      const err = new Error('CDP WebSocket connection aborted');
      err.code = 'CDP_ABORTED';
      finish(reject, err);
    }

    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      const err = new Error(`CDP WebSocket connection timed out after ${timeoutMs}ms`);
      err.code = 'CDP_TIMEOUT';
      finish(reject, err);
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  function rejectAllPending(reason) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      const err = new Error(reason);
      err.code = 'CDP_CLOSED';
      entry.reject(err);
    }
    pending.clear();

    for (const waiter of [...activeWaiters]) {
      waiter.abort(reason);
    }
    activeWaiters.clear();
  }

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      const text = typeof event.data === 'string'
        ? event.data
        : Buffer.from(event.data).toString('utf8');
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(`CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`);
        err.code = 'CDP_ERROR';
        err.cdpCode = msg.error.code;
        err.cdpMessage = msg.error.message;
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method) {
      const eventHandlers = listeners.get(msg.method);
      if (eventHandlers) {
        for (const fn of [...eventHandlers]) {
          try {
            fn(msg.params ?? {}, msg.sessionId ?? null);
          } catch {
            // isolate listener errors
          }
        }
      }
      const wildcardHandlers = listeners.get('*');
      if (wildcardHandlers) {
        for (const fn of [...wildcardHandlers]) {
          try {
            fn(msg.method, msg.params ?? {}, msg.sessionId ?? null);
          } catch {
            // isolate listener errors
          }
        }
      }
    }
  });

  ws.addEventListener('close', () => {
    closed = true;
    rejectAllPending('CDP WebSocket closed');
  });

  ws.addEventListener('error', () => {
    if (!closed) {
      closed = true;
      rejectAllPending('CDP WebSocket errored');
    }
  });

  function send(method, params = {}, { sessionId, timeoutMs: reqTimeout = timeoutMs } = {}) {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      const err = new Error(`Cannot send ${method}: CDP WebSocket is not open`);
      err.code = 'CDP_CLOSED';
      return Promise.reject(err);
    }

    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const err = new Error(`CDP ${method} timed out after ${reqTimeout}ms`);
        err.code = 'CDP_TIMEOUT';
        reject(err);
      }, reqTimeout);
      timer.unref?.();

      pending.set(id, { method, resolve, reject, timer });

      try {
        ws.send(JSON.stringify(payload));
      } catch (sendErr) {
        clearTimeout(timer);
        pending.delete(id);
        reject(sendErr);
      }
    });
  }

  function on(event, handler) {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(handler);
    return () => off(event, handler);
  }

  function off(event, handler) {
    const set = listeners.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) listeners.delete(event);
  }

  function once(event, { predicate, timeoutMs: waitTimeout = timeoutMs, sessionId } = {}) {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      const err = new Error(`Cannot wait for ${event}: CDP WebSocket is not open`);
      err.code = 'CDP_CLOSED';
      const rejected = Promise.reject(err);
      rejected.cancel = () => {};
      return rejected;
    }

    let cancelFn = () => {};
    const promise = new Promise((resolve, reject) => {
      let timer;
      let done = false;

      const waiter = {
        abort(reason) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          off(event, handler);
          activeWaiters.delete(waiter);
          const err = new Error(reason);
          err.code = 'CDP_CLOSED';
          reject(err);
        },
      };

      const handler = (params, msgSessionId) => {
        if (sessionId !== undefined && msgSessionId !== sessionId) return;
        if (predicate && !predicate(params, msgSessionId)) return;
        if (done) return;
        done = true;
        clearTimeout(timer);
        off(event, handler);
        activeWaiters.delete(waiter);
        resolve(params);
      };

      cancelFn = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off(event, handler);
        activeWaiters.delete(waiter);
      };

      timer = setTimeout(() => {
        if (done) return;
        done = true;
        off(event, handler);
        activeWaiters.delete(waiter);
        const err = new Error(`Timed out waiting for CDP event ${event} after ${waitTimeout}ms`);
        err.code = 'CDP_TIMEOUT';
        reject(err);
      }, waitTimeout);
      timer.unref?.();

      activeWaiters.add(waiter);
      on(event, handler);
    });
    promise.cancel = cancelFn;
    return promise;
  }

  function createSession(sessionId) {
    return {
      sessionId,
      send(method, params = {}, opts = {}) {
        return send(method, params, { ...opts, sessionId });
      },
      on(event, handler) {
        const wrapped = (params, msgSessionId) => {
          if (msgSessionId === sessionId) handler(params);
        };
        const unsub = on(event, wrapped);
        return unsub;
      },
      once(event, opts = {}) {
        return once(event, { ...opts, sessionId });
      },
    };
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    rejectAllPending('CDP client closed');
    listeners.clear();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.CLOSING) {
      closePromise = new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          ws.removeEventListener('close', finish);
          resolve();
        };
        const timer = setTimeout(finish, 1000);
        timer.unref?.();
        ws.addEventListener('close', finish);
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          finish();
        }
      });
    } else {
      closePromise = Promise.resolve();
    }
    return closePromise;
  }

  return {
    send,
    on,
    off,
    once,
    createSession,
    close,
    isOpen: () => !closed && ws.readyState === WebSocket.OPEN,
  };
}
