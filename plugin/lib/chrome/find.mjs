import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CHROME_MAC_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const CHROME_LINUX_BINS = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'chrome',
];

const CHROME_WIN_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Chromium\\Application\\chrome.exe',
];

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(binNames, extraDirs = []) {
  const envPath = process.env.PATH || '';
  const dirs = [...envPath.split(path.delimiter).filter(Boolean), ...extraDirs];
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of dirs) {
    for (const bin of binNames) {
      for (const ext of exts) {
        const candidate = path.join(dir, bin.endsWith(ext) ? bin : `${bin}${ext}`);
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

/**
 * Synchronously locate a Chrome/Chromium executable without spawning a process.
 * Respects LIVE_EXPLAINER_CHROME override.
 */
export function findChromeSync() {
  const override = process.env.LIVE_EXPLAINER_CHROME;
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed) {
      return { found: false, path: null };
    }
    if (isExecutableFile(trimmed)) {
      return { found: true, path: trimmed };
    }
    const inPath = findInPath([trimmed]);
    if (inPath) {
      return { found: true, path: inPath };
    }
    return { found: false, path: null };
  }

  if (process.platform === 'darwin') {
    for (const candidate of CHROME_MAC_CANDIDATES) {
      if (isExecutableFile(candidate)) {
        return { found: true, path: candidate };
      }
    }
    const home = process.env.HOME;
    if (home) {
      for (const candidate of CHROME_MAC_CANDIDATES) {
        const userApp = path.join(home, candidate.slice(1));
        if (isExecutableFile(userApp)) {
          return { found: true, path: userApp };
        }
      }
    }
    const inPath = findInPath(['google-chrome', 'chromium', 'chrome']);
    return inPath ? { found: true, path: inPath } : { found: false, path: null };
  }

  if (process.platform === 'win32') {
    for (const candidate of CHROME_WIN_CANDIDATES) {
      if (isExecutableFile(candidate)) {
        return { found: true, path: candidate };
      }
    }
    const inPath = findInPath(['chrome', 'google-chrome', 'chromium']);
    return inPath ? { found: true, path: inPath } : { found: false, path: null };
  }

  const inPath = findInPath(CHROME_LINUX_BINS, ['/usr/bin', '/usr/local/bin', '/snap/bin']);
  return inPath ? { found: true, path: inPath } : { found: false, path: null };
}

/**
 * Locate Chrome/Chromium and query its version safely via execFile.
 */
export async function findChrome() {
  const { found, path: chromePath } = findChromeSync();
  if (!found || !chromePath) {
    return { found: false, path: null, version: null };
  }
  try {
    const { stdout, stderr } = await execFileAsync(chromePath, ['--version'], {
      timeout: 5000,
    });
    const raw = (stdout || stderr || '').trim();
    const version = raw.split(/\r?\n/)[0] || raw || null;
    return { found: true, path: chromePath, version };
  } catch (err) {
    return {
      found: false,
      path: chromePath,
      version: null,
      error: err.message,
    };
  }
}

function findBinarySync(envVar, binName) {
  const override = process.env[envVar];
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed) return null;
    if (isExecutableFile(trimmed)) return trimmed;
    return findInPath([trimmed]);
  }
  return findInPath([binName], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
}

export function findFfmpegSync() {
  const binPath = findBinarySync('LIVE_EXPLAINER_FFMPEG', 'ffmpeg');
  return binPath ? { found: true, path: binPath } : { found: false, path: null };
}

export function findFfprobeSync() {
  const binPath = findBinarySync('LIVE_EXPLAINER_FFPROBE', 'ffprobe');
  return binPath ? { found: true, path: binPath } : { found: false, path: null };
}

async function queryBinaryVersion(binPath) {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['-version'], {
      timeout: 5000,
    });
    const firstLine = (stdout || stderr || '').trim().split(/\r?\n/)[0] || null;
    return { found: true, path: binPath, version: firstLine };
  } catch (err) {
    return { found: false, path: binPath, version: null, error: err.message };
  }
}

export async function findFfmpeg() {
  const { found, path: binPath } = findFfmpegSync();
  if (!found || !binPath) return { found: false, path: null, version: null };
  return queryBinaryVersion(binPath);
}

export async function findFfprobe() {
  const { found, path: binPath } = findFfprobeSync();
  if (!found || !binPath) return { found: false, path: null, version: null };
  return queryBinaryVersion(binPath);
}
