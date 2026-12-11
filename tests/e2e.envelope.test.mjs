import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createTempHome, createTempDir } from './helpers/temp-home.mjs';
import { openSseStream, requestJson } from './helpers/http.mjs';
import { assertNoLeakedProcessesAndDirs } from './helpers/cleanup.mjs';
import { launchChrome } from '../plugin/lib/chrome/session.mjs';
import { buildVoiceSetup } from '../plugin/lib/daemon.mjs';
import { getVoiceSetupPlan } from '../plugin/lib/voice/index.mjs';

const CLI_PATH = path.resolve('plugin/scripts/live-explainer');
const WAV_MODULE = pathToFileURL(path.resolve('plugin/lib/voice/wav.mjs')).href;

const OUTLINE = [
  { id: 'ch1', title: 'Overview', summary: 'What it does' },
  { id: 'ch2', title: 'Request flow' },
];
const SCENES = [
  {
    id: 's01-title',
    chapter: 'ch1',
    type: 'title',
    title: 'How it works',
    beats: [{ say: 'The opening scene is ready before anything else.' }],
  },
  {
    id: 's02-callout',
    chapter: 'ch1',
    type: 'callout',
    label: 'Scenes so far',
    value: '2',
    text: 'The second scene arrives while the first one plays.',
    beats: [{ say: 'The second scene arrives a little later.' }],
  },
];

function runCli(args, { env, cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLI_PATH, args, { env, cwd, stdio: ['pipe', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, json: JSON.parse(stdout) }));
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
}

async function waitFor(fn, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe('e2e: start with a title only, then add envelopes', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
  });

  async function startFilm(voice, extraEnv = {}) {
    const home = createTempHome('lx-env-home-');
    const work = createTempDir('lx-env-work-');
    const env = { ...home.env, ...extraEnv };
    if (!extraEnv.LIVE_EXPLAINER_TTS_CMD) delete env.LIVE_EXPLAINER_TTS_CMD;
    const cli = (args, input) => runCli(args, { env, cwd: work.dir, input });
    cleanups.push(() => {
      home.cleanup();
      work.cleanup();
      assertNoLeakedProcessesAndDirs({ patterns: [home.dir], tempDirs: [home.dir, work.dir] });
    });
    cleanups.push(() => cli(['stop']));
    const started = await cli(['start', '--title', 'Working Title', '--no-open', ...voice]);
    assert.equal(started.code, 0, JSON.stringify(started.json));
    return { cli, work, started: started.json };
  }

  it('publishes the first scene of the opening envelope before the second finishes', async () => {
    // A TTS command that holds the second scene's narration until the test lets it go.
    const tts = createTempDir('lx-env-tts-');
    cleanups.push(() => tts.cleanup());
    const release = path.join(tts.dir, 'release');
    const script = path.join(tts.dir, 'tts.mjs');
    fs.writeFileSync(
      script,
      `import fs from 'node:fs';
import { writeWav } from ${JSON.stringify(WAV_MODULE)};
const [textFile, out, release] = process.argv.slice(2);
const text = fs.readFileSync(textFile, 'utf8');
while (/second scene/.test(text) && !fs.existsSync(release)) await new Promise((r) => setTimeout(r, 25));
const samples = Int16Array.from({ length: text.length * 60 * 24 }, (_, i) => 8000 * Math.sin(i / 10));
await writeWav(out, samples, 24000);
`
    );
    const { cli, started } = await startFilm(['--voice', 'command'], {
      LIVE_EXPLAINER_TTS_CMD: JSON.stringify([process.execPath, script, '{text_file}', '{out}', release]),
    });
    assert.equal(started.voiceSetup, undefined);

    const sse = openSseStream(started.url);
    cleanups.push(() => sse.close());
    await sse.ready;

    const pending = cli(['add', '-'], {
      title: 'How It Works',
      outline: OUTLINE,
      note: 'Reading the request flow',
      scenes: SCENES,
    });
    const first = await sse.waitFor((e) => e.event === 'scene-ready', 25_000);
    assert.equal(first.data.scene.id, 's01-title');
    assert.deepEqual(first.data.scene.meta, { filmTitle: 'How It Works', chapterTitle: 'Overview' });
    assert.equal((await requestJson(started.url, '/api/film')).json.scenes.length, 1);

    fs.writeFileSync(release, '');
    const added = await pending;
    assert.equal(added.code, 0, JSON.stringify(added.json));
    assert.deepEqual(added.json.results.map((r) => r.status), ['ready', 'ready']);
    assert.equal(added.json.pace.urgency, 'now');

    const film = (await requestJson(started.url, '/api/film')).json;
    assert.deepEqual(film.scenes.map((s) => s.id), ['s01-title', 's02-callout']);
    assert.equal(film.note, 'Reading the request flow');

    // An object without a scenes array is still one scene, with scene-level errors.
    const single = await cli(['add', '-'], { ...SCENES[1], id: 's03-single' });
    assert.equal(single.code, 0, JSON.stringify(single.json));
    assert.equal(single.json.results[0].id, 's03-single');
    const notAnEnvelope = await cli(['add', '-'], { note: 'No scenes key' });
    assert.equal(notAnEnvelope.code, 1);
    assert.equal(notAnEnvelope.json.results[0].status, 'rejected');

    const locked = await cli(['add', '-'], { title: 'Other', scenes: [] });
    assert.equal(locked.code, 1);
    assert.equal(locked.json.error, 'film.title-locked');
  });

  it('start reports voiceSetup only when auto falls back because the default voice is missing', async () => {
    // Phonon where it has a build for this machine, Kokoro elsewhere
    const plan = getVoiceSetupPlan();
    const setup = { needed: true, voice: plan.label, command: plan.command, sizeLabel: plan.sizeLabel };
    const { started } = await startFilm([]);
    assert.ok(['say', 'none'].includes(started.capabilities.tts));
    assert.deepEqual(started.voiceSetup, setup);

    const phonon = { platform: 'darwin', arch: 'arm64', release: '25.0.0' };
    const noBuild = { platform: 'linux', arch: 'ia32', release: '6.1.0' };
    const build = (requestedEngine, engine, machine = phonon) => buildVoiceSetup({ requestedEngine, engine, machine });
    assert.deepEqual(build('auto', 'none'), {
      needed: true,
      voice: 'Phonon',
      command: 'live-explainer setup-voice --yes',
      sizeLabel: 'about 80 MB',
    });
    assert.deepEqual(build('auto', 'say', noBuild), {
      needed: true,
      voice: 'Kokoro',
      command: 'live-explainer setup-voice --voice kokoro --yes',
      sizeLabel: 'about 340 MB',
    });
    assert.equal(build('auto', 'phonon'), null);
    assert.equal(build('auto', 'kokoro'), null);
    assert.equal(build('auto', 'command'), null);
    assert.equal(build('say', 'say'), null);
    assert.equal(build('phonon', 'none'), null);
    assert.equal(build('none', 'none'), null);
    assert.equal(build('fake', 'fake'), null);
  });

  it('shows a calm waiting screen before there is an outline, and does not shift when it appears', async () => {
    const { cli, started } = await startFilm(['--voice', 'fake']);
    const chrome = await launchChrome({ width: 1280, height: 720 });
    cleanups.push(() => chrome.close());
    await chrome.page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await chrome.navigate(started.url, { waitForLoad: true });

    const read = () =>
      chrome.evaluate(`(() => {
        const el = (id) => document.getElementById(id);
        const top = (id) => el(id).getBoundingClientRect().top;
        return {
          state: window.__player?.state,
          title: el('waiting-title').textContent,
          status: el('waiting-status').textContent,
          outlineHidden: el('waiting-outline-wrap').hidden,
          tops: [top('waiting-title'), top('waiting-status')],
          animations: document.getAnimations().length,
        };
      })()`);
    const initial = await waitFor(async () => {
      const view = await read();
      return view.state === 'waiting-first' && view;
    }, 'the waiting screen');
    assert.equal(initial.title, 'Working Title');
    assert.equal(initial.status, 'Reading the project and writing the opening scene');
    assert.equal(initial.outlineHidden, true);
    assert.equal(initial.animations, 0);

    const title = 'Orders & <b>Payments</b>';
    const noted = await cli(['add', '-'], { title, note: 'Reading the order service', scenes: [] });
    assert.equal(noted.code, 0, JSON.stringify(noted.json));
    const withNote = await waitFor(async () => {
      const view = await read();
      return view.status === 'Reading the order service' && view;
    }, 'the note');
    assert.equal(withNote.title, title);
    assert.deepEqual(withNote.tops, initial.tops);

    await cli(['add', '-'], { outline: OUTLINE, note: '', scenes: [] });
    const withOutline = await waitFor(async () => {
      const view = await read();
      return view.status === 'Writing the opening scene' && view;
    }, 'the outline');
    assert.equal(withOutline.outlineHidden, false);
    assert.deepEqual(withOutline.tops, initial.tops);
    assert.equal(withOutline.animations, 0);

    await cli(['add', '-'], { scenes: SCENES.slice(0, 1) });
    await waitFor(async () => (await read()).state !== 'waiting-first', 'playback');
  });

  it('asks once for a click when the browser blocks sound, and then starts by itself', async () => {
    const { cli, started } = await startFilm(['--voice', 'fake']);
    const open = async (autoplay) => {
      const chrome = await launchChrome({ width: 1280, height: 720, autoplay });
      cleanups.push(() => chrome.close());
      await chrome.navigate(started.url, { waitForLoad: true });
      const read = () =>
        chrome.evaluate(`(() => {
          const prompt = document.getElementById('waiting-sound');
          const box = prompt.getBoundingClientRect();
          return {
            state: window.__player?.state,
            prompt: prompt.hidden ? null : prompt.textContent,
            at: [box.left + box.width / 2, box.top + box.height / 2],
          };
        })()`);
      return { chrome, read };
    };

    const blocked = await open(false);
    const asking = await waitFor(async () => {
      const view = await blocked.read();
      return view.prompt && view;
    }, 'the sound prompt');
    assert.match(asking.prompt, /^Turn on sound/);

    const [x, y] = asking.at;
    for (const type of ['mousePressed', 'mouseReleased']) {
      await blocked.chrome.page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
    await waitFor(async () => /^Sound is on/.test((await blocked.read()).prompt ?? ''), 'sound to be allowed');

    const allowed = await open(true);
    await waitFor(async () => (await allowed.read()).state === 'waiting-first', 'the second player');

    await cli(['add', '-'], { outline: OUTLINE, scenes: SCENES.slice(0, 1) });
    for (const player of [blocked, allowed]) {
      await waitFor(async () => ['playing', 'holding'].includes((await player.read()).state), 'playback without a Play click');
    }
    assert.equal((await allowed.read()).prompt, null);
  });
});
