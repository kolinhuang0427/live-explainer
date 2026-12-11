import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createGate,
  EXAMPLES,
  validateFilmMetadata,
  validateNote,
  validateOutline,
} from '../plugin/lib/gate/index.mjs';
import { GAP_MS } from '../plugin/lib/gate/pacing.mjs';
import { validateText } from '../plugin/lib/gate/text.mjs';

function makeFilm(overrides = {}) {
  return {
    id: 'film-1',
    title: 'URL Shortener Walkthrough',
    root: null,
    outline: [
      { id: 'ch1', title: 'Overview' },
      { id: 'ch2', title: 'Request Path' },
    ],
    scenes: [],
    ...overrides,
  };
}

function makeFakeVoice({ beatMs = 4000, wav = '/tmp/fake.wav', warnings = [], failAt = null } = {}) {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;

  return {
    get maxInFlight() {
      return maxInFlight;
    },
    get calls() {
      return calls;
    },
    async synthBeat(text) {
      const myCall = ++calls;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      if (failAt !== null && myCall === failAt) {
        const err = new Error('Audio duration suspicious');
        err.code = 'voice.suspicious-duration';
        throw err;
      }
      const ms = typeof beatMs === 'function' ? beatMs(text, calls) : beatMs;
      return { wavPath: wav, durationMs: ms, warnings };
    },
    async assembleScene(beatWavs, { headMs = 300, gapMs = GAP_MS, tailMs = 500, outPath } = {}) {
      let cursor = headMs;
      const beats = [];
      for (let i = 0; i < beatWavs.length; i++) {
        if (i > 0) cursor += gapMs;
        const startMs = cursor;
        const endMs = cursor + beatWavs[i].durationMs;
        beats.push({ startMs, endMs });
        cursor = endMs;
      }
      const durationMs = cursor + tailMs;
      const allNull = beatWavs.every((b) => b.wavPath === null);
      const resolvedOut = allNull ? null : (outPath ?? '/tmp/scene.wav');
      if (resolvedOut && outPath) {
        fs.writeFileSync(resolvedOut, 'RIFFfake');
      }
      return {
        wavPath: resolvedOut,
        durationMs,
        beats,
      };
    },
  };
}

describe('gate text checks', () => {
  it('rejects newlines, control chars, leading/trailing whitespace, and disallowed markdown', () => {
    const base = structuredClone(EXAMPLES.title);

    let s = structuredClone(base);
    s.title = 'Line one\nLine two';
    assert.equal(validateText(s).errors[0].code, 'text.newline');

    s = structuredClone(base);
    s.title = 'Bell\x07character';
    assert.equal(validateText(s).errors[0].code, 'text.control-char');

    s = structuredClone(base);
    s.subtitle = ' Leading space';
    assert.equal(validateText(s).errors[0].code, 'text.whitespace');

    for (const bad of ['**Bold** text', '# Heading', '[click](http://x)', '- list item', '*italic*', 'a _italic_ b', '```code```', 'unclosed `tick']) {
      s = structuredClone(base);
      s.title = bad;
      const res = validateText(s);
      assert.equal(res.errors[0]?.code, 'text.markdown', `Expected text.markdown for "${bad}"`);
    }
  });

  it('allows inline code and snake_case identifiers, and warns on emoji and trailing ellipsis', () => {
    const s = structuredClone(EXAMPLES.title);
    s.title = 'Tracing `handle_request` in `my_router`';
    s.subtitle = 'Works cleanly with snake_case and `inline_code`';
    s.beats[0].say = 'Watch `handle_request` route requests cleanly...';
    s.beats[1].say = 'This beat has an emoji 🚀 in narration.';

    const res = validateText(s);
    assert.deepEqual(res.errors, []);
    assert.equal(res.warnings.length, 2);
    assert.ok(res.warnings.some((w) => w.code === 'text.ellipsis' && w.path === '/beats/0/say'));
    assert.ok(res.warnings.some((w) => w.code === 'text.emoji' && w.path === '/beats/1/say'));
  });
});

describe('gate pipeline', () => {
  it('runs stages in strict order and stops at the first stage with errors', async () => {
    const film = makeFilm();
    const voice = makeFakeVoice();
    let layoutCalls = 0;
    const layout = {
      mode: 'chrome',
      async check() {
        layoutCalls++;
        return { issues: [] };
      },
    };
    const gate = createGate({ film, voice, layout });

    // Schema failure does not invoke voice or layout
    const badSchema = { chapter: 'ch1', type: 'title', beats: [] };
    let res = await gate.checkScene(badSchema);
    assert.equal(res.ok, false);
    assert.equal(voice.calls, 0);
    assert.equal(layoutCalls, 0);

    // Text failure does not invoke voice or layout
    const badText = structuredClone(EXAMPLES.title);
    badText.title = '**Markdown** title';
    res = await gate.checkScene(badText);
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'text.markdown');
    assert.equal(voice.calls, 0);
    assert.equal(layoutCalls, 0);

    // Grounding failure does not invoke voice or layout
    const badGround = structuredClone(EXAMPLES.filetree);
    res = await gate.checkScene(badGround);
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'grounding.no-root');
    assert.equal(voice.calls, 0);
    assert.equal(layoutCalls, 0);

    // Pacing failure does not invoke layout
    const slowVoice = makeFakeVoice({ beatMs: 30000 });
    const slowGate = createGate({ film, voice: slowVoice, layout });
    res = await slowGate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'pacing.too-long');
    assert.equal(layoutCalls, 0);
  });

  it('reports schema, text and grounding problems together, without repeating a path', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-gate-together-'));
    try {
      const wide = `// ${'x'.repeat(100)}`;
      fs.writeFileSync(path.join(root, 'a.mjs'), ['one', wide, 'three', 'four', 'five', wide, 'seven'].join('\n'));
      const gate = createGate({ film: { ...makeFilm(), root }, voice: makeFakeVoice() });
      const scene = {
        chapter: 'ch1',
        type: 'code',
        title: '**Bold** title',
        source: { file: 'a.mjs', start: 1, end: 7 },
        beats: [{ say: 'This beat forgot its focus field.' }],
      };
      const res = await gate.checkScene(scene);
      assert.equal(res.ok, false);
      assert.deepEqual(res.errors.map((e) => e.path), ['/beats/0/focus', '/title', '/source']);
      const width = res.errors[2];
      assert.equal(width.code, 'grounding.line-too-long');
      assert.match(width.message, /line 2 is 103 columns wide.* Also too wide: 6\./);
      assert.match(width.hint, /^Lines 3-5 fit/);

      scene.source = { file: 'a.mjs', start: 2, end: 2 };
      scene.beats[0].focus = 'all';
      const second = await gate.checkScene(scene);
      assert.deepEqual(second.errors.map((e) => e.path), ['/title', '/source']);
      assert.match(second.errors[1].hint, /^None of these lines fit/);

      // Too malformed to look further
      for (const spec of [null, 'text', { type: 'code', source: 7, beats: 'no' }]) {
        assert.equal((await gate.checkScene(spec)).ok, false);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('caps beat synthesis concurrency at 3 and constructs full scene record with meta', async () => {
    const film = makeFilm();
    const voice = makeFakeVoice({ beatMs: 3000 });
    const gate = createGate({ film, voice, layout: { mode: 'static', async check() { return { issues: [] }; } } });

    const steps = structuredClone(EXAMPLES.steps);
    steps.steps = [
      { title: 'One', text: 'First step text.' },
      { title: 'Two', text: 'Second step text.' },
      { title: 'Three', text: 'Third step text.' },
      { title: 'Four', text: 'Fourth step text.' },
      { title: 'Five', text: 'Fifth step text.' },
      { title: 'Six', text: 'Sixth step text.' },
    ];
    steps.beats = steps.steps.map((s) => ({ say: `Now explaining ${s.title} in full detail.` }));
    steps.chapter = 'ch2';

    const tmpAudioRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-gate-audio-'));
    try {
      const audioDir = path.join(tmpAudioRoot, 'audio');
      const res = await gate.checkScene(steps, { audioDir });
      assert.equal(res.ok, true);
      assert.ok(voice.maxInFlight <= 3, `Expected maxInFlight <= 3, got ${voice.maxInFlight}`);
      assert.deepEqual(res.record.meta, {
        filmTitle: 'URL Shortener Walkthrough',
        chapterTitle: 'Request Path',
      });
      assert.equal(res.record.audioFile, 's07-shorten-flow.1.wav');
      assert.equal(res.record.audioUrl, '/media/s07-shorten-flow.1.wav');
      assert.equal(res.record.timing.beats.length, 6);
      assert.equal(res.record.timing.beats[0].caption, steps.beats[0].say);
    } finally {
      fs.rmSync(tmpAudioRoot, { recursive: true, force: true });
    }
  });

  it('handles voice none (null audioUrl/audioFile), voice errors, and pacing limits', async () => {
    const film = makeFilm();

    // none engine (wavPath: null)
    const noneVoice = makeFakeVoice({ beatMs: 3000, wav: null });
    const noneGate = createGate({ film, voice: noneVoice });
    let res = await noneGate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(res.ok, true);
    assert.equal(res.record.audioUrl, null);
    assert.equal(res.record.audioFile, null);

    // voice.suspicious-duration
    const errVoice = makeFakeVoice({ failAt: 2 });
    const errGate = createGate({ film, voice: errVoice });
    res = await errGate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'voice.suspicious-duration');
    assert.equal(res.errors[0].path, '/beats/1/say');

    // pacing.too-short (< 2500 ms)
    const shortVoice = makeFakeVoice({ beatMs: 1200 });
    const shortGate = createGate({ film, voice: shortVoice });
    const sec = structuredClone(EXAMPLES.section);
    sec.chapter = 'ch1';
    res = await shortGate.checkScene(sec);
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'pacing.too-short');

    // pacing.beat-too-long warning (> 16000 ms) while scene <= 45000 ms
    const longBeatVoice = makeFakeVoice({ beatMs: 17000 });
    const longBeatGate = createGate({ film, voice: longBeatVoice });
    res = await longBeatGate.checkScene(sec);
    assert.equal(res.ok, true);
    assert.equal(res.warnings[0].code, 'pacing.beat-too-long');
    assert.equal(res.warnings[0].path, '/beats/0/say');
  });

  it('maps layout issues and layout.unavailable failures properly', async () => {
    const film = makeFilm();
    const voice = makeFakeVoice({ beatMs: 3000 });

    const issueGate = createGate({
      film,
      voice,
      layout: {
        mode: 'chrome',
        async check() {
          return {
            issues: [{ code: 'overflow', path: '/title', detail: 'scrollWidth 1720 > clientWidth 1680' }],
          };
        },
      },
    });
    let res = await issueGate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'layout.overflow');
    assert.equal(res.errors[0].path, '/title');

    const crashGate = createGate({
      film,
      voice,
      layout: {
        mode: 'chrome',
        async check() {
          throw new Error('Chrome crashed twice');
        },
      },
    });
    res = await crashGate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].code, 'layout.unavailable');
  });

  it('enforces all checkFinish errors and warnings', () => {
    const gate = createGate({ film: makeFilm() });

    // Empty film
    let fin = gate.checkFinish(makeFilm());
    assert.equal(fin.ok, false);
    assert.ok(fin.errors.some((e) => e.code === 'finish.empty-film'));
    assert.ok(fin.errors.some((e) => e.code === 'finish.missing-chapter'));

    // First not title, missing ch2, last not recap, short duration
    fin = gate.checkFinish(makeFilm({
      scenes: [
        { id: 's1', chapter: 'ch1', type: 'bullets', timing: { durationMs: 10000 } },
      ],
    }));
    assert.equal(fin.ok, false);
    assert.ok(fin.errors.some((e) => e.code === 'finish.first-not-title'));
    assert.ok(fin.errors.some((e) => e.code === 'finish.missing-chapter' && e.path === '/outline/1'));
    assert.ok(fin.warnings.some((w) => w.code === 'finish.last-not-recap'));
    assert.ok(fin.warnings.some((w) => w.code === 'finish.duration-too-short'));

    // 4 repeated types in a row, chapter > 4 min, total > 12 min
    fin = gate.checkFinish(makeFilm({
      scenes: [
        { id: 's1', chapter: 'ch1', type: 'title', timing: { durationMs: 10000 } },
        { id: 's2', chapter: 'ch1', type: 'code', timing: { durationMs: 125000 } },
        { id: 's3', chapter: 'ch1', type: 'code', timing: { durationMs: 125000 } },
        { id: 's4', chapter: 'ch2', type: 'code', timing: { durationMs: 250000 } },
        { id: 's5', chapter: 'ch2', type: 'code', timing: { durationMs: 250000 } },
        { id: 's6', chapter: 'ch2', type: 'recap', timing: { durationMs: 15000 } },
      ],
    }));
    assert.equal(fin.ok, true);
    assert.ok(fin.warnings.some((w) => w.code === 'finish.repeated-type' && w.path === '/scenes/4/type'));
    assert.ok(fin.warnings.some((w) => w.code === 'finish.chapter-too-long' && w.path === '/outline/0'));
    assert.ok(fin.warnings.some((w) => w.code === 'finish.duration-too-long'));
  });

  it('validates film metadata and outline text rules and limits (A1)', () => {
    assert.equal(validateFilmMetadata({ title: 'Clean Film Title', subtitle: 'Clean subtitle' }).ok, true);
    assert.equal(validateFilmMetadata({ title: 'x'.repeat(61) }).errors[0].code, 'schema.too-long');
    assert.equal(validateFilmMetadata({ title: 'Bad\nTitle' }).errors[0].code, 'text.newline');
    assert.equal(validateFilmMetadata({ title: '**Bold** Title' }).errors[0].code, 'text.markdown');
    assert.equal(validateFilmMetadata({ title: 'Ok', subtitle: 'Sub\u202Etitle' }).errors[0].code, 'text.control-char');

    assert.equal(validateOutline([{ id: 'ch1', title: 'Intro', summary: 'How it works' }]).ok, true);
    assert.equal(validateOutline([{ id: 'ch1', title: 'a'.repeat(49) }]).errors[0].code, 'schema.too-long');
    assert.equal(validateOutline([{ id: 'ch1', title: 'Bad\nTitle' }]).errors[0].code, 'text.newline');
    assert.equal(validateOutline([{ id: 'ch1', title: 'Ok', summary: 'x'.repeat(141) }]).errors[0].code, 'schema.too-long');
    assert.equal(validateOutline([{ id: 'ch1', title: 'Ok', summary: 'Bad\u200Bsummary' }]).errors[0].code, 'text.control-char');
  });

  it('rejects invisible and bidi format controls in display text, say, snippet.language, and filetree paths (A7, A10)', () => {
    const callout = structuredClone(EXAMPLES.callout);
    callout.text = 'Safe text with \u202Ehidden override and \u200Bzero width';
    const r1 = validateText(callout);
    assert.equal(r1.errors[0].code, 'text.control-char');
    assert.equal(r1.errors[0].path, '/text');

    const title = structuredClone(EXAMPLES.title);
    title.beats[0].say = 'Narration with \u2066bidi isolate inside spoken text.';
    assert.equal(validateText(title).errors[0].code, 'text.control-char');

    const titleNel = structuredClone(EXAMPLES.title);
    titleNel.title = 'Line\u0085break';
    assert.equal(validateText(titleNel).errors[0].code, 'text.newline');

    const code = structuredClone(EXAMPLES.code);
    code.snippet.language = ' javascript ';
    const rLang = validateText(code);
    assert.equal(rLang.errors[0].code, 'text.whitespace');
    assert.equal(rLang.errors[0].path, '/snippet/language');

    const ft = structuredClone(EXAMPLES.filetree);
    ft.entries[0].path = 'src/app.mjs\u200B';
    const rFt = validateText(ft);
    assert.equal(rFt.errors[0].code, 'text.control-char');
    assert.equal(rFt.errors[0].path, '/entries/0/path');
  });

  it('never leaves audio in audioDir when pacing or layout fails, and moves atomically on pass (A6)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-gate-staging-'));
    try {
      const audioDir = path.join(tmp, 'audio');
      const stagingRoot = path.join(tmp, 'stage-tmp');
      fs.mkdirSync(stagingRoot, { recursive: true });

      const film = makeFilm();
      const slowVoice = makeFakeVoice({ beatMs: 30000 });
      const pacingGate = createGate({ film, voice: slowVoice });
      const rPacing = await pacingGate.checkScene(structuredClone(EXAMPLES.title), {
        audioDir,
        stagingDir: stagingRoot,
      });
      assert.equal(rPacing.ok, false);
      assert.equal(rPacing.errors[0].code, 'pacing.too-long');
      assert.equal(fs.existsSync(audioDir), false);
      assert.deepEqual(fs.readdirSync(stagingRoot), []);

      const okVoice = makeFakeVoice({ beatMs: 3000 });
      const layoutFailGate = createGate({
        film,
        voice: okVoice,
        layout: {
          mode: 'chrome',
          async check() {
            return { issues: [{ code: 'overflow', path: '/title', detail: 'overflow' }] };
          },
        },
      });
      const rLayout = await layoutFailGate.checkScene(structuredClone(EXAMPLES.title), {
        audioDir,
        stagingDir: stagingRoot,
      });
      assert.equal(rLayout.ok, false);
      assert.equal(fs.existsSync(audioDir), false);
      assert.deepEqual(fs.readdirSync(stagingRoot), []);

      const passGate = createGate({ film, voice: okVoice });
      const rPass = await passGate.checkScene(structuredClone(EXAMPLES.title), {
        audioDir,
        stagingDir: stagingRoot,
      });
      assert.equal(rPass.ok, true);
      assert.deepEqual(fs.readdirSync(audioDir), ['s01-title.1.wav']);
      assert.deepEqual(fs.readdirSync(stagingRoot), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('uses monotonic nextSceneNum and sceneRevCounters so removed IDs and revs never collide (A2)', async () => {
    const film = makeFilm();
    const voice = makeFakeVoice({ beatMs: 3000 });
    const gate = createGate({ film, voice });

    // Auto-ID scene 1
    const s1 = structuredClone(EXAMPLES.title);
    delete s1.id;
    const r1 = await gate.checkScene(s1);
    assert.equal(r1.ok, true);
    assert.equal(r1.record.id, 's01-title');
    assert.equal(r1.record.rev, 1);
    film.scenes.push(r1.record);

    // Remove it, then add another auto-ID title -> must NOT reuse s01-title
    film.scenes.pop();
    const s2 = structuredClone(EXAMPLES.title);
    delete s2.id;
    const r2 = await gate.checkScene(s2);
    assert.equal(r2.ok, true);
    assert.equal(r2.record.id, 's02-title');
    assert.equal(r2.record.rev, 1);

    // Re-add explicit s01-title -> must increment rev to 2
    const s1Again = structuredClone(EXAMPLES.title);
    s1Again.id = 's01-title';
    const r3 = await gate.checkScene(s1Again);
    assert.equal(r3.ok, true);
    assert.equal(r3.record.id, 's01-title');
    assert.equal(r3.record.rev, 2);
  });

  it('merges layout issues per field, caps at 5 errors, and normalizes /source/* paths to /source (A8, A10)', async () => {
    const film = makeFilm();
    const voice = makeFakeVoice({ beatMs: 3000 });
    const issues = [];
    for (let n = 0; n < 8; n++) {
      issues.push({ code: 'clipped', path: `/nodes/${n}`, detail: `clipped node ${n}` });
      issues.push({ code: 'overflow', path: `/nodes/${n}`, detail: `overflow node ${n}` });
    }
    issues.push({ code: 'overflow', path: '/source/text', detail: 'line too wide' });
    issues.push({ code: 'overlap', path: '/edges/0', detail: 'edge overlap' });

    const gate = createGate({
      film,
      voice,
      layout: {
        mode: 'chrome',
        async check() {
          return { issues };
        },
      },
    });

    const res = await gate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 5);
    assert.match(res.errors[4].message, /\+5 more field/);

    // Check /source/text normalization on smaller batch
    const srcGate = createGate({
      film,
      voice,
      layout: {
        mode: 'chrome',
        async check() {
          return { issues: [{ code: 'overflow', path: '/source/text', detail: 'line 94ch' }] };
        },
      },
    });
    const rSrc = await srcGate.checkScene(structuredClone(EXAMPLES.title));
    assert.equal(rSrc.errors[0].path, '/source');
    assert.match(rSrc.errors[0].hint, /narrower line range/i);
  });

  it('handles prototype-property scene ids like constructor cleanly (Finding #2)', async () => {
    const film = makeFilm({ sceneRevCounters: {} });
    const voice = makeFakeVoice({ beatMs: 3000 });
    const gate = createGate({ film, voice });

    for (const protoId of ['constructor', 'tostring', 'valueof']) {
      const s = structuredClone(EXAMPLES.title);
      s.id = protoId;
      const r1 = await gate.checkScene(s);
      assert.equal(r1.ok, true);
      assert.equal(r1.record.id, protoId);
      assert.equal(r1.record.rev, 1);
      assert.equal(r1.record.audioFile, `${protoId}.1.wav`);

      const r2 = await gate.checkScene(s, { replaceId: protoId });
      assert.equal(r2.ok, true);
      assert.equal(r2.record.rev, 2);
    }
  });

  it('validates note strings and rejects tabs, C1 controls, and bidi in paths (Findings #4, #5, #8)', () => {
    assert.equal(validateNote('').ok, true);
    assert.equal(validateNote('Reading src/router.mjs').ok, true);
    assert.equal(validateNote('Line 1\nLine 2').errors[0].code, 'text.newline');
    assert.equal(validateNote('Hello\tTab').errors[0].code, 'text.control-char');
    assert.equal(validateNote('Evil\u202Ebidi').errors[0].code, 'text.control-char');
    assert.equal(validateNote('x'.repeat(81)).errors[0].code, 'note.too-long');

    const tTab = structuredClone(EXAMPLES.title);
    tTab.title = 'Hello\tTab\tWorld';
    assert.equal(validateText(tTab).errors[0].code, 'text.control-char');

    const tC1 = structuredClone(EXAMPLES.title);
    tC1.title = 'Control\u009Bchar';
    assert.equal(validateText(tC1).errors[0].code, 'text.control-char');

    // Tabs remain valid inside code.snippet.text
    const codeTab = structuredClone(EXAMPLES.code);
    codeTab.snippet.text = 'function f() {\n\treturn 1;\n}';
    assert.deepEqual(validateText(codeTab).errors, []);

    // code.source.file and diagram.nodes[].file checked for bidi/controls
    const codeSrcBidi = {
      chapter: 'ch2',
      type: 'code',
      source: { file: 'demo\u202Etxt.js', start: 1, end: 1 },
      beats: [{ say: 'Checking bidi control inside source file path.', focus: 'all' }],
    };
    const rCode = validateText(codeSrcBidi);
    assert.equal(rCode.errors[0].code, 'text.control-char');
    assert.equal(rCode.errors[0].path, '/source/file');

    const dgBidi = structuredClone(EXAMPLES.diagram);
    dgBidi.nodes[0].file = 'src/app\u202E.js';
    const rDg = validateText(dgBidi);
    assert.equal(rDg.errors[0].code, 'text.control-char');
    assert.equal(rDg.errors[0].path, '/nodes/0/file');

    // Finding #14: dunder paths like pkg/__init__.py and __tests__/app.test.js must pass
    const codeDunder = {
      chapter: 'ch2',
      type: 'code',
      source: { file: 'pkg/__init__.py', start: 1, end: 1 },
      beats: [{ say: 'Checking Python dunder file path in code scene.', focus: 'all' }],
    };
    assert.deepEqual(validateText(codeDunder).errors, []);

    const ftDunder = structuredClone(EXAMPLES.filetree);
    ftDunder.entries[0].path = 'pkg/__init__.py';
    ftDunder.entries[1].path = '__tests__/app.test.js';
    assert.deepEqual(validateText(ftDunder).errors, []);

    const dgDunder = structuredClone(EXAMPLES.diagram);
    dgDunder.nodes[0].file = 'pkg/__init__.py';
    dgDunder.nodes[1].file = '__tests__/app.test.js';
    assert.deepEqual(validateText(dgDunder).errors, []);
  });

  it('allows ZWNJ, ZWJ, soft hyphen while rejecting bidi, ZWSP, WJ, BOM, and C0/C1 controls (R6)', () => {
    // Allowed: U+200C (Persian ZWNJ), U+200D (Hindi/emoji ZWJ), U+00AD (soft hyphen)
    const okTitle = structuredClone(EXAMPLES.title);
    okTitle.title = 'می\u200Cرود क्ष\u200Dय soft\u00ADhyphen';
    okTitle.subtitle = 'Family emoji 👨\u200D👩\u200D👧 stays allowed';
    okTitle.beats[0].say = 'Supporting می\u200Cرود and क्ष\u200Dय and soft\u00ADhyphen in spoken text.';
    const okRes = validateText(okTitle);
    assert.deepEqual(okRes.errors, []);

    // Rejected: U+200B, U+2060, U+FEFF, U+061C, U+200E, U+200F, U+202A..202E, U+2066..2069, C0/C1
    const rejectedChars = [
      '\u200B', '\u2060', '\uFEFF', '\u061C', '\u200E', '\u200F',
      '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
      '\u2066', '\u2067', '\u2068', '\u2069',
      '\x00', '\x09', '\x7F', '\u0080', '\u009F',
    ];
    for (const ch of rejectedChars) {
      const bad = structuredClone(EXAMPLES.title);
      bad.title = `Bad${ch}Title`;
      const res = validateText(bad);
      assert.equal(res.errors[0]?.code, 'text.control-char', `Expected text.control-char for U+${ch.codePointAt(0).toString(16).toUpperCase()}`);
    }

    for (const sep of ['\n', '\r', '\u2028', '\u2029', '\u0085']) {
      const badSep = structuredClone(EXAMPLES.title);
      badSep.title = `Line${sep}Break`;
      const res = validateText(badSep);
      assert.equal(res.errors[0]?.code, 'text.newline');
    }
  });

  it('stamps isDir on filetree entries and rejects trailing slash on files (T2)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-gate-t2-'));
    try {
      fs.mkdirSync(path.join(tmp, 'lib', 'gate'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'lib', 'gate', 'index.mjs'), 'export const x = 1;\n');

      const film = makeFilm({ root: tmp });
      const voice = makeFakeVoice({ beatMs: 3000 });
      const gate = createGate({ film, voice });

      const okRes = await gate.checkScene({
        chapter: 'ch1',
        type: 'filetree',
        label: 'repo',
        entries: [
          { path: 'lib/gate', note: 'Dir without slash' },
          { path: 'lib/', note: 'Dir with slash' },
          { path: 'lib/gate/index.mjs', note: 'Regular file' },
        ],
        beats: [{ say: 'Checking folder and file metadata in filetree.', focus: 'all' }],
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.record.spec.entries[0].isDir, true);
      assert.equal(okRes.record.spec.entries[1].isDir, true);
      assert.equal(okRes.record.spec.entries[2].isDir, false);

      const badRes = await gate.checkScene({
        chapter: 'ch1',
        type: 'filetree',
        label: 'repo',
        entries: [
          { path: 'lib/gate' },
          { path: 'lib/gate/index.mjs/' },
        ],
        beats: [{ say: 'Checking trailing slash on a regular file fails.', focus: 'all' }],
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.errors[0].code, 'grounding.not-directory');
      assert.equal(badRes.errors[0].path, '/entries/1/path');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
