import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

export function getPluginRoot() {
  return PLUGIN_ROOT;
}

export function getPlayerDir() {
  return path.join(PLUGIN_ROOT, 'player');
}

export function getDemoDir() {
  return path.join(PLUGIN_ROOT, 'demo');
}

export function getHomeDir(override) {
  if (override) return path.resolve(override);
  if (process.env.LIVE_EXPLAINER_HOME) {
    return path.resolve(process.env.LIVE_EXPLAINER_HOME);
  }
  return path.join(os.homedir(), '.live-explainer');
}

export function getFilmsDir(homeDir) {
  return path.join(homeDir, 'films');
}

export function getFilmDir(homeDir, filmId) {
  return path.join(getFilmsDir(homeDir), filmId);
}

export function getVoicesDir(homeDir) {
  return path.join(homeDir, 'voices');
}

export function getVoiceCacheDir(homeDir) {
  return path.join(homeDir, 'cache', 'voice');
}

export function getFilmPaths(homeDir, filmId) {
  const dir = getFilmDir(homeDir, filmId);
  return {
    dir,
    filmJson: path.join(dir, 'film.json'),
    tokenFile: path.join(dir, 'token'),
    daemonJson: path.join(dir, 'daemon.json'),
    audioDir: path.join(dir, 'audio'),
    exportDir: path.join(dir, 'export'),
    logsDir: path.join(dir, 'logs'),
    voiceCacheDir: getVoiceCacheDir(homeDir),
    voicesDir: getVoicesDir(homeDir),
  };
}

export function ensureDir(dirPath, options = {}) {
  fs.mkdirSync(dirPath, { recursive: true, ...options });
  return dirPath;
}

export function generateFilmId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const timePart = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${datePart}-${timePart}-${rand}`;
}
