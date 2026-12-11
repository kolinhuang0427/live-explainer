import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTempDir, createTempHome } from './helpers/temp-home.mjs';
import { parseCliArgs, getCommandHelp } from '../plugin/lib/cli.mjs';
import { collectDoctorReport } from '../plugin/lib/doctor.mjs';

const execFileAsync = promisify(execFile);

describe('core CLI parsing & standalone script', () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()();
  });

  it('parses all supported commands and flags cleanly', () => {
    const p1 = parseCliArgs([
      'start',
      '--title',
      'My Film',
      '--root',
      '.',
      '--voice',
      'fake',
      '--no-open',
      '--port',
      '0',
    ]);
    assert.equal(p1.command, 'start');
    assert.equal(p1.flags['--title'], 'My Film');
    assert.equal(p1.flags['--no-open'], true);
    assert.equal(p1.flags['--port'], 0);

    const p2 = parseCliArgs(['add', '--film', 'f1', '--after', 's01', '-']);
    assert.equal(p2.command, 'add');
    assert.equal(p2.flags['--film'], 'f1');
    assert.equal(p2.flags['--after'], 's01');
    assert.deepEqual(p2.positionals, ['-']);

    const p3 = parseCliArgs(['export', '--fps', '30', '--captions', 'off', '--out', 'out.mp4']);
    assert.equal(p3.command, 'export');
    assert.equal(p3.flags['--fps'], 30);
    assert.equal(p3.flags['--captions'], 'off');

    const pHelp = parseCliArgs(['schema', '--help']);
    assert.equal(pHelp.help, true);
    assert.equal(pHelp.command, 'schema');

    const pDoc = parseCliArgs(['doctor']);
    assert.equal(pDoc.command, 'doctor');
    assert.equal(pDoc.flags['--voices'], undefined);

    const pDocVoices = parseCliArgs(['doctor', '--voices']);
    assert.equal(pDocVoices.command, 'doctor');
    assert.equal(pDocVoices.flags['--voices'], true);

    assert.ok(getCommandHelp('doctor').includes('--voices'));
    assert.match(getCommandHelp('add'), /envelope[\s\S]*"outline"\?/);

    assert.throws(() => parseCliArgs(['bogus-cmd']), /Unknown command/);
    assert.throws(() => parseCliArgs(['constructor']), /Unknown command/);
    assert.throws(() => parseCliArgs(['toString']), /Unknown command/);
    assert.throws(() => parseCliArgs(['add', '--bogus', 'file.json']), /Unknown option/);
    assert.throws(() => parseCliArgs(['add', '--constructor', 'file.json']), /Unknown option/);
    assert.throws(() => parseCliArgs(['start', '--title', 'X', '--film', 'f1']), /Unknown option/);
  });

  it('caps doctor default macOS voices to <= 12 English best-tier-first and returns all with --voices (T1)', async () => {
    const home = createTempHome('lx-doc-unit-');
    cleanups.push(() => home.cleanup());

    const syntheticVoices = [
      { name: 'Amelie', locale: 'fr_CA', tier: 'standard' },
      { name: 'Albert', locale: 'en_US', tier: 'standard' },
      { name: 'Zarvox', locale: 'en_US', tier: 'standard' },
      { name: 'Alex', locale: 'en_US', tier: 'standard' },
      { name: 'Daniel', locale: 'en_GB', tier: 'standard' },
      { name: 'Samantha', locale: 'en_US', tier: 'standard' },
      { name: 'Karen', locale: 'en_AU', tier: 'standard' },
      { name: 'Moira', locale: 'en_IE', tier: 'standard' },
      { name: 'Rishi', locale: 'en_IN', tier: 'standard' },
      { name: 'Tessa', locale: 'en_ZA', tier: 'standard' },
      { name: 'Fred', locale: 'en_US', tier: 'standard' },
      { name: 'Ava (Enhanced)', locale: 'en_US', tier: 'enhanced' },
      { name: 'Zoe (Premium)', locale: 'en_US', tier: 'premium' },
      { name: 'Flo', locale: 'en_US', tier: 'standard' },
      { name: 'Reed', locale: 'en_US', tier: 'standard' },
      { name: 'Eddy', locale: 'en_GB', tier: 'standard' },
      { name: 'Sandy', locale: 'en_US', tier: 'standard' },
      { name: 'Shelley', locale: 'en_US', tier: 'standard' },
    ];

    const phononVoices = [
      { name: 'trevor', accent: 'American', gender: 'man' },
      { name: 'zoey', accent: 'American', gender: 'woman' },
    ];
    const fakeDetect = async () => ({
      defaultEngine: 'phonon',
      engines: { command: false, phonon: false, kokoro: false, say: true, none: true, fake: true },
      autoEngine: 'say',
      command: { configured: false, valid: false },
      phonon: { supported: true, installed: false, defaultVoice: 'trevor', voices: phononVoices },
      kokoro: { installed: false, modelsPresent: false, uvAvailable: false, dir: '', files: [] },
      say: {
        available: true,
        defaultVoice: 'Zoe (Premium)',
        voiceCount: syntheticVoices.length,
        voices: syntheticVoices,
      },
    });

    const compact = await collectDoctorReport({
      homeDir: home.dir,
      allVoices: false,
      detectVoiceCapabilitiesFn: fakeDetect,
    });
    assert.deepEqual(compact.tts.phonon.voices, ['trevor', 'zoey']);
    assert.equal(compact.tts.say.voiceCount, syntheticVoices.length);
    assert.equal(compact.tts.say.voices.length, 12);
    assert.equal(compact.tts.say.voicesTruncated, true);
    assert.equal(compact.tts.say.voices[0].name, 'Zoe (Premium)');
    assert.equal(compact.tts.say.voices[0].default, true);
    assert.equal(compact.tts.say.voices[1].name, 'Ava (Enhanced)');
    assert.equal(compact.tts.say.voices[2].name, 'Samantha');
    assert.equal(compact.tts.say.voices[3].name, 'Daniel');
    assert.ok(compact.tts.say.voices.every((v) => /^en/i.test(v.locale)));
    assert.ok(Buffer.byteLength(JSON.stringify(compact), 'utf8') < 4096);

    const full = await collectDoctorReport({
      homeDir: home.dir,
      allVoices: true,
      detectVoiceCapabilitiesFn: fakeDetect,
    });
    assert.deepEqual(full.tts.phonon.voices, phononVoices);
    assert.equal(full.tts.say.voiceCount, syntheticVoices.length);
    assert.equal(full.tts.say.voices.length, syntheticVoices.length);
    assert.equal(full.tts.say.voicesTruncated, false);
    assert.equal(
      full.tts.say.voices.filter((v) => v.default === true).map((v) => v.name).join(','),
      'Zoe (Premium)'
    );
  });

  it('runs plugin/scripts/live-explainer standalone when copied without parent package.json', async () => {
    const tmp = createTempDir('lx-standalone-');
    cleanups.push(() => tmp.cleanup());

    // Copy only scripts/ and lib/ (no package.json in tmp!)
    const pluginSrc = path.resolve('plugin');
    const pluginCopy = path.join(tmp.dir, 'plugin');
    fs.cpSync(path.join(pluginSrc, 'scripts'), path.join(pluginCopy, 'scripts'), {
      recursive: true,
    });
    fs.cpSync(path.join(pluginSrc, 'lib'), path.join(pluginCopy, 'lib'), {
      recursive: true,
    });

    const binPath = path.join(pluginCopy, 'scripts', 'live-explainer');
    const { stdout } = await execFileAsync(binPath, ['--help'], {
      cwd: tmp.dir,
      env: { ...process.env, LIVE_EXPLAINER_HOME: tmp.dir, LIVE_EXPLAINER_NO_OPEN: '1' },
    });
    assert.ok(stdout.includes('Usage: live-explainer'));
  });
});
