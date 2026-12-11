import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function createTempHome(prefix = 'lx-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const prevHome = process.env.LIVE_EXPLAINER_HOME;
  const prevNoOpen = process.env.LIVE_EXPLAINER_NO_OPEN;

  process.env.LIVE_EXPLAINER_HOME = dir;
  process.env.LIVE_EXPLAINER_NO_OPEN = '1';

  return {
    dir,
    env: {
      ...process.env,
      LIVE_EXPLAINER_HOME: dir,
      LIVE_EXPLAINER_NO_OPEN: '1',
    },
    cleanup() {
      if (prevHome === undefined) {
        delete process.env.LIVE_EXPLAINER_HOME;
      } else {
        process.env.LIVE_EXPLAINER_HOME = prevHome;
      }
      if (prevNoOpen === undefined) {
        delete process.env.LIVE_EXPLAINER_NO_OPEN;
      } else {
        process.env.LIVE_EXPLAINER_NO_OPEN = prevNoOpen;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function createTempDir(prefix = 'lx-tmp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
