#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const IGNORED_DIRS = new Set(['node_modules', '.git', 'out']);

function walk(dir, relPrefix = '') {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (rel === 'qa/out' || entry.name === 'node_modules' || entry.name === '.git') continue;
      results.push(...walk(full, rel));
    } else if (entry.isFile()) {
      results.push({ rel, full });
    }
  }
  return results;
}

function stripComments(source, isCss) {
  if (isCss) {
    return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  }
  // Remove // and /* */ comments outside strings roughly enough for static checks,
  // while preserving line numbers.
  let out = '';
  let i = 0;
  let state = 'code';
  let quote = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === "'" || ch === '"' || ch === '`') {
        state = 'str';
        quote = ch;
        out += ch;
        i++;
      } else if (ch === '/' && next === '/') {
        state = 'line-comment';
        out += '  ';
        i += 2;
      } else if (ch === '/' && next === '*') {
        state = 'block-comment';
        out += '  ';
        i += 2;
      } else {
        out += ch;
        i++;
      }
    } else if (state === 'str') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
      } else if (ch === quote) {
        state = 'code';
        i++;
      } else {
        i++;
      }
    } else if (state === 'line-comment') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      } else {
        out += ' ';
      }
      i++;
    } else if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        out += '  ';
        state = 'code';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i++;
      }
    }
  }
  return out;
}

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

const errors = [];
const files = walk(ROOT);
let syntaxChecked = 0;

for (const { rel, full } of files) {
  const ext = path.extname(rel);
  const isJs = ext === '.mjs' || ext === '.js';
  const isCliBin = rel === 'plugin/scripts/live-explainer';

  // 1. node --check on every .mjs, .js, and CLI entrypoint
  if (isJs || isCliBin) {
    try {
      execFileSync(process.execPath, ['--check', full], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      syntaxChecked++;
    } catch (err) {
      const stderr = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
      errors.push(`[syntax] ${rel}: ${stderr}`);
    }
  }

  // 2. Static rules under plugin/player/
  if (rel.startsWith('plugin/player/')) {
    const isVendor = rel.startsWith('plugin/player/vendor/');
    const isVendorLicenseOrDoc =
      isVendor &&
      (/(^|\/)(LICENSE|README)(\.[^/]+)?$/i.test(rel) || rel.endsWith('.txt') || rel.endsWith('.md'));

    if (['.js', '.mjs', '.html', '.css'].includes(ext)) {
      const raw = fs.readFileSync(full, 'utf8');

      // 2a. No HTML injection / dynamic eval under plugin/player/ (vendor excluded)
      if (!isVendor) {
        const forbidden = [
          { re: /\binnerHTML\b/g, name: 'innerHTML' },
          { re: /\binsertAdjacentHTML\b/g, name: 'insertAdjacentHTML' },
          { re: /\bdocument\.write\b/g, name: 'document.write' },
          { re: /\beval\s*\(/g, name: 'eval(' },
          { re: /\bnew\s+Function\b/g, name: 'new Function' },
        ];
        for (const rule of forbidden) {
          for (const m of raw.matchAll(rule.re)) {
            const line = findLineNumber(raw, m.index);
            errors.push(`[player-security] ${rel}:${line}: forbidden "${rule.name}"`);
          }
        }
      }

      // 2b. No http:// or https:// URL under plugin/player/ except vendor license text
      // (XML/SVG namespace URI http://www.w3.org/2000/svg is not a network URL)
      if (!isVendorLicenseOrDoc) {
        const urlRe = /https?:\/\/[^\s"'`)<>]+/g;
        const textToScan = isVendor
          ? raw.replace(/\/\*[\s\S]*?(?:license|copyright|bsd|mit)[\s\S]*?\*\//gi, (m) =>
              m.replace(/[^\n]/g, ' ')
            )
          : raw;
        for (const m of textToScan.matchAll(urlRe)) {
          const url = m[0];
          if (url === 'http://www.w3.org/2000/svg') continue;
          const line = findLineNumber(textToScan, m.index);
          errors.push(`[player-network] ${rel}:${line}: external URL "${url}" not allowed`);
        }
      }

      // 2c. Pure function of time under plugin/player/stage/
      if (rel.startsWith('plugin/player/stage/')) {
        const clean = stripComments(raw, ext === '.css');
        if (ext === '.js' || ext === '.mjs') {
          const stageForbidden = [
            { re: /\bMath\.random\b/g, name: 'Math.random' },
            { re: /\bDate\.now\b/g, name: 'Date.now' },
            { re: /\bsetTimeout\b/g, name: 'setTimeout' },
            { re: /\bsetInterval\b/g, name: 'setInterval' },
            { re: /\brequestAnimationFrame\b/g, name: 'requestAnimationFrame' },
            { re: /\.style\.(transition|animation)\b/g, name: 'CSS transition/animation via style' },
          ];
          for (const rule of stageForbidden) {
            for (const m of clean.matchAll(rule.re)) {
              const line = findLineNumber(clean, m.index);
              errors.push(`[stage-determinism] ${rel}:${line}: forbidden "${rule.name}"`);
            }
          }
        }
        if (ext === '.css') {
          const cssForbidden = [
            { re: /(?:^|[;{\s])(transition(?:-[a-z-]+)?)\s*:/gi, name: 'CSS transition' },
            { re: /(?:^|[;{\s])(animation(?:-[a-z-]+)?)\s*:/gi, name: 'CSS animation' },
          ];
          for (const rule of cssForbidden) {
            for (const m of clean.matchAll(rule.re)) {
              const line = findLineNumber(clean, m.index);
              errors.push(`[stage-determinism] ${rel}:${line}: forbidden ${rule.name} (${m[1]})`);
            }
          }
        }
      }
    }
  }

  // 3. No exec( or execSync( with a string under plugin/lib/
  if (rel.startsWith('plugin/lib/') && isJs) {
    const raw = fs.readFileSync(full, 'utf8');
    const clean = stripComments(raw, false);

    // Check child_process import of exec or execSync
    const importRe = /import\s*\{([^}]+)\}\s*from\s*['"](?:node:)?child_process['"]/g;
    for (const m of clean.matchAll(importRe)) {
      if (/\bexec(?:Sync)?\b/.test(m[1])) {
        const line = findLineNumber(clean, m.index);
        errors.push(`[lib-security] ${rel}:${line}: importing exec/execSync from child_process is forbidden; use execFile/spawn`);
      }
    }
    // Direct exec( or execSync( call (not a method like regex.exec( and not execFile()
    const directExecRe = /(?<![.\w$])exec(?:Sync)?\s*\(/g;
    for (const m of clean.matchAll(directExecRe)) {
      const line = findLineNumber(clean, m.index);
      errors.push(`[lib-security] ${rel}:${line}: forbidden exec()/execSync() call`);
    }
    // childProcess.exec( / cp.exec(
    const nsExecRe = /\b(?:cp|child_process|childProcess|proc)\s*\.\s*exec(?:Sync)?\s*\(/g;
    for (const m of clean.matchAll(nsExecRe)) {
      const line = findLineNumber(clean, m.index);
      errors.push(`[lib-security] ${rel}:${line}: forbidden child_process.exec()/execSync() call`);
    }
  }
}

if (errors.length > 0) {
  console.error(`Lint failed with ${errors.length} error(s):`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}

console.log(`Lint passed (${syntaxChecked} JS/MJS files syntax-checked, all static rules clean).`);
