/**
 * Stage 3: Grounding checks against the real repository root (`grounding.*`).
 */

import nodeFs from 'node:fs';
import path from 'node:path';
import { codePointLength, expandTabs, ptr, splitLines } from './schema.mjs';

export const MAX_SOURCE_BYTES = 1024 * 1024; // 1 MB
const MAX_CODE_COLUMNS = 92;

const SENSITIVE_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg']);
const BIDI_OR_FORMAT_RE = /[\u0085\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/;

const EXT_TO_LANG = Object.freeze({
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.md': 'markdown',
  '.sql': 'sql',
  '.toml': 'toml',
  '.xml': 'xml',
});

export function inferLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
  const base = path.basename(filePath).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  return 'plaintext';
}

export function isSensitivePath(relPath) {
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (SENSITIVE_DIRS.has(seg.toLowerCase())) return true;
  }
  const lowerBase = segments[segments.length - 1].toLowerCase();
  if (lowerBase.startsWith('.env')) return true;
  if (lowerBase.includes('secret') || lowerBase.includes('credential')) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/.test(lowerBase)) return true;
  if (/^id_(?:rsa|ed25519)/.test(lowerBase)) return true;
  return false;
}

export function isSensitiveRoot(dirPath, fsImpl = nodeFs) {
  if (!dirPath || typeof dirPath !== 'string') {
    return { sensitive: false };
  }
  const candidates = [path.resolve(dirPath)];
  try {
    const real = fsImpl.realpathSync(candidates[0]);
    if (real !== candidates[0]) candidates.push(real);
  } catch {
    // Directory may not exist yet; still check lexical path
  }

  for (const candidate of candidates) {
    const segments = candidate.split(/[\\/]+/).filter(Boolean);
    for (const seg of segments) {
      if (SENSITIVE_DIRS.has(seg.toLowerCase())) {
        return {
          sensitive: true,
          reason: `Root "${dirPath}" is inside sensitive directory "${seg}".`,
        };
      }
    }
  }
  return { sensitive: false };
}

function collectFileRefs(spec) {
  const refs = [];
  if (spec.type === 'code' && spec.source) {
    refs.push({ kind: 'code-source', rawPath: spec.source.file, ptrPath: '/source/file' });
  } else if (spec.type === 'filetree' && Array.isArray(spec.entries)) {
    for (let i = 0; i < spec.entries.length; i++) {
      refs.push({
        kind: 'filetree-entry',
        entryIndex: i,
        rawPath: spec.entries[i].path,
        ptrPath: ptr('/entries', i, 'path'),
      });
    }
  } else if (spec.type === 'diagram' && Array.isArray(spec.nodes)) {
    for (let i = 0; i < spec.nodes.length; i++) {
      if (typeof spec.nodes[i].file === 'string') {
        refs.push({ kind: 'diagram-node', rawPath: spec.nodes[i].file, ptrPath: ptr('/nodes', i, 'file') });
      }
    }
  }
  return refs;
}

function resolveGroundedPath(rawPath, ptrPath, realRoot, fsImpl, errors) {
  if (rawPath.includes('\0')) {
    errors.push({
      code: 'grounding.invalid-path',
      path: ptrPath,
      message: `Path at ${ptrPath} contains a NUL byte.`,
      hint: 'Provide a clean relative file path under the repository root.',
    });
    return null;
  }

  const segments = rawPath.split(/[\\/]+/);
  if (segments.includes('..')) {
    errors.push({
      code: 'grounding.path-traversal',
      path: ptrPath,
      message: `Path "${rawPath}" contains ".." traversal segments.`,
      hint: 'Use a relative path inside the film root without ".." segments.',
    });
    return null;
  }

  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(realRoot, rawPath);
  const lexicalRel = path.relative(realRoot, candidate);
  if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    errors.push({
      code: 'grounding.outside-root',
      path: ptrPath,
      message: `Path "${rawPath}" resolves outside film root "${realRoot}".`,
      hint: 'Reference a file inside the film root directory.',
    });
    return null;
  }

  if (isSensitivePath(lexicalRel || rawPath)) {
    errors.push({
      code: 'grounding.sensitive',
      path: ptrPath,
      message: `Path "${rawPath}" matches a sensitive file or directory pattern.`,
      hint: 'Never reference secrets, keys, credentials, .env files, or .git/.ssh/.aws/.gnupg directories.',
    });
    return null;
  }

  let realTarget;
  try {
    realTarget = fsImpl.realpathSync(candidate);
  } catch (err) {
    errors.push({
      code: 'grounding.not-found',
      path: ptrPath,
      message: `File or directory "${rawPath}" could not be found under the film root (${err.code || err.message}).`,
      hint: 'Verify the exact path relative to --root.',
    });
    return null;
  }

  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    errors.push({
      code: 'grounding.symlink-escape',
      path: ptrPath,
      message: `Path "${rawPath}" resolves via symlink outside the film root.`,
      hint: 'Reference only real files contained inside the film root.',
    });
    return null;
  }

  if (isSensitivePath(realRel)) {
    errors.push({
      code: 'grounding.sensitive',
      path: ptrPath,
      message: `Path "${rawPath}" resolves to a sensitive path "${realRel}".`,
      hint: 'Never reference secrets, keys, credentials, .env files, or .git/.ssh/.aws/.gnupg directories.',
    });
    return null;
  }

  return { realTarget, realRel };
}

/** Name the longest run of lines in the requested range that has no too-wide line. */
function describeFittingRange(tooWide, start, end) {
  const walls = [start - 1, ...tooWide.map((i) => start + i), end + 1];
  let best = { from: 0, to: -1 };
  for (let i = 1; i < walls.length; i++) {
    const from = walls[i - 1] + 1;
    const to = walls[i] - 1;
    if (to - from > best.to - best.from) best = { from, to };
  }
  return best.to >= best.from
    ? `Lines ${best.from}-${best.to} fit: use a range inside them (and keep each beat's focus within it), or pick other lines.`
    : 'None of these lines fit: pick other lines, or explain this part with a diagram or steps scene.';
}

function checkIdentifierWarnings(spec, displayedText, warnings) {
  if (typeof displayedText !== 'string' || !Array.isArray(spec.beats)) return;
  for (let i = 0; i < spec.beats.length; i++) {
    const beat = spec.beats[i];
    if (!beat) continue;
    for (const field of ['say', 'note']) {
      const text = beat[field];
      if (typeof text !== 'string') continue;
      for (const match of text.matchAll(/`([^`]+)`/g)) {
        const token = match[1].trim();
        if (!token) continue;
        const bare = token.endsWith('()') ? token.slice(0, -2) : token;
        if (!displayedText.includes(token) && !displayedText.includes(bare)) {
          warnings.push({
            code: 'grounding.identifier-not-shown',
            path: ptr('/beats', i, field),
            message: `Backticked identifier \`${token}\` in beats[${i}].${field} does not appear in the displayed code lines.`,
            hint: `Either adjust source lines to include "${bare}" or avoid quoting an unshown identifier in backticks.`,
          });
        }
      }
    }
  }
}

export function validateGrounding(spec, film, fsImpl = nodeFs) {
  const errors = [];
  const warnings = [];
  const refs = collectFileRefs(spec);

  let sourcePatch = null;
  let filetreePatch = spec.type === 'filetree' && Array.isArray(spec.entries)
    ? new Array(spec.entries.length).fill(false)
    : null;

  if (refs.length > 0) {
    if (!film?.root) {
      for (const ref of refs) {
        errors.push({
          code: 'grounding.no-root',
          path: ref.ptrPath,
          message: `Cannot ground "${ref.rawPath}" because the film has no root directory configured.`,
          hint: 'Start the film with --root <dir> to cite repository files.',
        });
      }
      return { errors, warnings, sourcePatch, filetreePatch };
    }

    const rootCheck = isSensitiveRoot(film.root, fsImpl);
    if (rootCheck.sensitive) {
      errors.push({
        code: 'grounding.sensitive',
        path: '/',
        message: rootCheck.reason,
        hint: 'Start the film with a non-sensitive project directory as --root.',
      });
      return { errors, warnings, sourcePatch, filetreePatch };
    }

    let realRoot;
    try {
      realRoot = fsImpl.realpathSync(film.root);
    } catch (err) {
      errors.push({
        code: 'grounding.no-root',
        path: '/',
        message: `Film root "${film.root}" is not accessible (${err.code || err.message}).`,
        hint: 'Ensure --root points to an existing readable directory.',
      });
      return { errors, warnings, sourcePatch, filetreePatch };
    }

    for (const ref of refs) {
      const resolved = resolveGroundedPath(ref.rawPath, ref.ptrPath, realRoot, fsImpl, errors);
      if (!resolved) continue;

      if (ref.kind === 'filetree-entry') {
        let stat;
        try {
          stat = fsImpl.statSync(resolved.realTarget);
        } catch (err) {
          errors.push({
            code: 'grounding.not-found',
            path: ref.ptrPath,
            message: `Cannot stat "${ref.rawPath}": ${err.message}.`,
            hint: 'Ensure the file or directory exists under --root.',
          });
          continue;
        }

        if (ref.rawPath.endsWith('/') && !stat.isDirectory()) {
          errors.push({
            code: 'grounding.not-directory',
            path: ref.ptrPath,
            message: `"${ref.rawPath}" ends with "/" indicating a directory, but it is a file on disk.`,
            hint: 'Remove the trailing "/" or cite a real directory.',
          });
          continue;
        }

        filetreePatch[ref.entryIndex] = stat.isDirectory();
        continue;
      }

      if (ref.kind === 'code-source') {
        let stat;
        try {
          stat = fsImpl.statSync(resolved.realTarget);
        } catch (err) {
          errors.push({
            code: 'grounding.not-found',
            path: '/source/file',
            message: `Cannot stat "${ref.rawPath}": ${err.message}.`,
            hint: 'Ensure the file exists and is readable.',
          });
          continue;
        }

        if (!stat.isFile()) {
          errors.push({
            code: 'grounding.not-regular-file',
            path: '/source/file',
            message: `"${ref.rawPath}" is not a regular file.`,
            hint: 'Point source.file to a regular source file, not a directory or special file.',
          });
          continue;
        }

        if (stat.size > MAX_SOURCE_BYTES) {
          errors.push({
            code: 'grounding.file-too-large',
            path: '/source/file',
            message: `"${ref.rawPath}" is ${stat.size} bytes, maximum allowed is ${MAX_SOURCE_BYTES} bytes (1 MB).`,
            hint: 'Use a smaller source file or a snippet scene.',
          });
          continue;
        }

        const buf = fsImpl.readFileSync(resolved.realTarget);
        if (buf.length > MAX_SOURCE_BYTES) {
          errors.push({
            code: 'grounding.file-too-large',
            path: '/source/file',
            message: `"${ref.rawPath}" is ${buf.length} bytes, maximum allowed is ${MAX_SOURCE_BYTES} bytes (1 MB).`,
            hint: 'Use a smaller source file.',
          });
          continue;
        }

        if (buf.includes(0)) {
          errors.push({
            code: 'grounding.binary-file',
            path: '/source/file',
            message: `"${ref.rawPath}" contains NUL bytes and appears to be a binary file.`,
            hint: 'Only UTF-8 text source files can be displayed in a code scene.',
          });
          continue;
        }

        let decoded;
        try {
          decoded = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch {
          errors.push({
            code: 'grounding.invalid-utf8',
            path: '/source/file',
            message: `"${ref.rawPath}" is not valid UTF-8 text.`,
            hint: 'Ensure the referenced source file is UTF-8 encoded.',
          });
          continue;
        }

        if (decoded.startsWith('\uFEFF')) {
          decoded = decoded.slice(1);
        }

        const allLines = splitLines(decoded);
        const { start, end } = spec.source;
        if (start < 1 || start > allLines.length) {
          errors.push({
            code: 'grounding.line-range',
            path: '/source/start',
            message: `source.start (${start}) is out of range for "${ref.rawPath}" (file has ${allLines.length} lines).`,
            hint: `Choose start between 1 and ${allLines.length}.`,
          });
          continue;
        }
        if (end < start || end > allLines.length) {
          errors.push({
            code: 'grounding.line-range',
            path: '/source/end',
            message: `source.end (${end}) is out of range for "${ref.rawPath}" (file has ${allLines.length} lines).`,
            hint: `Choose end between ${start} and ${allLines.length}.`,
          });
          continue;
        }

        const selectedLines = allLines.slice(start - 1, end);
        if (selectedLines.length > 24) {
          errors.push({
            code: 'grounding.line-range',
            path: '/source/end',
            message: `Selected range has ${selectedLines.length} lines, maximum is 24.`,
            hint: 'Narrow source.start..source.end to at most 24 lines.',
          });
          continue;
        }

        let badLine = false;
        for (let i = 0; i < selectedLines.length; i++) {
          const bidiMatch = selectedLines[i].match(BIDI_OR_FORMAT_RE);
          if (bidiMatch) {
            const cp = bidiMatch[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
            errors.push({
              code: 'grounding.bidi-control',
              path: '/source',
              message: `"${ref.rawPath}" line ${start + i} contains invisible or bidirectional control character (U+${cp}).`,
              hint: `Pick a narrower line range (start/end) excluding line ${start + i} or inspect the source file.`,
            });
            badLine = true;
            break;
          }
        }
        if (badLine) continue;

        const widths = selectedLines.map((line) => codePointLength(expandTabs(line, 2)));
        const tooWide = widths.flatMap((cols, i) => (cols > MAX_CODE_COLUMNS ? [i] : []));
        if (tooWide.length > 0) {
          const [first, ...others] = tooWide;
          const also = others.length > 0 ? ` Also too wide: ${others.map((i) => start + i).join(', ')}.` : '';
          errors.push({
            code: 'grounding.line-too-long',
            path: '/source',
            message: `"${ref.rawPath}" line ${start + first} is ${widths[first]} columns wide (after tabs=2 spaces), maximum is ${MAX_CODE_COLUMNS}.${also}`,
            hint: describeFittingRange(tooWide, start, end),
          });
          continue;
        }

        sourcePatch = {
          text: selectedLines.join('\n'),
          language: inferLanguage(ref.rawPath),
        };
      }
    }
  }

  if (errors.length === 0 && spec.type === 'code') {
    const displayedText = sourcePatch ? sourcePatch.text : spec.snippet?.text;
    checkIdentifierWarnings(spec, displayedText, warnings);
  }

  return { errors, warnings, sourcePatch, filetreePatch };
}
