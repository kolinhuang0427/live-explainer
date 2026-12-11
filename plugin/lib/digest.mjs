/**
 * First look at a project, returned by `start`, so the agent can write the opening scenes without
 * spending a round trip on reading the README and listing files. Read-only, bounded, and it skips
 * hidden, generated and sensitive files.
 */

import nodeFs from 'node:fs';
import path from 'node:path';
import { isSensitivePath } from './gate/grounding.mjs';

const MAX_OVERVIEW_CHARS = 3500;
const MAX_MANIFEST_CHARS = 1200;
const MAX_ENTRIES = 120;
const MAX_DEPTH = 3;
const MAX_READ_BYTES = 64 * 1024;

const IGNORED_DIRS = new Set([
  'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'target', 'coverage',
  'venv', 'env', '__pycache__', 'site-packages', 'pods', 'deriveddata',
]);
const MANIFESTS = [
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Package.swift', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json', 'CMakeLists.txt', 'setup.py',
];

function readHead(filePath, maxChars, fs) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(MAX_READ_BYTES);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytes).toString('utf8').replace(/\r\n/g, '\n').trim();
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n…` : text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function listDir(dir, fs) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  } catch {
    return [];
  }
}

function sizeLabel(bytes) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
}

/** The root README, or else the shallowest architecture, overview or README document. */
function findOverview(files) {
  const rank = (rel) => {
    const base = path.posix.basename(rel);
    const depth = rel.split('/').length - 1;
    if (/^readme(\.(md|markdown|rst|txt))?$/i.test(base)) return depth === 0 ? 0 : 20 + depth;
    if (/^(architecture|overview|design|about)\.(md|markdown|rst|txt)$/i.test(base)) return 10 + depth;
    return Infinity;
  };
  const ranked = files.map((rel) => ({ rel, score: rank(rel) })).filter((f) => f.score < Infinity);
  return ranked.sort((a, b) => a.score - b.score)[0]?.rel ?? null;
}

/**
 * @param {string} root
 * @returns {{ overview: { file: string, text: string } | null, manifest: { file: string, text: string } | null, files: string[], filesTruncated: boolean }}
 */
export function buildProjectDigest(root, fs = nodeFs) {
  const found = [];
  let truncated = false;
  // Breadth first, so a capped listing still covers the whole top level.
  const queue = [{ rel: '', depth: 0 }];
  walk: while (queue.length > 0) {
    const { rel, depth } = queue.shift();
    for (const entry of listDir(path.join(root, rel), fs)) {
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.') || entry.isSymbolicLink() || isSensitivePath(entryRel)) continue;
      const isDir = entry.isDirectory();
      if (!isDir && !entry.isFile()) continue;
      if (isDir && IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
      if (found.length >= MAX_ENTRIES) {
        truncated = true;
        break walk;
      }
      found.push({ rel: entryRel, isDir });
      if (isDir) {
        if (depth + 1 < MAX_DEPTH) queue.push({ rel: entryRel, depth: depth + 1 });
        else truncated = true;
      }
    }
  }

  const topFiles = found.filter((f) => !f.isDir && !f.rel.includes('/')).map((f) => f.rel);
  const overviewName = findOverview(found.filter((f) => !f.isDir).map((f) => f.rel));
  const overviewText = overviewName ? readHead(path.join(root, overviewName), MAX_OVERVIEW_CHARS, fs) : null;
  const manifestName = MANIFESTS.find((name) => topFiles.includes(name));
  const manifestText = manifestName ? readHead(path.join(root, manifestName), MAX_MANIFEST_CHARS, fs) : null;

  const files = found
    .sort((a, b) => a.rel.localeCompare(b.rel, 'en'))
    .map(({ rel, isDir }) => {
      if (isDir) return `${rel}/`;
      try {
        return `${rel} (${sizeLabel(fs.statSync(path.join(root, rel)).size)})`;
      } catch {
        return rel;
      }
    });

  return {
    overview: overviewText ? { file: overviewName, text: overviewText } : null,
    manifest: manifestText ? { file: manifestName, text: manifestText } : null,
    files,
    filesTruncated: truncated,
  };
}
