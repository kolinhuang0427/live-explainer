import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

/**
 * List running processes using ps without any shell interpolation.
 * @returns {Array<{ pid: number, command: string }>}
 */
export function listRunningProcesses() {
  if (process.platform === 'win32') return [];
  const stdout = execFileSync('ps', ['-ax', '-o', 'pid=,command='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const results = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    if (Number.isInteger(pid) && pid > 0) {
      results.push({ pid, command: match[2] });
    }
  }
  return results;
}

/**
 * Assert that no live process matches any pattern in `patterns` and none of `tempDirs`
 * (or tmpdir entries matching `tmpPrefixes`) remain on disk.
 */
export function assertNoLeakedProcessesAndDirs({
  patterns = [],
  tempDirs = [],
  tmpPrefixes = [],
  waitMs = 1500,
} = {}) {
  const deadline = Date.now() + waitMs;
  const matcherList = patterns.filter(Boolean).map((p) =>
    p instanceof RegExp ? p : String(p)
  );

  let leakedProcs = [];
  while (true) {
    leakedProcs = [];
    if (matcherList.length > 0) {
      const procs = listRunningProcesses();
      for (const proc of procs) {
        if (proc.pid === process.pid) continue;
        for (const m of matcherList) {
          const hit =
            m instanceof RegExp ? m.test(proc.command) : proc.command.includes(m);
          if (hit) {
            leakedProcs.push(proc);
            break;
          }
        }
      }
    }
    if (leakedProcs.length === 0 || Date.now() >= deadline) break;
    // Brief synchronous spin-free backoff? Wait: keep helper synchronous-friendly or sleep via Atomics.wait
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
  }

  assert.equal(
    leakedProcs.length,
    0,
    `Leaked processes still running: ${JSON.stringify(leakedProcs)}`
  );

  const leakedDirs = [];
  for (const dir of tempDirs) {
    if (dir && fs.existsSync(dir)) {
      leakedDirs.push(dir);
    }
  }
  if (tmpPrefixes.length > 0) {
    const tmpRoot = os.tmpdir();
    for (const entry of fs.readdirSync(tmpRoot)) {
      if (tmpPrefixes.some((pfx) => entry.startsWith(pfx))) {
        leakedDirs.push(path.join(tmpRoot, entry));
      }
    }
  }

  assert.equal(
    leakedDirs.length,
    0,
    `Leaked temp directories still exist: ${JSON.stringify(leakedDirs)}`
  );
}
