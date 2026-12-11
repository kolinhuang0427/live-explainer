/**
 * Stage 2: Display text hygiene and formatting checks (`text.*`).
 */

import { codePointLength, ptr } from './schema.mjs';

const NEWLINE_RE = /[\r\n\u2028\u2029\u0085]/;
const CONTROL_OR_FORMAT_RE = /[\x00-\x09\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/;
const SNIPPET_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/;

export function findInvisibleOrBidiControl(str, re = CONTROL_OR_FORMAT_RE) {
  const m = str.match(re);
  if (!m) return null;
  const cp = m[0].codePointAt(0);
  return {
    char: m[0],
    codePoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
  };
}

function collectDisplayFields(spec) {
  const fields = [];
  const push = (path, value, kind = 'display') => {
    if (typeof value === 'string') {
      fields.push({ path, value, kind });
    }
  };

  if (Array.isArray(spec.beats)) {
    for (let i = 0; i < spec.beats.length; i++) {
      const beat = spec.beats[i];
      if (beat && typeof beat === 'object') {
        push(ptr('/beats', i, 'say'), beat.say);
        if (spec.type === 'code') {
          push(ptr('/beats', i, 'note'), beat.note);
        }
      }
    }
  }

  switch (spec.type) {
    case 'title':
      push('/title', spec.title);
      push('/subtitle', spec.subtitle);
      push('/kicker', spec.kicker);
      break;
    case 'section':
      if (typeof spec.number === 'string') push('/number', spec.number);
      push('/summary', spec.summary);
      break;
    case 'bullets':
      push('/heading', spec.heading);
      if (Array.isArray(spec.items)) {
        for (let i = 0; i < spec.items.length; i++) {
          push(ptr('/items', i, 'text'), spec.items[i]?.text);
          push(ptr('/items', i, 'detail'), spec.items[i]?.detail);
        }
      }
      break;
    case 'code':
      push('/title', spec.title);
      if (spec.source && typeof spec.source === 'object') {
        push('/source/file', spec.source.file, 'path');
      }
      if (spec.snippet && typeof spec.snippet === 'object') {
        push('/snippet/language', spec.snippet.language, 'path');
      }
      break;
    case 'filetree':
      push('/label', spec.label);
      if (Array.isArray(spec.entries)) {
        for (let i = 0; i < spec.entries.length; i++) {
          push(ptr('/entries', i, 'path'), spec.entries[i]?.path, 'path');
          push(ptr('/entries', i, 'note'), spec.entries[i]?.note);
        }
      }
      break;
    case 'diagram':
      push('/heading', spec.heading);
      if (Array.isArray(spec.nodes)) {
        for (let i = 0; i < spec.nodes.length; i++) {
          push(ptr('/nodes', i, 'label'), spec.nodes[i]?.label);
          push(ptr('/nodes', i, 'sublabel'), spec.nodes[i]?.sublabel);
          push(ptr('/nodes', i, 'file'), spec.nodes[i]?.file, 'path');
        }
      }
      if (Array.isArray(spec.edges)) {
        for (let i = 0; i < spec.edges.length; i++) {
          push(ptr('/edges', i, 'label'), spec.edges[i]?.label);
        }
      }
      break;
    case 'steps':
      push('/heading', spec.heading);
      if (Array.isArray(spec.steps)) {
        for (let i = 0; i < spec.steps.length; i++) {
          push(ptr('/steps', i, 'title'), spec.steps[i]?.title);
          push(ptr('/steps', i, 'text'), spec.steps[i]?.text);
        }
      }
      break;
    case 'compare':
      push('/heading', spec.heading);
      for (const side of ['left', 'right']) {
        if (spec[side] && typeof spec[side] === 'object') {
          push(ptr('/', side, 'title'), spec[side].title);
          if (Array.isArray(spec[side].points)) {
            for (let i = 0; i < spec[side].points.length; i++) {
              push(ptr('/', side, 'points', i), spec[side].points[i]);
            }
          }
        }
      }
      break;
    case 'callout':
      push('/text', spec.text);
      push('/label', spec.label);
      push('/value', spec.value);
      break;
    case 'recap':
      push('/heading', spec.heading);
      if (Array.isArray(spec.points)) {
        for (let i = 0; i < spec.points.length; i++) {
          push(ptr('/points', i), spec.points[i]);
        }
      }
      push('/next', spec.next);
      break;
  }

  return fields;
}

function detectDisallowedMarkdown(text) {
  if (text.includes('```')) {
    return 'fenced code block (```)';
  }
  const backticks = (text.match(/`/g) || []).length;
  if (backticks % 2 !== 0) {
    return 'unclosed inline code backtick (`)';
  }

  // Strip valid `inline code` spans before checking other markdown constructs.
  const outsideCode = text.replace(/`[^`]+`/g, 'CODE');

  if (/^\s*#{1,6}\s+/.test(outsideCode)) {
    return 'heading (#)';
  }
  if (/^\s*>\s+/.test(outsideCode)) {
    return 'blockquote (>)';
  }
  if (/^\s*[-*+]\s+/.test(outsideCode)) {
    return 'list marker (-/*/+)';
  }
  if (/!?\[[^\]]+\]\([^)]+\)/.test(outsideCode)) {
    return 'markdown link or image ([...](...))';
  }
  if (/\*\*[^*\n]+\*\*|__[^_\n]+__/.test(outsideCode)) {
    return 'bold (**...** or __...__)';
  }
  if (/~~[^~\n]+~~/.test(outsideCode)) {
    return 'strikethrough (~~...~~)';
  }
  if (/(?:^|[\s(])\*[^\s*](?:[^*\n]*[^\s*])?\*(?=$|[\s.,!?;:)])/.test(outsideCode)) {
    return 'italic (*...*)';
  }
  if (/(?:^|[\s(])_[^\s_](?:[^_\n]*[^\s_])?_(?=$|[\s.,!?;:)])/.test(outsideCode)) {
    return 'italic (_..._)';
  }
  return null;
}

export function checkPathString(path, value, errors) {
  if (NEWLINE_RE.test(value)) {
    errors.push({
      code: 'text.newline',
      path,
      message: `Text at ${path} contains newline or line-separator characters.`,
      hint: 'Make this a single line with no line breaks.',
    });
  }

  const ctrl = findInvisibleOrBidiControl(value);
  if (ctrl) {
    errors.push({
      code: 'text.control-char',
      path,
      message: `Text at ${path} contains control or invisible format character (${ctrl.codePoint}).`,
      hint: 'Remove control, zero-width, and bidirectional formatting characters.',
    });
  }

  if (/^\s|\s$/.test(value)) {
    errors.push({
      code: 'text.whitespace',
      path,
      message: `Text at ${path} has leading or trailing whitespace.`,
      hint: 'Trim leading and trailing spaces.',
    });
  }
}

export function checkDisplayString(path, value, errors, warnings) {
  checkPathString(path, value, errors);

  const mdKind = detectDisallowedMarkdown(value);
  if (mdKind) {
    errors.push({
      code: 'text.markdown',
      path,
      message: `Display text at ${path} contains disallowed markdown: ${mdKind}.`,
      hint: 'Write plain prose; only `inline code` backticks are allowed.',
    });
  }

  if (/\p{Extended_Pictographic}/u.test(value)) {
    warnings.push({
      code: 'text.emoji',
      path,
      message: `Display text at ${path} contains emoji characters.`,
      hint: 'Prefer plain technical wording instead of emoji.',
    });
  }

  if (/(?:\.\.\.|…)$/.test(value.trimEnd())) {
    warnings.push({
      code: 'text.ellipsis',
      path,
      message: `Display text at ${path} ends with an ellipsis.`,
      hint: 'Finish the sentence or phrase cleanly instead of trailing off.',
    });
  }
}

export function validateText(spec) {
  const errors = [];
  const warnings = [];
  const fields = collectDisplayFields(spec);

  for (const { path, value, kind } of fields) {
    if (kind === 'path') {
      checkPathString(path, value, errors);
    } else {
      checkDisplayString(path, value, errors, warnings);
    }
  }

  if (spec.type === 'code' && typeof spec.snippet?.text === 'string') {
    const ctrl = findInvisibleOrBidiControl(spec.snippet.text, SNIPPET_CONTROL_RE);
    if (ctrl) {
      errors.push({
        code: 'text.control-char',
        path: '/snippet/text',
        message: `Snippet code at /snippet/text contains invisible or bidi format character (${ctrl.codePoint}).`,
        hint: 'Remove invisible, zero-width, and bidirectional control characters from snippet text.',
      });
    }
  }

  return { errors, warnings };
}

export function validateNote(text) {
  const errors = [];
  const warnings = [];

  if (typeof text !== 'string') {
    errors.push({
      code: 'note.invalid-type',
      path: '/note',
      message: `Note must be a string, got ${text === undefined ? 'undefined' : typeof text}.`,
      hint: 'Pass a single-line status string (0-80 characters).',
    });
    return { ok: false, errors, warnings };
  }

  if (text === '') {
    return { ok: true, errors, warnings };
  }

  const len = codePointLength(text);
  if (len > 80) {
    errors.push({
      code: 'note.too-long',
      path: '/note',
      message: `Note is ${len} characters (limit 80).`,
      hint: 'Shorten the note to 80 characters or fewer.',
    });
  }

  checkDisplayString('/note', text, errors, warnings);
  return { ok: errors.length === 0, errors, warnings };
}
