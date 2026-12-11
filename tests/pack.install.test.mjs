import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { getVoiceSetupPlan } from '../plugin/lib/voice/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const INSTALLER = path.join(ROOT, 'install.mjs');

function runInstaller(args) {
  const res = spawnSync(process.execPath, [INSTALLER, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  let json = null;
  if (res.stdout.trim()) {
    json = JSON.parse(res.stdout.trim());
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

describe('install.mjs', () => {
  let tmpRoot;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-install-test-'));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('exits 2, prints detected hosts and usage, and writes nothing when no host flag is given', () => {
    const home = path.join(tmpRoot, 'no-host');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

    const res = runInstaller(['--home', home]);
    assert.equal(res.status, 2);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, 'no-host-selected');
    assert.match(res.stderr, /Detected hosts:/);
    assert.match(res.stderr, /Usage:/);
    assert.equal(res.json.detected.find((d) => d.id === 'claude').detected, true);
    assert.equal(res.json.detected.find((d) => d.id === 'codex').detected, false);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'live-explainer')), false);
  });

  it('installs to --claude, --codex, and --antigravity paths and replaces {{SKILL_DIR}}', () => {
    const home = path.join(tmpRoot, 'hosts-copy');
    fs.mkdirSync(home, { recursive: true });

    const cases = [
      { flag: '--claude', rel: path.join('.claude', 'skills', 'live-explainer') },
      { flag: '--codex', rel: path.join('.codex', 'skills', 'live-explainer') },
      { flag: '--antigravity', rel: path.join('.gemini', 'skills', 'live-explainer') },
      { flag: '--antigravity', rel: path.join('.agents', 'skills', 'live-explainer') },
    ];

    for (const c of cases) {
      const res = runInstaller([c.flag, '--home', home]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.json.ok, true);

      const target = path.join(home, c.rel);
      assert.equal(fs.existsSync(path.join(target, '.live-explainer-install.json')), true);
      const skillMd = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
      assert.equal(skillMd.includes('{{SKILL_DIR}}'), false);
      assert.equal(skillMd.includes(`${target}/scripts/live-explainer`), true);
      assert.doesNotMatch(skillMd, /If \/[^\n]*was not substituted/);
      assert.ok(skillMd.includes('placeholder in double braces'));

      const refsDir = path.join(target, 'references');
      if (fs.existsSync(refsDir)) {
        for (const f of fs.readdirSync(refsDir)) {
          if (f.endsWith('.md')) {
            const content = fs.readFileSync(path.join(refsDir, f), 'utf8');
            assert.equal(content.includes('{{SKILL_DIR}}'), false);
          }
        }
      }
    }
  });

  it('--dry-run writes nothing to disk', () => {
    const home = path.join(tmpRoot, 'dry-run');
    fs.mkdirSync(home, { recursive: true });

    const res = runInstaller(['--all', '--dry-run', '--home', home]);
    assert.equal(res.status, 0);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.dryRun, true);
    assert.equal(res.json.results.length, 4);
    assert.equal(fs.existsSync(path.join(home, '.claude')), false);
    assert.equal(fs.existsSync(path.join(home, '.codex')), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
    assert.equal(fs.existsSync(path.join(home, '.agents')), false);
  });

  it('points at the one-time default-voice setup after an install, and stays quiet once it is done', () => {
    const home = path.join(tmpRoot, 'voice-hint');
    fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env };
    delete env.LIVE_EXPLAINER_HOME;
    const run = (args) => {
      const res = spawnSync(process.execPath, [INSTALLER, ...args, '--home', home], {
        cwd: ROOT,
        encoding: 'utf8',
        env,
      });
      return { status: res.status, stderr: res.stderr, json: JSON.parse(res.stdout.trim()) };
    };
    const target = path.join(home, '.claude', 'skills', 'live-explainer');
    // Phonon where it has a build for this machine, Kokoro elsewhere; the notice names the one setup-voice installs
    const plan = getVoiceSetupPlan();

    const dry = run(['--claude', '--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal('voiceSetup' in dry.json, false);

    const inst = run(['--claude']);
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(inst.json.voiceSetup, path.join(target, 'scripts', plan.command));
    assert.ok(inst.stderr.includes(`[voice] ${plan.label} is the default narrator.`), inst.stderr);
    assert.ok(inst.stderr.includes(`(${plan.sizeLabel})`), inst.stderr);
    assert.ok(inst.stderr.includes('setup-voice'), inst.stderr);

    const voiceDir = path.join(home, '.live-explainer', 'voices', plan.engine);
    fs.mkdirSync(voiceDir, { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'runtime.json'), '{}\n', 'utf8');
    const again = run(['--claude']);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.json.results[0].status, 'updated');
    assert.equal('voiceSetup' in again.json, false);
    assert.doesNotMatch(again.stderr, /\[voice\]/);

    const uninst = run(['--claude', '--uninstall']);
    assert.equal(uninst.status, 0, uninst.stderr);
    assert.equal('voiceSetup' in uninst.json, false);
  });

  it('--antigravity covers both the agy CLI folder and the desktop app folder, and uninstalls both', () => {
    const home = path.join(tmpRoot, 'antigravity-both');
    const sibling = path.join(home, '.agents', 'skills', 'other-skill');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'SKILL.md'), '# Other\n', 'utf8');

    const cliTarget = path.join(home, '.gemini', 'skills', 'live-explainer');
    const appTarget = path.join(home, '.agents', 'skills', 'live-explainer');

    const inst = runInstaller(['--antigravity', '--home', home]);
    assert.equal(inst.status, 0, inst.stderr);
    assert.deepEqual(
      inst.json.results.map((r) => [r.host, r.target, r.status]),
      [
        ['antigravity', cliTarget, 'installed'],
        ['antigravity', appTarget, 'installed'],
      ]
    );
    for (const target of [cliTarget, appTarget]) {
      const skillMd = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
      assert.equal(skillMd.includes(`${target}/scripts/live-explainer`), true);
    }
    assert.equal(fs.existsSync(path.join(home, '.claude')), false);
    assert.equal(fs.existsSync(path.join(home, '.codex')), false);

    const again = runInstaller(['--antigravity', '--home', home]);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(again.json.results.map((r) => r.status), ['updated', 'updated']);

    const uninst = runInstaller(['--antigravity', '--uninstall', '--home', home]);
    assert.equal(uninst.status, 0, uninst.stderr);
    assert.equal(fs.existsSync(cliTarget), false);
    assert.equal(fs.existsSync(appTarget), false);
    assert.equal(fs.existsSync(path.join(sibling, 'SKILL.md')), true);
  });

  it('refuses to overwrite or uninstall an existing folder without marker unless --force is given', () => {
    const home = path.join(tmpRoot, 'no-marker');
    const target = path.join(home, '.claude', 'skills', 'live-explainer');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'custom.txt'), 'keep me', 'utf8');

    const resInstall = runInstaller(['--claude', '--home', home]);
    assert.equal(resInstall.status, 1);
    assert.equal(resInstall.json.ok, false);
    assert.equal(resInstall.json.results[0].status, 'refused');
    assert.equal(fs.existsSync(path.join(target, 'custom.txt')), true);

    const resUninstall = runInstaller(['--claude', '--uninstall', '--home', home]);
    assert.equal(resUninstall.status, 1);
    assert.equal(resUninstall.json.ok, false);
    assert.equal(resUninstall.json.results[0].status, 'refused');
    assert.equal(fs.existsSync(path.join(target, 'custom.txt')), true);

    const resForce = runInstaller(['--claude', '--force', '--home', home]);
    assert.equal(resForce.status, 0);
    assert.equal(resForce.json.ok, true);
    assert.equal(fs.existsSync(path.join(target, 'custom.txt')), false);
    assert.equal(fs.existsSync(path.join(target, '.live-explainer-install.json')), true);
  });

  it('--uninstall removes only what it installed and leaves sibling skills untouched', () => {
    const home = path.join(tmpRoot, 'uninstall-clean');
    const sibling = path.join(home, '.claude', 'skills', 'other-skill');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'SKILL.md'), '# Other\n', 'utf8');

    const inst = runInstaller(['--all', '--home', home]);
    assert.equal(inst.status, 0);

    const uninst = runInstaller(['--claude', '--codex', '--uninstall', '--home', home]);
    assert.equal(uninst.status, 0);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'live-explainer')), false);
    assert.equal(fs.existsSync(path.join(home, '.codex', 'skills', 'live-explainer')), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'skills', 'live-explainer')), true);
    assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'live-explainer')), true);
    assert.equal(fs.existsSync(path.join(sibling, 'SKILL.md')), true);
  });

  it('--link symlinks plugin/, writes sibling marker without mutating source plugin/, and cleans both on uninstall', () => {
    const home = path.join(tmpRoot, 'link-mode');
    fs.mkdirSync(home, { recursive: true });

    const sourceSkillBefore = fs.readFileSync(path.join(ROOT, 'plugin', 'SKILL.md'), 'utf8');
    const res = runInstaller(['--claude', '--link', '--home', home]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.results[0].status, 'linked');
    assert.equal(res.json.results[0].skillDirReplaced, false);

    const target = path.join(home, '.claude', 'skills', 'live-explainer');
    const marker = path.join(home, '.claude', 'skills', '.live-explainer-install.json');
    assert.equal(res.json.results[0].markerPath, marker);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(target), fs.realpathSync(path.join(ROOT, 'plugin')));
    assert.equal(fs.existsSync(marker), true);
    const markerJson = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(markerJson.mode, 'link');
    assert.equal(markerJson.host, 'claude');

    assert.equal(fs.existsSync(path.join(ROOT, 'plugin', '.live-explainer-install.json')), false);
    assert.equal(fs.readFileSync(path.join(ROOT, 'plugin', 'SKILL.md'), 'utf8'), sourceSkillBefore);

    const uninst = runInstaller(['--claude', '--uninstall', '--home', home]);
    assert.equal(uninst.status, 0);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'plugin', 'SKILL.md')), true);
  });

  it('installed CLI is executable and runs doctor against temp LIVE_EXPLAINER_HOME', (t) => {
    const sourceCli = path.join(ROOT, 'plugin', 'scripts', 'live-explainer');
    if (!fs.existsSync(sourceCli)) {
      t.skip('plugin/scripts/live-explainer not yet created by @core');
      return;
    }

    const home = path.join(tmpRoot, 'run-doctor');
    const lxHome = path.join(tmpRoot, 'lx-home');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(lxHome, { recursive: true });

    const res = runInstaller(['--claude', '--home', home]);
    assert.equal(res.status, 0);

    const installedCli = path.join(home, '.claude', 'skills', 'live-explainer', 'scripts', 'live-explainer');
    const mode = fs.statSync(installedCli).mode;
    assert.notEqual(mode & 0o100, 0, 'installed CLI must be executable');

    const out = execFileSync(installedCli, ['doctor'], {
      env: { ...process.env, LIVE_EXPLAINER_HOME: lxHome },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, true);
  });
});
