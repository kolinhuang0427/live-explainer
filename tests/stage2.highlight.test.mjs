import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, tokensToSpans, normalizeLanguage } from '../plugin/player/stage/lib/highlight.js';

const SAMPLES = [
  {
    lang: 'js',
    code: 'const port = 3000; // listen\nexport async function start(req) {\n  return `ok:${req.url}`;\n}',
    expectTypes: ['keyword', 'number', 'comment', 'function', 'string'],
  },
  {
    lang: 'ts',
    code: 'interface User { id: number; }\nconst u: User = { id: 42 };',
    expectTypes: ['keyword', 'type', 'number'],
  },
  {
    lang: 'python',
    code: 'def greet(name: str) -> str:\n    # say hi\n    return f"hi {name}"',
    expectTypes: ['keyword', 'function', 'type', 'comment', 'string'],
  },
  {
    lang: 'go',
    code: 'func main() {\n\tfmt.Println("hello", 7)\n}',
    expectTypes: ['keyword', 'function', 'string', 'number'],
  },
  {
    lang: 'rust',
    code: 'fn add(a: i32, b: i32) -> i32 {\n    // sum\n    a + b\n}',
    expectTypes: ['keyword', 'type', 'comment'],
  },
  {
    lang: 'java',
    code: 'public class App {\n  private final int count = 10;\n}',
    expectTypes: ['keyword', 'type', 'number'],
  },
  {
    lang: 'c',
    code: '#include <stdio.h>\nint main(void) { return 0; }',
    expectTypes: ['keyword', 'number'],
  },
  {
    lang: 'cpp',
    code: 'constexpr int kMax = 100;\nstd::string name = "x";',
    expectTypes: ['keyword', 'number', 'string'],
  },
  {
    lang: 'json',
    code: '{\n  "name": "live-explainer",\n  "port": 8080,\n  "ok": true\n}',
    expectTypes: ['property', 'string', 'number', 'keyword'],
  },
  {
    lang: 'yaml',
    code: '# config\nport: 8080\nenabled: true\nname: "demo"',
    expectTypes: ['comment', 'property', 'number', 'keyword', 'string'],
  },
  {
    lang: 'bash',
    code: '#!/usr/bin/env bash\nif [ -f "$HOME/app" ]; then echo 1; fi',
    expectTypes: ['comment', 'keyword', 'string', 'number'],
  },
  {
    lang: 'html',
    code: '<!-- header -->\n<div class="box">hi</div>',
    expectTypes: ['comment', 'tag', 'property', 'string'],
  },
  {
    lang: 'css',
    code: '/* theme */\n.card { color: #7CC4FF; padding: 16px; }',
    expectTypes: ['comment', 'type', 'property', 'number'],
  },
];

for (const sample of SAMPLES) {
  test(`highlight: tokenizes ${sample.lang} losslessly`, () => {
    const lines = sample.code.split('\n');
    const tokenized = tokenize(sample.code, sample.lang);
    assert.equal(tokenized.length, lines.length);

    const seenTypes = new Set();
    for (let i = 0; i < lines.length; i++) {
      const reconstructed = tokenized[i].map((t) => t.value).join('');
      assert.equal(reconstructed, lines[i], `${sample.lang} line ${i} lossless roundtrip`);
      for (const tok of tokenized[i]) {
        seenTypes.add(tok.type);
      }
    }

    for (const expected of sample.expectTypes) {
      assert.ok(seenTypes.has(expected), `${sample.lang} should emit token type "${expected}"`);
    }
  });
}

test('highlight: multi-line block comments preserve state across lines', () => {
  const code = '/* line one\n   line two */\nconst x = 1;';
  const lines = tokenize(code, 'js');
  assert.deepEqual(lines[0], [{ type: 'comment', value: '/* line one' }]);
  assert.deepEqual(lines[1], [{ type: 'comment', value: '   line two */' }]);
  assert.equal(lines[2][0].type, 'keyword');
  assert.equal(lines[2][0].value, 'const');
});

test('highlight: normalizeLanguage handles aliases, unknown fallback, and prototype keys', () => {
  assert.equal(normalizeLanguage('JavaScript'), 'js');
  assert.equal(normalizeLanguage('py'), 'python');
  assert.equal(normalizeLanguage('yml'), 'yaml');
  assert.equal(normalizeLanguage('unknown-lang'), 'plain');
  assert.equal(normalizeLanguage('constructor'), 'plain');
  assert.equal(normalizeLanguage('toString'), 'plain');
  assert.equal(normalizeLanguage('__proto__'), 'plain');
});

test('highlight: tokensToSpans creates elements via text without HTML injection', () => {
  const code = '<script>alert("xss")</script>';
  const [lineTokens] = tokenize(code, 'html');
  const created = [];
  const fakeH = (tag, props) => {
    created.push({ tag, ...props });
    return { tag, ...props };
  };
  const spans = tokensToSpans(lineTokens, fakeH);
  assert.ok(spans.length > 0);
  assert.equal(spans.map((s) => s.text).join(''), code);
  for (const s of spans) {
    assert.equal(s.tag, 'span');
    assert.ok(s.class.startsWith('tok-'));
  }
});
