/**
 * Scene schema definitions, character/count limits, examples, and validator.
 * Single source of truth for the quality gate, `live-explainer schema`, and docs.
 */

export const SCENE_TYPES = Object.freeze([
  'title',
  'section',
  'bullets',
  'code',
  'filetree',
  'diagram',
  'steps',
  'compare',
  'callout',
  'recap',
]);

export const DIAGRAM_KINDS = Object.freeze([
  'module',
  'service',
  'store',
  'external',
  'actor',
  'file',
]);

export const COMPARE_SHOWS = Object.freeze(['left', 'right', 'both']);
export const DIAGRAM_DIRECTIONS = Object.freeze(['lr', 'tb']);

export const COMMON_LIMITS = Object.freeze({
  idPattern: '^[a-z0-9-]{1,40}$',
  beats: { min: 1, max: 8 },
  say: { minWords: 4, maxWords: 45, maxChars: 320 },
  durationMs: { min: 2500, max: 45000, warnBeatMax: 16000 },
  outlineChapters: { min: 1, max: 9 },
  noteMaxChars: 80,
  charCounting: 'Unicode code points',
});

export const TYPE_SCHEMAS = Object.freeze({
  title: {
    description: 'Opening title card for the film.',
    limits: {
      title: { required: true, maxChars: 60 },
      subtitle: { required: false, maxChars: 110 },
      kicker: { required: false, maxChars: 40 },
      beats: { min: 1, max: 2 },
    },
    fields: {
      title: 'string (1..60 chars, required)',
      subtitle: 'string (1..110 chars, optional)',
      kicker: 'string (1..40 chars, optional)',
    },
    beats: '1-2 beats: [{ say }]',
    example: {
      id: 's01-title',
      chapter: 'ch1',
      type: 'title',
      kicker: 'Codebase Walkthrough',
      title: 'How TinyURL routes short links',
      subtitle: 'Inside a zero-dependency Node HTTP service in five files',
      beats: [
        { say: 'This walkthrough traces how a tiny Node service creates and resolves short links.' },
        { say: 'We will follow one request from the HTTP server down to the file store.' },
      ],
    },
  },
  section: {
    description: 'Chapter divider card; heading comes from the outline title of chapter.',
    limits: {
      number: { required: false, maxChars: 16, type: 'string|integer' },
      summary: { required: false, maxChars: 140 },
      beats: { min: 1, max: 1 },
    },
    fields: {
      number: 'string (1..16 chars) or integer (0..999), optional',
      summary: 'string (1..140 chars, optional)',
    },
    beats: '1 beat: [{ say }]',
    example: {
      id: 's02-ch2',
      chapter: 'ch2',
      type: 'section',
      number: '02',
      summary: 'Following an incoming HTTP request through routing, storage, and redirects.',
      beats: [
        { say: 'In chapter two, we trace how incoming requests move from the socket to storage.' },
      ],
    },
  },
  bullets: {
    description: 'Heading with 2-5 concise bullet points revealed one per beat.',
    limits: {
      heading: { required: true, maxChars: 60 },
      items: { min: 2, max: 5, textMaxChars: 90, detailMaxChars: 120 },
      beats: { rule: 'items.length or items.length + 1 (intro beat)' },
    },
    fields: {
      heading: 'string (1..60 chars, required)',
      items: 'array[2..5] of { text: string (1..90), detail?: string (1..120) }',
    },
    beats: 'items.length or items.length + 1 beats: [{ say }]',
    example: {
      id: 's03-goals',
      chapter: 'ch1',
      type: 'bullets',
      heading: 'Design constraints of the service',
      items: [
        { text: 'Zero external packages', detail: 'Uses only built-in Node HTTP, crypto, and filesystem modules.' },
        { text: 'Append-only JSON log', detail: 'Every new short link is flushed to disk immediately.' },
        { text: 'In-memory index', detail: 'Lookups stay O(1) without touching the disk on redirects.' },
      ],
      beats: [
        { say: 'Three deliberate constraints shape every file in this codebase.' },
        { say: 'First, it runs with zero npm dependencies using only Node built-in modules.' },
        { say: 'Second, writes append to a JSON lines log so links survive restarts.' },
        { say: 'Third, an in-memory map serves redirects without reading disk on every hit.' },
      ],
    },
  },
  code: {
    description: 'Syntax-highlighted code from a real file (`source`) or illustrative `snippet`.',
    limits: {
      title: { required: false, maxChars: 70 },
      maxLines: 24,
      maxColumns: 92,
      tabWidth: 2,
      languageMaxChars: 30,
      noteMaxChars: 80,
      beats: { min: 1, max: 8 },
    },
    fields: {
      title: 'string (1..70 chars, optional; defaults to file:start-end)',
      source: '{ file: string, start: int >= 1, end: int >= start } (mutually exclusive with snippet)',
      snippet: '{ language: string (1..30), text: string } (mutually exclusive with source)',
    },
    beats: '1-8 beats: [{ say, focus: [startLine, endLine] | "all", note?: string (1..80) }]',
    example: {
      id: 's04-hash',
      chapter: 'ch2',
      type: 'code',
      title: 'Deterministic short code helper',
      snippet: {
        language: 'javascript',
        text: 'function makeCode(url, attempt = 0) {\n  const input = attempt === 0 ? url : `${url}#${attempt}`;\n  return crypto.createHash("sha256").update(input).digest("base64url").slice(0, 7);\n}',
      },
      beats: [
        {
          say: 'Short codes come from hashing the target URL with SHA-256 and taking seven characters.',
          focus: [1, 3],
          note: 'Appends attempt counter on collision',
        },
        {
          say: 'Encoding the digest as base64url avoids slashes and plus signs in URLs.',
          focus: [3, 3],
        },
      ],
    },
  },
  filetree: {
    description: 'Directory and file map grounded against paths under the project root.',
    limits: {
      label: { required: true, maxChars: 40 },
      entries: { min: 2, max: 14, pathMaxChars: 200, noteMaxChars: 60 },
      beats: { min: 1, max: 8 },
    },
    fields: {
      label: 'string (1..40 chars, required)',
      entries: 'array[2..14] of { path: string (must exist under root), note?: string (1..60) }',
    },
    beats: '1-8 beats: [{ say, focus: string[] | "all" }]',
    example: {
      id: 's05-tree',
      chapter: 'ch1',
      type: 'filetree',
      label: 'src/',
      entries: [
        { path: 'src/server.mjs', note: 'HTTP entry point and lifecycle' },
        { path: 'src/router.mjs', note: 'Matches POST /shorten and GET /:code' },
        { path: 'src/store.mjs', note: 'In-memory map plus append log' },
      ],
      beats: [
        { say: 'The entire service lives in three small modules under the source directory.', focus: 'all' },
        { say: 'The server and router parse requests and dispatch them to the store.', focus: ['src/server.mjs', 'src/router.mjs'] },
      ],
    },
  },
  diagram: {
    description: 'Layered node-and-edge architecture diagram revealed step by step.',
    limits: {
      heading: { required: false, maxChars: 60 },
      direction: DIAGRAM_DIRECTIONS,
      nodes: { min: 2, max: 9, idMaxChars: 40, labelMaxChars: 28, sublabelMaxChars: 40, kinds: DIAGRAM_KINDS },
      edges: { min: 0, max: 12, labelMaxChars: 24 },
      beats: { min: 1, max: 8, rule: 'Every node is revealed by exactly one beat' },
    },
    fields: {
      heading: 'string (1..60 chars, optional)',
      direction: '"lr" | "tb" (required)',
      nodes: 'array[2..9] of { id, label (<=28), sublabel? (<=40), kind?, file? }',
      edges: 'array[0..12] of { from, to, label? (<=24) }',
    },
    beats: '1-8 beats: [{ say, reveal: nodeId[], focus?: nodeId[] }]',
    example: {
      id: 's06-arch',
      chapter: 'ch2',
      type: 'diagram',
      heading: 'Request flow through the service',
      direction: 'lr',
      nodes: [
        { id: 'client', label: 'HTTP Client', kind: 'actor' },
        { id: 'router', label: 'Router', sublabel: 'Parse & validate', kind: 'module' },
        { id: 'store', label: 'Link Store', sublabel: 'Map + JSONL', kind: 'store' },
      ],
      edges: [
        { from: 'client', to: 'router', label: 'GET /abc1234' },
        { from: 'router', to: 'store', label: 'lookup(code)' },
      ],
      beats: [
        { say: 'An HTTP client sends a short code request to the router.', reveal: ['client', 'router'], focus: ['router'] },
        { say: 'The router looks up the target URL in the link store.', reveal: ['store'], focus: ['store'] },
      ],
    },
  },
  steps: {
    description: 'Sequential numbered process with 2-6 steps.',
    limits: {
      heading: { required: true, maxChars: 60 },
      steps: { min: 2, max: 6, titleMaxChars: 40, textMaxChars: 110 },
      beats: { rule: 'steps.length or steps.length + 1 (intro beat)' },
    },
    fields: {
      heading: 'string (1..60 chars, required)',
      steps: 'array[2..6] of { title: string (1..40), text: string (1..110) }',
    },
    beats: 'steps.length or steps.length + 1 beats: [{ say }]',
    example: {
      id: 's07-shorten-flow',
      chapter: 'ch2',
      type: 'steps',
      heading: 'How a new link is stored',
      steps: [
        { title: 'Validate URL', text: 'Reject anything without an HTTP or HTTPS scheme.' },
        { title: 'Hash and probe', text: 'Compute a 7-char digest and increment on collision.' },
        { title: 'Append to log', text: 'Write the record to disk before answering 201 Created.' },
      ],
      beats: [
        { say: 'Creating a short link follows three synchronous steps.' },
        { say: 'First, the handler checks that the target uses HTTP or HTTPS.' },
        { say: 'Next, it hashes the URL and probes if another URL already took that code.' },
        { say: 'Finally, it appends the entry to the log file before returning the response.' },
      ],
    },
  },
  compare: {
    description: 'Side-by-side comparison of two concepts, paths, or tradeoffs.',
    limits: {
      heading: { required: true, maxChars: 60 },
      sideTitleMaxChars: 30,
      pointsPerSide: { min: 1, max: 4, maxChars: 70 },
      shows: COMPARE_SHOWS,
      beats: { min: 1, max: 8, rule: 'Both left and right must be shown by the end' },
    },
    fields: {
      heading: 'string (1..60 chars, required)',
      left: '{ title: string (1..30), points: array[1..4] of string (1..70) }',
      right: '{ title: string (1..30), points: array[1..4] of string (1..70) }',
    },
    beats: '1-8 beats: [{ say, show: "left" | "right" | "both" }]',
    example: {
      id: 's08-compare',
      chapter: 'ch3',
      type: 'compare',
      heading: 'Read path versus write path',
      left: {
        title: 'GET redirect',
        points: ['Reads in-memory Map only', 'Increments hit counter in RAM', 'Returns 302 Location header'],
      },
      right: {
        title: 'POST shorten',
        points: ['Validates URL and body size', 'Appends JSON line to disk', 'Returns 201 with short URL'],
      },
      beats: [
        { say: 'Redirects stay entirely in memory so lookups are fast.', show: 'left' },
        { say: 'Writes pay the disk append cost once when creating a link.', show: 'right' },
        { say: 'Keeping those two paths separate keeps the storage layer simple.', show: 'both' },
      ],
    },
  },
  callout: {
    description: 'Single bold takeaway or metric.',
    limits: {
      text: { required: true, maxChars: 140 },
      label: { required: false, maxChars: 50 },
      value: { required: false, maxChars: 8 },
      beats: { min: 1, max: 2 },
    },
    fields: {
      text: 'string (1..140 chars, required)',
      label: 'string (1..50 chars, optional)',
      value: 'string (1..8 chars, optional)',
    },
    beats: '1-2 beats: [{ say }]',
    example: {
      id: 's09-callout',
      chapter: 'ch3',
      type: 'callout',
      value: '1 MB',
      label: 'Default request body limit',
      text: 'Oversized JSON payloads are rejected early before parsing.',
      beats: [
        { say: 'Payloads larger than one megabyte are aborted immediately while reading the request stream.' },
      ],
    },
  },
  recap: {
    description: 'Closing summary of 2-4 key takeaways and an optional next step.',
    limits: {
      heading: { required: true, maxChars: 60 },
      points: { min: 2, max: 4, maxChars: 80 },
      next: { required: false, maxChars: 90 },
      beats: { rule: 'points.length or points.length + 1 (intro beat)' },
    },
    fields: {
      heading: 'string (1..60 chars, required)',
      points: 'array[2..4] of string (1..80 chars)',
      next: 'string (1..90 chars, optional)',
    },
    beats: 'points.length or points.length + 1 beats: [{ say }]',
    example: {
      id: 's10-recap',
      chapter: 'ch3',
      type: 'recap',
      heading: 'What to remember',
      points: [
        'One HTTP server routes both link creation and redirects.',
        'Deterministic hashes keep repeated URLs idempotent.',
        'An append-only log rebuilds the in-memory map on boot.',
      ],
      next: 'Run the test suite to watch collision handling and restarts in action.',
      beats: [
        { say: 'Here are the three key ideas behind this service.' },
        { say: 'One small router dispatches both link creation and redirects.' },
        { say: 'Deterministic hashes avoid duplicate short codes for the same URL.' },
        { say: 'An append-only JSONL log restores state cleanly whenever the server starts.' },
      ],
    },
  },
});

export const EXAMPLES = Object.freeze(
  Object.fromEntries(SCENE_TYPES.map((t) => [t, TYPE_SCHEMAS[t].example])),
);

export function codePointLength(str) {
  let count = 0;
  for (const _ of str) count++;
  return count;
}

export function wordCount(str) {
  const trimmed = str.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
}

export function splitLines(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized === '') return [];
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
}

export function expandTabs(line, tabWidth = 2) {
  return line.replace(/\t/g, ' '.repeat(tabWidth));
}

export function ptr(...parts) {
  const clean = [];
  for (const part of parts) {
    if (part === '' || part === '/') continue;
    const raw = String(part);
    if (raw.startsWith('/')) {
      for (const seg of raw.slice(1).split('/')) {
        if (seg !== '') clean.push(seg);
      }
    } else {
      clean.push(raw.replace(/~/g, '~0').replace(/\//g, '~1'));
    }
  }
  return clean.length === 0 ? '/' : `/${clean.join('/')}`;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function err(code, path, message, hint) {
  return { code, path, message, hint };
}

function checkAllowedKeys(obj, allowed, basePath, errors) {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      errors.push(
        err(
          'schema.unknown-field',
          ptr(basePath, key),
          `Unknown field "${key}" is not allowed here.`,
          `Remove "${key}" or check the allowed fields: ${allowed.join(', ')}.`,
        ),
      );
    }
  }
}

function checkString(val, { path, min = 1, max, label }, errors) {
  if (val === undefined) {
    errors.push(
      err('schema.missing-field', path, `Missing required field ${label}.`, `Provide a string for ${label}.`),
    );
    return false;
  }
  if (typeof val !== 'string') {
    errors.push(
      err('schema.invalid-type', path, `${label} must be a string, got ${typeof val}.`, `Pass a string for ${label}.`),
    );
    return false;
  }
  const len = codePointLength(val);
  if (len < min) {
    errors.push(
      err(
        'schema.too-short',
        path,
        `${label} is ${len} characters, minimum is ${min}.`,
        `Provide non-empty text for ${label}.`,
      ),
    );
    return false;
  }
  if (max !== undefined && len > max) {
    errors.push(
      err(
        'schema.too-long',
        path,
        `${label} is ${len} characters, maximum is ${max}.`,
        `Shorten ${label} to at most ${max} characters.`,
      ),
    );
    return false;
  }
  return true;
}

function checkOptionalString(val, opts, errors) {
  if (val === undefined) return true;
  return checkString(val, opts, errors);
}

function checkArray(val, { path, min, max, label }, errors) {
  if (val === undefined) {
    errors.push(
      err('schema.missing-field', path, `Missing required array ${label}.`, `Provide an array for ${label}.`),
    );
    return false;
  }
  if (!Array.isArray(val)) {
    errors.push(
      err('schema.invalid-type', path, `${label} must be an array.`, `Provide an array for ${label}.`),
    );
    return false;
  }
  if (min !== undefined && val.length < min) {
    errors.push(
      err(
        'schema.too-short',
        path,
        `${label} has ${val.length} items, minimum is ${min}.`,
        `Add at least ${min - val.length} more item(s) to ${label}.`,
      ),
    );
    return false;
  }
  if (max !== undefined && val.length > max) {
    errors.push(
      err(
        'schema.too-long',
        path,
        `${label} has ${val.length} items, maximum is ${max}.`,
        `Reduce ${label} to at most ${max} items (or split into two scenes).`,
      ),
    );
    return false;
  }
  return true;
}

function checkEnum(val, allowed, path, label, errors, required = true) {
  if (val === undefined) {
    if (required) {
      errors.push(
        err('schema.missing-field', path, `Missing required field ${label}.`, `Set ${label} to one of: ${allowed.join(', ')}.`),
      );
      return false;
    }
    return true;
  }
  if (typeof val !== 'string' || !allowed.includes(val)) {
    errors.push(
      err(
        'schema.invalid-enum',
        path,
        `${label} has invalid value ${JSON.stringify(val)}; expected one of ${allowed.join(', ')}.`,
        `Use one of: ${allowed.join(', ')}.`,
      ),
    );
    return false;
  }
  return true;
}

function checkBeatSay(beat, beatPath, errors) {
  const sayPath = ptr(beatPath, 'say');
  if (!checkString(beat.say, { path: sayPath, min: 1, max: COMMON_LIMITS.say.maxChars, label: 'beat say' }, errors)) {
    return;
  }
  const words = wordCount(beat.say);
  if (words < COMMON_LIMITS.say.minWords || words > COMMON_LIMITS.say.maxWords) {
    errors.push(
      err(
        'schema.word-count',
        sayPath,
        `beat say has ${words} words, must be ${COMMON_LIMITS.say.minWords}-${COMMON_LIMITS.say.maxWords} words.`,
        words < COMMON_LIMITS.say.minWords
          ? `Expand narration to at least ${COMMON_LIMITS.say.minWords} spoken words.`
          : `Trim narration to at most ${COMMON_LIMITS.say.maxWords} spoken words.`,
      ),
    );
  }
}

function checkItemMatchedBeats(beatsLen, count, countLabel, errors) {
  if (beatsLen !== count && beatsLen !== count + 1) {
    errors.push(
      err(
        'schema.beat-count',
        '/beats',
        `Expected ${count} or ${count + 1} beats (matching ${count} ${countLabel}, plus optional intro beat), got ${beatsLen}.`,
        `Provide one beat per item in order, with at most one introductory first beat.`,
      ),
    );
  }
}

function checkCommonBeats(spec, { min = COMMON_LIMITS.beats.min, max = COMMON_LIMITS.beats.max, allowedKeys }, errors) {
  if (!checkArray(spec.beats, { path: '/beats', min, max, label: 'beats' }, errors)) {
    return false;
  }
  for (let i = 0; i < spec.beats.length; i++) {
    const beat = spec.beats[i];
    const beatPath = ptr('/beats', i);
    if (!isPlainObject(beat)) {
      errors.push(
        err('schema.invalid-type', beatPath, `Beat ${i} must be an object.`, `Replace beat ${i} with { say: "..." }.`),
      );
      continue;
    }
    checkAllowedKeys(beat, allowedKeys, beatPath, errors);
    checkBeatSay(beat, beatPath, errors);
  }
  return true;
}

function checkCodeLines(lines, path, errors) {
  if (lines.length === 0) {
    errors.push(
      err('schema.too-short', path, 'Code text has 0 lines.', 'Provide 1 to 24 lines of code.'),
    );
    return;
  }
  if (lines.length > 24) {
    errors.push(
      err('schema.range', path, `Code has ${lines.length} lines, maximum is 24.`, 'Keep code blocks to at most 24 lines.'),
    );
  }
  for (let i = 0; i < lines.length; i++) {
    const cols = codePointLength(expandTabs(lines[i], 2));
    if (cols > 92) {
      errors.push(
        err(
          'schema.too-long',
          path,
          `Code line ${i + 1} is ${cols} columns wide (after tabs=2 spaces), maximum is 92.`,
          `Wrap or shorten line ${i + 1} so no line exceeds 92 columns.`,
        ),
      );
      break;
    }
  }
}

const TYPE_VALIDATORS = {
  title(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'title', 'subtitle', 'kicker'], '/', errors);
    checkString(spec.title, { path: '/title', min: 1, max: 60, label: 'title' }, errors);
    checkOptionalString(spec.subtitle, { path: '/subtitle', min: 1, max: 110, label: 'subtitle' }, errors);
    checkOptionalString(spec.kicker, { path: '/kicker', min: 1, max: 40, label: 'kicker' }, errors);
    checkCommonBeats(spec, { min: 1, max: 2, allowedKeys: ['say'] }, errors);
  },

  section(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'number', 'summary'], '/', errors);
    if (spec.number !== undefined) {
      if (typeof spec.number === 'number') {
        if (!Number.isInteger(spec.number) || spec.number < 0 || spec.number > 999) {
          errors.push(
            err('schema.range', '/number', `Section number ${spec.number} must be an integer 0..999.`, 'Use an integer 0..999 or a short string like "01".'),
          );
        }
      } else if (typeof spec.number === 'string') {
        checkString(spec.number, { path: '/number', min: 1, max: 16, label: 'number' }, errors);
      } else {
        errors.push(
          err('schema.invalid-type', '/number', `Section number must be a string or integer, got ${typeof spec.number}.`, 'Use a string like "02" or an integer like 2.'),
        );
      }
    }
    checkOptionalString(spec.summary, { path: '/summary', min: 1, max: 140, label: 'summary' }, errors);
    checkCommonBeats(spec, { min: 1, max: 1, allowedKeys: ['say'] }, errors);
  },

  bullets(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'heading', 'items'], '/', errors);
    checkString(spec.heading, { path: '/heading', min: 1, max: 60, label: 'heading' }, errors);
    const itemsOk = checkArray(spec.items, { path: '/items', min: 2, max: 5, label: 'items' }, errors);
    if (itemsOk) {
      for (let i = 0; i < spec.items.length; i++) {
        const item = spec.items[i];
        const p = ptr('/items', i);
        if (!isPlainObject(item)) {
          errors.push(err('schema.invalid-type', p, `Bullet item ${i} must be an object.`, 'Use { text, detail? }.'));
          continue;
        }
        checkAllowedKeys(item, ['text', 'detail'], p, errors);
        checkString(item.text, { path: ptr(p, 'text'), min: 1, max: 90, label: `items[${i}].text` }, errors);
        checkOptionalString(item.detail, { path: ptr(p, 'detail'), min: 1, max: 120, label: `items[${i}].detail` }, errors);
      }
    }
    const beatsOk = checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say'] }, errors);
    if (itemsOk && beatsOk) {
      checkItemMatchedBeats(spec.beats.length, spec.items.length, 'bullet items', errors);
    }
  },

  code(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'title', 'source', 'snippet'], '/', errors);
    checkOptionalString(spec.title, { path: '/title', min: 1, max: 70, label: 'title' }, errors);

    const hasSource = spec.source !== undefined;
    const hasSnippet = spec.snippet !== undefined;
    let rangeMin = null;
    let rangeMax = null;

    if (hasSource && hasSnippet) {
      errors.push(
        err(
          'schema.invalid-object',
          '/',
          'Code scene cannot define both "source" and "snippet".',
          'Use "source" for real repository lines or "snippet" for illustrative code, not both.',
        ),
      );
    } else if (!hasSource && !hasSnippet) {
      errors.push(
        err(
          'schema.missing-field',
          '/',
          'Code scene requires either "source" or "snippet".',
          'Provide "source": { file, start, end } or "snippet": { language, text }.',
        ),
      );
    } else if (hasSource) {
      if (!isPlainObject(spec.source)) {
        errors.push(err('schema.invalid-type', '/source', '"source" must be an object.', 'Provide { file, start, end }.'));
      } else {
        checkAllowedKeys(spec.source, ['file', 'start', 'end'], '/source', errors);
        checkString(spec.source.file, { path: '/source/file', min: 1, max: 300, label: 'source.file' }, errors);
        const startOk = Number.isInteger(spec.source.start) && spec.source.start >= 1;
        if (!startOk) {
          errors.push(
            err('schema.range', '/source/start', `source.start must be an integer >= 1, got ${JSON.stringify(spec.source.start)}.`, 'Set source.start to a 1-based line number.'),
          );
        }
        const endOk = Number.isInteger(spec.source.end) && spec.source.end >= 1;
        if (!endOk) {
          errors.push(
            err('schema.range', '/source/end', `source.end must be an integer >= 1, got ${JSON.stringify(spec.source.end)}.`, 'Set source.end to a 1-based line number >= source.start.'),
          );
        }
        if (startOk && endOk) {
          if (spec.source.end < spec.source.start) {
            errors.push(
              err('schema.range', '/source/end', `source.end (${spec.source.end}) is less than source.start (${spec.source.start}).`, 'Ensure source.start <= source.end.'),
            );
          } else {
            const count = spec.source.end - spec.source.start + 1;
            if (count > 24) {
              errors.push(
                err('schema.range', '/source/end', `source line range is ${count} lines, maximum is 24.`, 'Narrow start..end to at most 24 lines or split across two code scenes.'),
              );
            }
            rangeMin = spec.source.start;
            rangeMax = spec.source.end;
          }
        }
      }
    } else if (hasSnippet) {
      if (!isPlainObject(spec.snippet)) {
        errors.push(err('schema.invalid-type', '/snippet', '"snippet" must be an object.', 'Provide { language, text }.'));
      } else {
        checkAllowedKeys(spec.snippet, ['language', 'text'], '/snippet', errors);
        checkString(spec.snippet.language, { path: '/snippet/language', min: 1, max: 30, label: 'snippet.language' }, errors);
        if (checkString(spec.snippet.text, { path: '/snippet/text', min: 1, label: 'snippet.text' }, errors)) {
          if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(spec.snippet.text)) {
            errors.push(
              err('schema.control-char', '/snippet/text', 'snippet.text contains control characters.', 'Remove non-printable control characters from snippet.text.'),
            );
          }
          const lines = splitLines(spec.snippet.text);
          checkCodeLines(lines, '/snippet/text', errors);
          rangeMin = 1;
          rangeMax = lines.length;
        }
      }
    }

    if (checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say', 'focus', 'note'] }, errors)) {
      for (let i = 0; i < spec.beats.length; i++) {
        const beat = spec.beats[i];
        if (!isPlainObject(beat)) continue;
        const beatPath = ptr('/beats', i);
        checkOptionalString(beat.note, { path: ptr(beatPath, 'note'), min: 1, max: 80, label: `beats[${i}].note` }, errors);
        const focusPath = ptr(beatPath, 'focus');
        if (beat.focus === undefined) {
          errors.push(
            err('schema.missing-field', focusPath, `Missing required focus on beat ${i}.`, 'Set focus to [startLine, endLine] or "all".'),
          );
        } else if (beat.focus !== 'all') {
          if (
            !Array.isArray(beat.focus) ||
            beat.focus.length !== 2 ||
            !Number.isInteger(beat.focus[0]) ||
            !Number.isInteger(beat.focus[1])
          ) {
            errors.push(
              err('schema.invalid-type', focusPath, `beats[${i}].focus must be [startLine, endLine] or "all".`, 'Provide two integer line numbers or "all".'),
            );
          } else if (beat.focus[0] > beat.focus[1]) {
            errors.push(
              err('schema.range', focusPath, `beats[${i}].focus start (${beat.focus[0]}) exceeds end (${beat.focus[1]}).`, 'Ensure focus[0] <= focus[1].'),
            );
          } else if (rangeMin !== null && (beat.focus[0] < rangeMin || beat.focus[1] > rangeMax)) {
            errors.push(
              err(
                'schema.invalid-ref',
                focusPath,
                `beats[${i}].focus [${beat.focus[0]}, ${beat.focus[1]}] is outside displayed lines [${rangeMin}, ${rangeMax}].`,
                `Choose line numbers within [${rangeMin}, ${rangeMax}] or use "all".`,
              ),
            );
          }
        }
      }
    }
  },

  filetree(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'label', 'entries'], '/', errors);
    checkString(spec.label, { path: '/label', min: 1, max: 40, label: 'label' }, errors);
    const entriesOk = checkArray(spec.entries, { path: '/entries', min: 2, max: 14, label: 'entries' }, errors);
    const entryPaths = new Set();
    if (entriesOk) {
      for (let i = 0; i < spec.entries.length; i++) {
        const entry = spec.entries[i];
        const p = ptr('/entries', i);
        if (!isPlainObject(entry)) {
          errors.push(err('schema.invalid-type', p, `Entry ${i} must be an object.`, 'Use { path, note? }.'));
          continue;
        }
        checkAllowedKeys(entry, ['path', 'note'], p, errors);
        if (checkString(entry.path, { path: ptr(p, 'path'), min: 1, max: 200, label: `entries[${i}].path` }, errors)) {
          if (entryPaths.has(entry.path)) {
            errors.push(
              err('schema.duplicate-value', ptr(p, 'path'), `Duplicate filetree entry path "${entry.path}".`, 'List each file or directory path at most once.'),
            );
          }
          entryPaths.add(entry.path);
        }
        checkOptionalString(entry.note, { path: ptr(p, 'note'), min: 1, max: 60, label: `entries[${i}].note` }, errors);
      }
    }
    if (checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say', 'focus'] }, errors)) {
      for (let i = 0; i < spec.beats.length; i++) {
        const beat = spec.beats[i];
        if (!isPlainObject(beat)) continue;
        const focusPath = ptr('/beats', i, 'focus');
        if (beat.focus === undefined) {
          errors.push(
            err('schema.missing-field', focusPath, `Missing required focus on beat ${i}.`, 'Set focus to an array of entry paths or "all".'),
          );
        } else if (beat.focus !== 'all') {
          if (!Array.isArray(beat.focus) || beat.focus.length === 0) {
            errors.push(
              err('schema.invalid-type', focusPath, `beats[${i}].focus must be a non-empty array of entry paths or "all".`, 'Provide at least one path from entries, or "all".'),
            );
          } else {
            for (let j = 0; j < beat.focus.length; j++) {
              const target = beat.focus[j];
              if (typeof target !== 'string') {
                errors.push(err('schema.invalid-type', ptr(focusPath, j), 'Focus entry must be a string path.', 'Use a path string matching entries[].path.'));
              } else if (entriesOk && !entryPaths.has(target)) {
                errors.push(
                  err(
                    'schema.invalid-ref',
                    ptr(focusPath, j),
                    `Focus target "${target}" does not exist in entries.`,
                    'Every path in focus must match an entry in spec.entries.',
                  ),
                );
              }
            }
          }
        }
      }
    }
  },

  diagram(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'heading', 'direction', 'nodes', 'edges'], '/', errors);
    checkOptionalString(spec.heading, { path: '/heading', min: 1, max: 60, label: 'heading' }, errors);
    checkEnum(spec.direction, DIAGRAM_DIRECTIONS, '/direction', 'direction', errors, true);

    const nodesOk = checkArray(spec.nodes, { path: '/nodes', min: 2, max: 9, label: 'nodes' }, errors);
    const nodeIds = new Set();
    if (nodesOk) {
      for (let i = 0; i < spec.nodes.length; i++) {
        const node = spec.nodes[i];
        const p = ptr('/nodes', i);
        if (!isPlainObject(node)) {
          errors.push(err('schema.invalid-type', p, `Node ${i} must be an object.`, 'Use { id, label, sublabel?, kind?, file? }.'));
          continue;
        }
        checkAllowedKeys(node, ['id', 'label', 'sublabel', 'kind', 'file'], p, errors);
        if (checkString(node.id, { path: ptr(p, 'id'), min: 1, max: 40, label: `nodes[${i}].id` }, errors)) {
          if (nodeIds.has(node.id)) {
            errors.push(
              err('schema.duplicate-value', ptr(p, 'id'), `Duplicate diagram node id "${node.id}".`, 'Give every diagram node a unique id.'),
            );
          }
          nodeIds.add(node.id);
        }
        checkString(node.label, { path: ptr(p, 'label'), min: 1, max: 28, label: `nodes[${i}].label` }, errors);
        checkOptionalString(node.sublabel, { path: ptr(p, 'sublabel'), min: 1, max: 40, label: `nodes[${i}].sublabel` }, errors);
        checkEnum(node.kind, DIAGRAM_KINDS, ptr(p, 'kind'), `nodes[${i}].kind`, errors, false);
        checkOptionalString(node.file, { path: ptr(p, 'file'), min: 1, max: 200, label: `nodes[${i}].file` }, errors);
      }
    }

    if (checkArray(spec.edges, { path: '/edges', min: 0, max: 12, label: 'edges' }, errors)) {
      for (let i = 0; i < spec.edges.length; i++) {
        const edge = spec.edges[i];
        const p = ptr('/edges', i);
        if (!isPlainObject(edge)) {
          errors.push(err('schema.invalid-type', p, `Edge ${i} must be an object.`, 'Use { from, to, label? }.'));
          continue;
        }
        checkAllowedKeys(edge, ['from', 'to', 'label'], p, errors);
        if (checkString(edge.from, { path: ptr(p, 'from'), min: 1, max: 40, label: `edges[${i}].from` }, errors)) {
          if (nodesOk && !nodeIds.has(edge.from)) {
            errors.push(
              err('schema.invalid-ref', ptr(p, 'from'), `Edge from "${edge.from}" does not match any node id.`, 'Use one of the declared node ids.'),
            );
          }
        }
        if (checkString(edge.to, { path: ptr(p, 'to'), min: 1, max: 40, label: `edges[${i}].to` }, errors)) {
          if (nodesOk && !nodeIds.has(edge.to)) {
            errors.push(
              err('schema.invalid-ref', ptr(p, 'to'), `Edge to "${edge.to}" does not match any node id.`, 'Use one of the declared node ids.'),
            );
          }
        }
        checkOptionalString(edge.label, { path: ptr(p, 'label'), min: 1, max: 24, label: `edges[${i}].label` }, errors);
      }
    }

    if (checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say', 'reveal', 'focus'] }, errors)) {
      const revealed = new Set();
      for (let i = 0; i < spec.beats.length; i++) {
        const beat = spec.beats[i];
        if (!isPlainObject(beat)) continue;
        const beatPath = ptr('/beats', i);
        const revealPath = ptr(beatPath, 'reveal');
        if (!Array.isArray(beat.reveal)) {
          errors.push(
            err('schema.missing-field', revealPath, `beats[${i}].reveal must be an array of node ids.`, 'List node ids revealed in this beat (or [] if all are already visible).'),
          );
        } else {
          for (let j = 0; j < beat.reveal.length; j++) {
            const nid = beat.reveal[j];
            const itemPath = ptr(revealPath, j);
            if (typeof nid !== 'string') {
              errors.push(err('schema.invalid-type', itemPath, 'Reveal target must be a string node id.', 'Use a node id string.'));
              continue;
            }
            if (nodesOk && !nodeIds.has(nid)) {
              errors.push(err('schema.invalid-ref', itemPath, `Reveal target "${nid}" does not match any node id.`, 'Reference an id from spec.nodes.'));
              continue;
            }
            if (revealed.has(nid)) {
              errors.push(
                err('schema.duplicate-value', itemPath, `Node "${nid}" is revealed more than once.`, 'Each node must be revealed by exactly one beat.'),
              );
              continue;
            }
            revealed.add(nid);
          }
        }

        if (beat.focus !== undefined) {
          const focusPath = ptr(beatPath, 'focus');
          if (!Array.isArray(beat.focus)) {
            errors.push(err('schema.invalid-type', focusPath, `beats[${i}].focus must be an array of node ids.`, 'Provide an array of node ids.'));
          } else {
            for (let j = 0; j < beat.focus.length; j++) {
              const nid = beat.focus[j];
              const itemPath = ptr(focusPath, j);
              if (typeof nid !== 'string') {
                errors.push(err('schema.invalid-type', itemPath, 'Focus target must be a string node id.', 'Use a node id string.'));
              } else if (nodesOk && !nodeIds.has(nid)) {
                errors.push(err('schema.invalid-ref', itemPath, `Focus target "${nid}" does not match any node id.`, 'Reference an id from spec.nodes.'));
              } else if (nodesOk && !revealed.has(nid)) {
                errors.push(
                  err('schema.invalid-ref', itemPath, `Focus target "${nid}" has not been revealed yet by beat ${i}.`, 'Reveal the node in this beat or an earlier beat before focusing it.'),
                );
              }
            }
          }
        }
      }

      if (nodesOk) {
        const missing = [...nodeIds].filter((id) => !revealed.has(id));
        if (missing.length > 0) {
          errors.push(
            err(
              'schema.missing-coverage',
              '/beats',
              `Diagram node(s) never revealed across beats: ${missing.join(', ')}.`,
              'Include every node id in exactly one beat\'s "reveal" array.',
            ),
          );
        }
      }
    }
  },

  steps(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'heading', 'steps'], '/', errors);
    checkString(spec.heading, { path: '/heading', min: 1, max: 60, label: 'heading' }, errors);
    const stepsOk = checkArray(spec.steps, { path: '/steps', min: 2, max: 6, label: 'steps' }, errors);
    if (stepsOk) {
      for (let i = 0; i < spec.steps.length; i++) {
        const step = spec.steps[i];
        const p = ptr('/steps', i);
        if (!isPlainObject(step)) {
          errors.push(err('schema.invalid-type', p, `Step ${i} must be an object.`, 'Use { title, text }.'));
          continue;
        }
        checkAllowedKeys(step, ['title', 'text'], p, errors);
        checkString(step.title, { path: ptr(p, 'title'), min: 1, max: 40, label: `steps[${i}].title` }, errors);
        checkString(step.text, { path: ptr(p, 'text'), min: 1, max: 110, label: `steps[${i}].text` }, errors);
      }
    }
    const beatsOk = checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say'] }, errors);
    if (stepsOk && beatsOk) {
      checkItemMatchedBeats(spec.beats.length, spec.steps.length, 'steps', errors);
    }
  },

  compare(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'heading', 'left', 'right'], '/', errors);
    checkString(spec.heading, { path: '/heading', min: 1, max: 60, label: 'heading' }, errors);
    for (const side of ['left', 'right']) {
      const sidePath = ptr('/', side);
      const sideObj = spec[side];
      if (!isPlainObject(sideObj)) {
        errors.push(
          err(
            sideObj === undefined ? 'schema.missing-field' : 'schema.invalid-type',
            sidePath,
            `Compare "${side}" must be an object { title, points }.`,
            `Provide ${side}: { title, points }.`,
          ),
        );
        continue;
      }
      checkAllowedKeys(sideObj, ['title', 'points'], sidePath, errors);
      checkString(sideObj.title, { path: ptr(sidePath, 'title'), min: 1, max: 30, label: `${side}.title` }, errors);
      if (checkArray(sideObj.points, { path: ptr(sidePath, 'points'), min: 1, max: 4, label: `${side}.points` }, errors)) {
        for (let i = 0; i < sideObj.points.length; i++) {
          checkString(sideObj.points[i], { path: ptr(sidePath, 'points', i), min: 1, max: 70, label: `${side}.points[${i}]` }, errors);
        }
      }
    }

    if (checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say', 'show'] }, errors)) {
      let sawLeft = false;
      let sawRight = false;
      for (let i = 0; i < spec.beats.length; i++) {
        const beat = spec.beats[i];
        if (!isPlainObject(beat)) continue;
        if (checkEnum(beat.show, COMPARE_SHOWS, ptr('/beats', i, 'show'), `beats[${i}].show`, errors, true)) {
          if (beat.show === 'left' || beat.show === 'both') sawLeft = true;
          if (beat.show === 'right' || beat.show === 'both') sawRight = true;
        }
      }
      if (!sawLeft || !sawRight) {
        const missing = [!sawLeft ? 'left' : null, !sawRight ? 'right' : null].filter(Boolean).join(' and ');
        errors.push(
          err(
            'schema.missing-coverage',
            '/beats',
            `Compare beats must show both sides by the end; missing: ${missing}.`,
            'Ensure beats include "show" values covering both "left" and "right" (or "both").',
          ),
        );
      }
    }
  },

  callout(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'text', 'label', 'value'], '/', errors);
    checkString(spec.text, { path: '/text', min: 1, max: 140, label: 'text' }, errors);
    checkOptionalString(spec.label, { path: '/label', min: 1, max: 50, label: 'label' }, errors);
    checkOptionalString(spec.value, { path: '/value', min: 1, max: 8, label: 'value' }, errors);
    checkCommonBeats(spec, { min: 1, max: 2, allowedKeys: ['say'] }, errors);
  },

  recap(spec, errors) {
    checkAllowedKeys(spec, ['id', 'chapter', 'type', 'beats', 'heading', 'points', 'next'], '/', errors);
    checkString(spec.heading, { path: '/heading', min: 1, max: 60, label: 'heading' }, errors);
    const pointsOk = checkArray(spec.points, { path: '/points', min: 2, max: 4, label: 'points' }, errors);
    if (pointsOk) {
      for (let i = 0; i < spec.points.length; i++) {
        checkString(spec.points[i], { path: ptr('/points', i), min: 1, max: 80, label: `points[${i}]` }, errors);
      }
    }
    checkOptionalString(spec.next, { path: '/next', min: 1, max: 90, label: 'next' }, errors);
    const beatsOk = checkCommonBeats(spec, { min: 1, max: 8, allowedKeys: ['say'] }, errors);
    if (pointsOk && beatsOk) {
      checkItemMatchedBeats(spec.beats.length, spec.points.length, 'recap points', errors);
    }
  },
};

export function validateSchema(spec, film, opts = {}) {
  const errors = [];
  if (!isPlainObject(spec)) {
    return [
      err(
        'schema.invalid-object',
        '/',
        `Scene must be a JSON object, got ${Array.isArray(spec) ? 'array' : typeof spec}.`,
        'Pass a JSON object with chapter, type, beats, and type-specific fields.',
      ),
    ];
  }

  // id validation
  const effectiveId = opts.id ?? spec.id;
  if (effectiveId !== undefined) {
    if (typeof effectiveId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(effectiveId)) {
      errors.push(
        err(
          'schema.invalid-id',
          '/id',
          `Scene id ${JSON.stringify(effectiveId)} must match ^[a-z0-9-]{1,40}$.`,
          'Use lowercase letters, digits, and hyphens (1 to 40 characters).',
        ),
      );
    } else if (Array.isArray(film?.scenes)) {
      const duplicate = film.scenes.some((s) => s.id === effectiveId && s.id !== opts.replaceId);
      if (duplicate) {
        errors.push(
          err(
            'schema.duplicate-id',
            '/id',
            `Scene id "${effectiveId}" already exists in this film.`,
            'Choose a unique scene id or use `replace` to update the existing scene.',
          ),
        );
      }
    }
  }

  // chapter validation
  if (checkString(spec.chapter, { path: '/chapter', min: 1, max: 64, label: 'chapter' }, errors)) {
    if (Array.isArray(film?.outline)) {
      const chapterExists = film.outline.some((ch) => ch.id === spec.chapter);
      if (!chapterExists) {
        const valid = film.outline.map((ch) => ch.id).join(', ');
        errors.push(
          err(
            'schema.unknown-chapter',
            '/chapter',
            `Chapter "${spec.chapter}" is not in the film outline.`,
            valid ? `Use one of the outline chapter ids: ${valid}.` : 'Add a chapter to the outline first.',
          ),
        );
      }
    }
  }

  // type validation
  if (spec.type === undefined) {
    errors.push(
      err(
        'schema.missing-field',
        '/type',
        'Missing required field "type".',
        `Set "type" to one of: ${SCENE_TYPES.join(', ')}.`,
      ),
    );
    return errors;
  }
  if (typeof spec.type !== 'string' || !Object.hasOwn(TYPE_VALIDATORS, spec.type)) {
    errors.push(
      err(
        'schema.unknown-scene-type',
        '/type',
        `Unknown scene type ${JSON.stringify(spec.type)}.`,
        `Use one of the 10 supported scene types: ${SCENE_TYPES.join(', ')}.`,
      ),
    );
    return errors;
  }

  TYPE_VALIDATORS[spec.type](spec, errors);
  return errors;
}

export function getSchemaOutput(type) {
  if (type !== undefined && type !== null && type !== '') {
    if (!Object.hasOwn(TYPE_SCHEMAS, type)) {
      return {
        ok: false,
        error: `Unknown scene type "${type}".`,
        validTypes: [...SCENE_TYPES],
      };
    }
    return {
      ok: true,
      type,
      common: COMMON_LIMITS,
      schema: TYPE_SCHEMAS[type],
    };
  }
  return {
    ok: true,
    common: COMMON_LIMITS,
    types: TYPE_SCHEMAS,
  };
}
