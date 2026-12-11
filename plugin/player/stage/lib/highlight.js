/**
 * Compact, zero-dependency, pure-token syntax highlighter.
 * Produces `{ type, value }` token lists per line so DOM elements can be built
 * strictly via `textContent` with zero HTML string injection.
 *
 * Supported languages:
 *   js, ts, python, go, rust, java, c, cpp, json, yaml, bash, html, css
 */

const LANG_ALIASES = {
  js: 'js',
  javascript: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  ts: 'ts',
  typescript: 'ts',
  tsx: 'ts',
  py: 'python',
  python: 'python',
  go: 'go',
  golang: 'go',
  rs: 'rust',
  rust: 'rust',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  json: 'json',
  jsonc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  bash: 'bash',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  html: 'html',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  css: 'css',
  scss: 'css',
};

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false',
  'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof',
  'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while',
  'with', 'yield',
]);

const TS_EXTRA_KEYWORDS = new Set([
  'abstract', 'as', 'asserts', 'declare', 'enum', 'implements', 'interface',
  'is', 'keyof', 'module', 'namespace', 'never', 'override', 'private',
  'protected', 'public', 'readonly', 'satisfies', 'type', 'unknown',
]);

const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match',
  'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with',
  'yield',
]);

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
  'fallthrough', 'false', 'for', 'func', 'go', 'goto', 'if', 'import',
  'interface', 'iota', 'map', 'nil', 'package', 'range', 'return', 'select',
  'struct', 'switch', 'true', 'type', 'var',
]);

const RUST_KEYWORDS = new Set([
  'Self', 'as', 'async', 'await', 'break', 'const', 'continue', 'crate',
  'dyn', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in',
  'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return',
  'self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe',
  'use', 'where', 'while',
]);

const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char',
  'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
  'extends', 'false', 'final', 'finally', 'float', 'for', 'if', 'implements',
  'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new', 'null',
  'package', 'private', 'protected', 'public', 'record', 'return', 'sealed',
  'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
  'throw', 'throws', 'transient', 'true', 'try', 'var', 'void', 'volatile',
  'while',
]);

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do',
  'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline',
  'int', 'long', 'register', 'restrict', 'return', 'short', 'signed', 'sizeof',
  'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void',
  'volatile', 'while', 'NULL', 'true', 'false', 'bool',
]);

const CPP_EXTRA_KEYWORDS = new Set([
  'alignas', 'alignof', 'and', 'asm', 'class', 'co_await', 'co_return',
  'co_yield', 'concept', 'consteval', 'constexpr', 'constinit', 'decltype',
  'delete', 'explicit', 'export', 'final', 'friend', 'mutable', 'namespace',
  'new', 'noexcept', 'nullptr', 'operator', 'override', 'private', 'protected',
  'public', 'requires', 'static_assert', 'template', 'this', 'throw', 'try',
  'catch', 'typename', 'using', 'virtual',
]);

const BASH_KEYWORDS = new Set([
  'break', 'case', 'continue', 'do', 'done', 'elif', 'else', 'esac', 'export',
  'fi', 'for', 'function', 'if', 'in', 'local', 'readonly', 'return',
  'select', 'set', 'shift', 'then', 'trap', 'unset', 'until', 'while',
  'true', 'false',
]);

const BUILTIN_TYPES = new Set([
  'Array', 'Buffer', 'Error', 'Map', 'Object', 'Promise', 'RegExp', 'Set',
  'String', 'Number', 'Boolean', 'BigInt', 'Symbol', 'Date', 'Math', 'JSON',
  'console', 'process', 'window', 'document', 'fetch',
  'any', 'string', 'number', 'boolean', 'bigint', 'symbol', 'object',
  'str', 'int', 'float', 'bool', 'list', 'dict', 'tuple', 'set', 'bytes',
  'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32',
  'uint64', 'float32', 'float64', 'rune', 'byte', 'error', 'context',
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64',
  'u128', 'usize', 'f32', 'f64', 'Vec', 'Option', 'Result', 'Some', 'None',
  'Ok', 'Err', 'Box', 'Arc', 'Rc', 'String', 'std', 'size_t', 'uint8_t',
  'int32_t', 'uint32_t', 'int64_t', 'uint64_t',
]);

export function normalizeLanguage(lang) {
  if (!lang || typeof lang !== 'string') return 'plain';
  const key = lang.trim().toLowerCase();
  return Object.hasOwn(LANG_ALIASES, key) ? LANG_ALIASES[key] : 'plain';
}

function getKeywordSet(lang) {
  switch (lang) {
    case 'js': return JS_KEYWORDS;
    case 'ts': return new Set([...JS_KEYWORDS, ...TS_EXTRA_KEYWORDS]);
    case 'python': return PYTHON_KEYWORDS;
    case 'go': return GO_KEYWORDS;
    case 'rust': return RUST_KEYWORDS;
    case 'java': return JAVA_KEYWORDS;
    case 'c': return C_KEYWORDS;
    case 'cpp': return new Set([...C_KEYWORDS, ...CPP_EXTRA_KEYWORDS]);
    case 'bash': return BASH_KEYWORDS;
    default: return null;
  }
}

function pushTok(out, type, value) {
  if (!value) return;
  const last = out[out.length - 1];
  if (last && last.type === type) {
    last.value += value;
  } else {
    out.push({ type, value });
  }
}

function tokenizeJsonLine(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') {
      let j = i + 1;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
      pushTok(out, 'plain', line.slice(i, j));
      i = j;
    } else if (ch === '/' && line[i + 1] === '/') {
      pushTok(out, 'comment', line.slice(i));
      break;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2;
        } else if (line[j] === '"') {
          j++;
          break;
        } else {
          j++;
        }
      }
      // Look ahead for ':' to distinguish object key vs string value.
      let k = j;
      while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k++;
      const isKey = line[k] === ':';
      pushTok(out, isKey ? 'property' : 'string', line.slice(i, j));
      i = j;
    } else if (/[-0-9]/.test(ch) && (ch !== '-' || /[0-9]/.test(line[i + 1] || ''))) {
      const m = line.slice(i).match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (m) {
        pushTok(out, 'number', m[0]);
        i += m[0].length;
      } else {
        pushTok(out, 'punctuation', ch);
        i++;
      }
    } else if (/[a-zA-Z_]/.test(ch)) {
      const m = line.slice(i).match(/^[a-zA-Z_]+/);
      const word = m[0];
      if (word === 'true' || word === 'false' || word === 'null') {
        pushTok(out, 'keyword', word);
      } else {
        pushTok(out, 'plain', word);
      }
      i += word.length;
    } else {
      pushTok(out, 'punctuation', ch);
      i++;
    }
  }
  return out;
}

function tokenizeYamlLine(line) {
  const out = [];
  let i = 0;
  // Leading whitespace
  const wsMatch = line.match(/^[ \t]+/);
  if (wsMatch) {
    pushTok(out, 'plain', wsMatch[0]);
    i = wsMatch[0].length;
  }
  if (i >= line.length) return out;
  if (line[i] === '#') {
    pushTok(out, 'comment', line.slice(i));
    return out;
  }
  // List marker '- '
  if (line[i] === '-' && (line[i + 1] === ' ' || line[i + 1] === undefined)) {
    pushTok(out, 'punctuation', '-');
    i++;
    if (line[i] === ' ') {
      pushTok(out, 'plain', ' ');
      i++;
    }
  }
  // Key: value
  const keyMatch = line.slice(i).match(/^([A-Za-z0-9_.-]+)(\s*:)/);
  if (keyMatch) {
    pushTok(out, 'property', keyMatch[1]);
    pushTok(out, 'punctuation', keyMatch[2]);
    i += keyMatch[0].length;
  }
  // Remainder of line
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') {
      pushTok(out, 'plain', ch);
      i++;
    } else if (ch === '#' && (i === 0 || line[i - 1] === ' ')) {
      pushTok(out, 'comment', line.slice(i));
      break;
    } else if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < line.length) {
        if (q === '"' && line[j] === '\\' && j + 1 < line.length) {
          j += 2;
        } else if (line[j] === q) {
          j++;
          break;
        } else {
          j++;
        }
      }
      pushTok(out, 'string', line.slice(i, j));
      i = j;
    } else {
      const rest = line.slice(i);
      const wordMatch = rest.match(/^[^\s#]+/);
      const word = wordMatch[0];
      if (/^(?:true|false|null|yes|no|~)$/i.test(word)) {
        pushTok(out, 'keyword', word);
      } else if (/^-?\d+(?:\.\d+)?$/.test(word)) {
        pushTok(out, 'number', word);
      } else {
        pushTok(out, 'string', word);
      }
      i += word.length;
    }
  }
  return out;
}

function tokenizeHtmlLine(line, state) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    if (state.inComment) {
      const end = line.indexOf('-->', i);
      if (end === -1) {
        pushTok(out, 'comment', line.slice(i));
        return out;
      }
      pushTok(out, 'comment', line.slice(i, end + 3));
      state.inComment = false;
      i = end + 3;
      continue;
    }
    if (line.startsWith('<!--', i)) {
      state.inComment = true;
      const end = line.indexOf('-->', i + 4);
      if (end === -1) {
        pushTok(out, 'comment', line.slice(i));
        return out;
      }
      pushTok(out, 'comment', line.slice(i, end + 3));
      state.inComment = false;
      i = end + 3;
      continue;
    }
    if (line[i] === '<') {
      const close = line.indexOf('>', i);
      const tagEnd = close === -1 ? line.length : close + 1;
      const chunk = line.slice(i, tagEnd);
      // Parse inside tag: <tag attr="val">
      let k = 0;
      const mOpen = chunk.match(/^<\/?[A-Za-z0-9_:-]+/);
      if (mOpen) {
        pushTok(out, 'punctuation', chunk.slice(0, chunk[1] === '/' ? 2 : 1));
        pushTok(out, 'tag', mOpen[0].slice(chunk[1] === '/' ? 2 : 1));
        k = mOpen[0].length;
      }
      while (k < chunk.length) {
        const c = chunk[k];
        if (c === '"' || c === "'") {
          let endQ = k + 1;
          while (endQ < chunk.length && chunk[endQ] !== c) endQ++;
          if (endQ < chunk.length) endQ++;
          pushTok(out, 'string', chunk.slice(k, endQ));
          k = endQ;
        } else if (/[A-Za-z_:-]/.test(c)) {
          const mAttr = chunk.slice(k).match(/^[A-Za-z0-9_:-]+/);
          pushTok(out, 'property', mAttr[0]);
          k += mAttr[0].length;
        } else if (c === '/' || c === '>' || c === '=') {
          pushTok(out, 'punctuation', c);
          k++;
        } else {
          pushTok(out, 'plain', c);
          k++;
        }
      }
      i = tagEnd;
      continue;
    }
    const nextTag = line.indexOf('<', i);
    const end = nextTag === -1 ? line.length : nextTag;
    pushTok(out, 'plain', line.slice(i, end));
    i = end;
  }
  return out;
}

function tokenizeCssLine(line, state) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    if (state.inComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        pushTok(out, 'comment', line.slice(i));
        return out;
      }
      pushTok(out, 'comment', line.slice(i, end + 2));
      state.inComment = false;
      i = end + 2;
      continue;
    }
    const ch = line[i];
    if (ch === '/' && line[i + 1] === '*') {
      state.inComment = true;
      const end = line.indexOf('*/', i + 2);
      if (end === -1) {
        pushTok(out, 'comment', line.slice(i));
        return out;
      }
      pushTok(out, 'comment', line.slice(i, end + 2));
      state.inComment = false;
      i = end + 2;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) j += 2;
        else if (line[j] === ch) { j++; break; }
        else j++;
      }
      pushTok(out, 'string', line.slice(i, j));
      i = j;
    } else if (ch === '#' && /^[0-9a-fA-F]{3,8}/.test(line.slice(i + 1))) {
      const m = line.slice(i).match(/^#[0-9a-fA-F]{3,8}/);
      pushTok(out, 'number', m[0]);
      i += m[0].length;
    } else if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(line[i + 1] || ''))) {
      const m = line.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:px|rem|em|vh|vw|%|s|ms|deg|fr)?/);
      pushTok(out, 'number', m[0]);
      i += m[0].length;
    } else if (ch === '@' || ch === '.' || ch === '#') {
      const m = line.slice(i).match(/^[@.#][A-Za-z0-9_-]+/);
      if (m) {
        pushTok(out, ch === '@' ? 'keyword' : 'type', m[0]);
        i += m[0].length;
      } else {
        pushTok(out, 'punctuation', ch);
        i++;
      }
    } else if (/[A-Za-z_-]/.test(ch)) {
      const m = line.slice(i).match(/^[A-Za-z_-][A-Za-z0-9_-]*/);
      const word = m[0];
      const after = line.slice(i + word.length);
      if (/^\s*:/.test(after) && !/^\s*::?/.test(after) === false && !after.startsWith('::')) {
        pushTok(out, after.trimStart().startsWith(':') ? 'property' : 'plain', word);
      } else if (/^\s*\(/.test(after)) {
        pushTok(out, 'function', word);
      } else {
        pushTok(out, 'plain', word);
      }
      i += word.length;
    } else if (/[{}():;,>+~*]/.test(ch)) {
      pushTok(out, 'punctuation', ch);
      i++;
    } else {
      pushTok(out, 'plain', ch);
      i++;
    }
  }
  return out;
}

function tokenizeCodeLine(line, lang, state) {
  const out = [];
  const keywords = getKeywordSet(lang);
  const usesHashComment = lang === 'python' || lang === 'bash';
  const usesSlashComment = !usesHashComment;
  const supportsBacktick = lang === 'js' || lang === 'ts' || lang === 'go' || lang === 'bash';
  const supportsTripleQuote = lang === 'python';

  let i = 0;
  while (i < line.length) {
    if (state.blockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        pushTok(out, 'comment', line.slice(i));
        return out;
      }
      pushTok(out, 'comment', line.slice(i, end + 2));
      state.blockComment = false;
      i = end + 2;
      continue;
    }

    if (state.multiString) {
      const q = state.multiString;
      let j = i;
      let closed = false;
      while (j < line.length) {
        if (q !== '`' && line[j] === '\\' && j + 1 < line.length) {
          j += 2;
        } else if (line.startsWith(q, j)) {
          j += q.length;
          closed = true;
          break;
        } else if (q === '`' && line[j] === '\\' && j + 1 < line.length) {
          j += 2;
        } else {
          j++;
        }
      }
      pushTok(out, 'string', line.slice(i, j));
      if (closed) state.multiString = null;
      i = j;
      continue;
    }

    const ch = line[i];

    // Whitespace
    if (ch === ' ' || ch === '\t') {
      let j = i + 1;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
      pushTok(out, 'plain', line.slice(i, j));
      i = j;
      continue;
    }

    // Comments
    if (usesHashComment && ch === '#') {
      pushTok(out, 'comment', line.slice(i));
      break;
    }
    if (usesSlashComment && ch === '/' && line[i + 1] === '/') {
      pushTok(out, 'comment', line.slice(i));
      break;
    }
    if (usesSlashComment && ch === '/' && line[i + 1] === '*') {
      state.blockComment = true;
      const end = line.indexOf('*/', i + 2);
      if (end === -1) {
        pushTok(out, 'comment', line.slice(i));
        return out;
      }
      pushTok(out, 'comment', line.slice(i, end + 2));
      state.blockComment = false;
      i = end + 2;
      continue;
    }

    // C/C++ preprocessor directives
    if ((lang === 'c' || lang === 'cpp') && ch === '#' && line.slice(0, i).trim() === '') {
      const m = line.slice(i).match(/^#[a-z]+/);
      if (m) {
        pushTok(out, 'keyword', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Python triple-quoted strings
    if (supportsTripleQuote && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const q = line.slice(i, i + 3);
      state.multiString = q;
      let j = i + 3;
      let closed = false;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) j += 2;
        else if (line.startsWith(q, j)) { j += 3; closed = true; break; }
        else j++;
      }
      pushTok(out, 'string', line.slice(i, j));
      if (closed) state.multiString = null;
      i = j;
      continue;
    }

    // Backtick template/raw strings
    if (supportsBacktick && ch === '`') {
      state.multiString = '`';
      let j = i + 1;
      let closed = false;
      while (j < line.length) {
        if (lang !== 'go' && line[j] === '\\' && j + 1 < line.length) j += 2;
        else if (line[j] === '`') { j++; closed = true; break; }
        else j++;
      }
      pushTok(out, 'string', line.slice(i, j));
      if (closed) state.multiString = null;
      i = j;
      continue;
    }

    // Single or double-quoted strings (note Rust lifetimes `'a`)
    if (ch === '"' || ch === "'") {
      if (lang === 'rust' && ch === "'" && /^'[a-zA-Z_][a-zA-Z0-9_]*(?!')/.test(line.slice(i))) {
        const m = line.slice(i).match(/^'[a-zA-Z_][a-zA-Z0-9_]*/);
        pushTok(out, 'type', m[0]);
        i += m[0].length;
        continue;
      }
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) j += 2;
        else if (line[j] === ch) { j++; break; }
        else j++;
      }
      pushTok(out, 'string', line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(line[i + 1] || ''))) {
      const m = line
        .slice(i)
        .match(/^(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?)/);
      if (m) {
        pushTok(out, 'number', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Bash $VAR / ${VAR}
    if (lang === 'bash' && ch === '$') {
      const m = line.slice(i).match(/^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*!$-])/);
      if (m) {
        pushTok(out, 'type', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers / keywords / functions / types
    if (/[A-Za-z_$]/.test(ch)) {
      const m = line.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      const word = m[0];
      const nextChar = line[i + word.length];
      if (keywords && keywords.has(word)) {
        pushTok(out, 'keyword', word);
      } else if (BUILTIN_TYPES.has(word) || (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1)) {
        pushTok(out, 'type', word);
      } else if (nextChar === '(') {
        pushTok(out, 'function', word);
      } else {
        pushTok(out, 'plain', word);
      }
      i += word.length;
      continue;
    }

    // Punctuation / operators
    if (/[{}()[\].,:;+\-*/%=!<>&|^~?@]/.test(ch)) {
      pushTok(out, 'punctuation', ch);
      i++;
      continue;
    }

    pushTok(out, 'plain', ch);
    i++;
  }
  return out;
}

/**
 * Tokenize a multi-line code snippet into per-line arrays of `{ type, value }` tokens.
 *
 * @param {string} code
 * @param {string} [language='plain']
 * @returns {Array<Array<{type: string, value: string}>>}
 */
export function tokenize(code, language = 'plain') {
  const lang = normalizeLanguage(language);
  const lines = String(code ?? '').split('\n');
  const state = { blockComment: false, multiString: null, inComment: false };

  return lines.map((line) => {
    if (lang === 'plain') {
      return line.length > 0 ? [{ type: 'plain', value: line }] : [];
    }
    if (lang === 'json') return tokenizeJsonLine(line);
    if (lang === 'yaml') return tokenizeYamlLine(line);
    if (lang === 'html') return tokenizeHtmlLine(line, state);
    if (lang === 'css') return tokenizeCssLine(line, state);
    return tokenizeCodeLine(line, lang, state);
  });
}

/**
 * Render one line's tokens into DOM `<span>` elements using a safe element creator
 * (`createSpan(type, value)` or `h('span', { class, text })`).
 * Builds DOM text nodes exclusively via `textContent`.
 *
 * @param {Array<{type: string, value: string}>} tokens
 * @param {(tag: string, props: {class?: string, text: string}) => any} h
 * @returns {Array<any>}
 */
export function tokensToSpans(tokens, h) {
  if (!tokens || tokens.length === 0) {
    return [h('span', { class: 'tok-plain', text: ' ' })];
  }
  return tokens.map((tok) =>
    h('span', {
      class: `tok-${tok.type}`,
      text: tok.value,
    })
  );
}
