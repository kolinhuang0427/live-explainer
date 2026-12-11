import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXAMPLES,
  SCENE_TYPES,
  codePointLength,
  getSchemaOutput,
  validateSchema,
} from '../plugin/lib/gate/schema.mjs';

function makeFilm() {
  return {
    id: 'film-1',
    title: 'Demo Film',
    outline: [
      { id: 'ch1', title: 'Introduction' },
      { id: 'ch2', title: 'Request Flow' },
      { id: 'ch3', title: 'Wrap Up' },
    ],
    scenes: [],
  };
}

function cloneExample(type) {
  return structuredClone(EXAMPLES[type]);
}

describe('gate schema', () => {
  it('validates every scene type example cleanly', () => {
    const film = makeFilm();
    assert.equal(SCENE_TYPES.length, 10);
    for (const type of SCENE_TYPES) {
      const errors = validateSchema(cloneExample(type), film);
      assert.deepEqual(errors, [], `Expected example for ${type} to be valid`);
    }
  });

  it('generates consistent schema output for all types and single types', () => {
    const all = getSchemaOutput();
    assert.equal(all.ok, true);
    assert.deepEqual(Object.keys(all.types), SCENE_TYPES);
    for (const type of SCENE_TYPES) {
      const single = getSchemaOutput(type);
      assert.equal(single.ok, true);
      assert.equal(single.type, type);
      assert.deepEqual(single.schema, all.types[type]);
    }
    const missing = getSchemaOutput('nonexistent');
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.validTypes, SCENE_TYPES);
  });

  it('rejects non-object, bad id, duplicate id, unknown chapter, unknown type, unknown fields', () => {
    const film = makeFilm();
    film.scenes.push({ id: 'existing-1', chapter: 'ch1', type: 'title' });

    let errs = validateSchema(null, film);
    assert.equal(errs[0].code, 'schema.invalid-object');
    assert.equal(errs[0].path, '/');

    const badId = cloneExample('title');
    badId.id = 'Bad_ID!';
    errs = validateSchema(badId, film);
    assert.equal(errs[0].code, 'schema.invalid-id');
    assert.equal(errs[0].path, '/id');

    const dupId = cloneExample('title');
    dupId.id = 'existing-1';
    errs = validateSchema(dupId, film);
    assert.equal(errs[0].code, 'schema.duplicate-id');
    assert.equal(errs[0].path, '/id');

    // replaceId allows reusing same id
    errs = validateSchema(dupId, film, { replaceId: 'existing-1' });
    assert.deepEqual(errs, []);

    const badChapter = cloneExample('title');
    badChapter.chapter = 'ch99';
    errs = validateSchema(badChapter, film);
    assert.equal(errs[0].code, 'schema.unknown-chapter');
    assert.equal(errs[0].path, '/chapter');

    const badType = cloneExample('title');
    badType.type = 'carousel';
    errs = validateSchema(badType, film);
    assert.equal(errs[0].code, 'schema.unknown-scene-type');
    assert.equal(errs[0].path, '/type');

    const extraField = cloneExample('title');
    extraField.extraProp = 123;
    errs = validateSchema(extraField, film);
    assert.equal(errs[0].code, 'schema.unknown-field');
    assert.equal(errs[0].path, '/extraProp');
  });

  it('counts Unicode code points rather than UTF-16 code units', () => {
    const film = makeFilm();
    const emojiStr = '🚀'.repeat(60);
    assert.equal(emojiStr.length, 120);
    assert.equal(codePointLength(emojiStr), 60);

    const s = cloneExample('title');
    s.title = emojiStr;
    assert.deepEqual(validateSchema(s, film), []);

    s.title = '🚀'.repeat(61);
    const errs = validateSchema(s, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/title');
  });

  it('enforces beat say word and char limits', () => {
    const film = makeFilm();
    const s = cloneExample('title');
    s.beats = [{ say: 'Too short.' }];
    let errs = validateSchema(s, film);
    assert.equal(errs[0].code, 'schema.word-count');
    assert.equal(errs[0].path, '/beats/0/say');

    s.beats = [{ say: Array.from({ length: 46 }, () => 'word').join(' ') }];
    errs = validateSchema(s, film);
    assert.equal(errs[0].code, 'schema.word-count');
    assert.equal(errs[0].path, '/beats/0/say');

    s.beats = [{ say: `${'a'.repeat(80)} ${'b'.repeat(80)} ${'c'.repeat(80)} ${'d'.repeat(85)}` }];
    errs = validateSchema(s, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/beats/0/say');
  });

  it('enforces title and section limits', () => {
    const film = makeFilm();
    const t = cloneExample('title');
    t.subtitle = 'x'.repeat(111);
    let errs = validateSchema(t, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/subtitle');

    const t2 = cloneExample('title');
    t2.kicker = 'x'.repeat(41);
    errs = validateSchema(t2, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/kicker');

    const t3 = cloneExample('title');
    t3.beats.push({ say: 'A third beat is not allowed on a title card.' });
    errs = validateSchema(t3, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/beats');

    const sec = cloneExample('section');
    sec.summary = 'x'.repeat(141);
    errs = validateSchema(sec, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/summary');

    const sec2 = cloneExample('section');
    sec2.beats.push({ say: 'Extra beat should fail for section scene type.' });
    errs = validateSchema(sec2, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/beats');
  });

  it('enforces bullets, steps, compare, callout, recap limits', () => {
    const film = makeFilm();

    // bullets: too many items + beat count mismatch
    const b = cloneExample('bullets');
    b.items.push(
      { text: 'Fourth item' },
      { text: 'Fifth item' },
      { text: 'Sixth item exceeds max' },
    );
    let errs = validateSchema(b, film);
    assert.ok(errs.some((e) => e.code === 'schema.too-long' && e.path === '/items'));

    const b2 = cloneExample('bullets');
    b2.beats = [{ say: 'Only one beat for three bullet items here.' }];
    errs = validateSchema(b2, film);
    assert.equal(errs[0].code, 'schema.beat-count');
    assert.equal(errs[0].path, '/beats');

    // steps: title > 40
    const st = cloneExample('steps');
    st.steps[1].title = 's'.repeat(41);
    errs = validateSchema(st, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/steps/1/title');

    // compare: missing right coverage
    const cmp = cloneExample('compare');
    cmp.beats = [{ say: 'Only showing the left side across the entire scene.', show: 'left' }];
    errs = validateSchema(cmp, film);
    assert.equal(errs[0].code, 'schema.missing-coverage');
    assert.equal(errs[0].path, '/beats');

    const cmpBadSide = cloneExample('compare');
    cmpBadSide.right.points = ['1', '2', '3', '4', '5'];
    errs = validateSchema(cmpBadSide, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/right/points');

    // callout: value > 8
    const cal = cloneExample('callout');
    cal.value = '123456789';
    errs = validateSchema(cal, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/value');

    // recap: next > 90
    const rec = cloneExample('recap');
    rec.next = 'n'.repeat(91);
    errs = validateSchema(rec, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/next');
  });

  it('enforces code source/snippet exclusivity, line/column limits, and focus bounds', () => {
    const film = makeFilm();

    const both = cloneExample('code');
    both.source = { file: 'a.js', start: 1, end: 5 };
    let errs = validateSchema(both, film);
    assert.equal(errs[0].code, 'schema.invalid-object');

    const wide = cloneExample('code');
    wide.snippet.text = `\t${'x'.repeat(91)}`; // tab=2 spaces + 91 = 93 cols
    errs = validateSchema(wide, film);
    assert.equal(errs[0].code, 'schema.too-long');
    assert.equal(errs[0].path, '/snippet/text');

    const tall = cloneExample('code');
    tall.snippet.text = Array.from({ length: 25 }, (_, i) => `const x${i} = ${i};`).join('\n');
    errs = validateSchema(tall, film);
    assert.equal(errs[0].code, 'schema.range');
    assert.equal(errs[0].path, '/snippet/text');

    const badFocus = cloneExample('code');
    badFocus.beats[0].focus = [1, 99];
    errs = validateSchema(badFocus, film);
    assert.equal(errs[0].code, 'schema.invalid-ref');
    assert.equal(errs[0].path, '/beats/0/focus');

    const srcUnknownText = {
      chapter: 'ch2',
      type: 'code',
      source: { file: 'app.js', start: 1, end: 3, text: 'model cannot supply text' },
      beats: [{ say: 'Trying to supply source text directly in schema.', focus: 'all' }],
    };
    errs = validateSchema(srcUnknownText, film);
    assert.equal(errs[0].code, 'schema.unknown-field');
    assert.equal(errs[0].path, '/source/text');
  });

  it('enforces filetree and diagram references and reveal coverage', () => {
    const film = makeFilm();

    const ft = cloneExample('filetree');
    ft.beats[1].focus = ['src/missing.mjs'];
    let errs = validateSchema(ft, film);
    assert.equal(errs[0].code, 'schema.invalid-ref');
    assert.equal(errs[0].path, '/beats/1/focus/0');

    const dg = cloneExample('diagram');
    dg.edges[0].to = 'ghost';
    errs = validateSchema(dg, film);
    assert.equal(errs[0].code, 'schema.invalid-ref');
    assert.equal(errs[0].path, '/edges/0/to');

    const dgUnrevealed = cloneExample('diagram');
    dgUnrevealed.beats[1].reveal = [];
    dgUnrevealed.beats[1].focus = [];
    errs = validateSchema(dgUnrevealed, film);
    assert.equal(errs[0].code, 'schema.missing-coverage');
    assert.equal(errs[0].path, '/beats');

    const dgDupReveal = cloneExample('diagram');
    dgDupReveal.beats[1].reveal = ['client', 'store'];
    errs = validateSchema(dgDupReveal, film);
    assert.equal(errs[0].code, 'schema.duplicate-value');
    assert.equal(errs[0].path, '/beats/1/reveal/0');

    const dgEarlyFocus = cloneExample('diagram');
    dgEarlyFocus.beats[0].focus = ['store'];
    errs = validateSchema(dgEarlyFocus, film);
    assert.equal(errs[0].code, 'schema.invalid-ref');
    assert.equal(errs[0].path, '/beats/0/focus/0');
  });
});
