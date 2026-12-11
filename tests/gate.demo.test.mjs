import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGate, SCENE_TYPES } from '../plugin/lib/gate/index.mjs';
import { createVoice } from '../plugin/lib/voice/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_FILM_PATH = path.resolve(__dirname, '../plugin/demo/film.json');
const DEMO_REPO_DIR = path.resolve(__dirname, '../plugin/demo/sample-repo');

let tempDir;
let voice;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-gate-demo-'));
  voice = await createVoice({
    engine: 'fake',
    cacheDir: path.join(tempDir, 'cache'),
  });
});

after(async () => {
  if (voice) await voice.close();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('demo film & sample-repo', () => {
  it('validates all demo scenes through the real gate + fake voice with 0 errors and 0 warnings', async () => {
    const demo = JSON.parse(fs.readFileSync(DEMO_FILM_PATH, 'utf8'));
    assert.ok(demo.scenes.length >= 9 && demo.scenes.length <= 12, `Expected 9-12 scenes, got ${demo.scenes.length}`);

    // Verify all 10 scene types are covered
    const usedTypes = new Set(demo.scenes.map((s) => s.type));
    for (const type of SCENE_TYPES) {
      assert.ok(usedTypes.has(type), `Demo film missing scene type "${type}"`);
    }

    const audioDir = path.join(tempDir, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    const film = {
      id: 'demo-film',
      title: demo.title,
      subtitle: demo.subtitle,
      root: DEMO_REPO_DIR,
      outline: demo.outline,
      scenes: [],
    };

    const gate = createGate({
      film,
      voice,
      layout: { mode: 'static', async check() { return { issues: [] }; } },
    });

    for (const scene of demo.scenes) {
      const res = await gate.checkScene(scene, { audioDir });
      assert.deepEqual(res.errors, [], `Scene ${scene.id} failed gate: ${JSON.stringify(res.errors)}`);
      assert.deepEqual(res.warnings, [], `Scene ${scene.id} had warnings: ${JSON.stringify(res.warnings)}`);
      assert.equal(res.ok, true);
      film.scenes.push(res.record);
    }

    const fin = gate.checkFinish(film);
    assert.deepEqual(fin.errors, [], `checkFinish errors: ${JSON.stringify(fin.errors)}`);
    assert.deepEqual(fin.warnings, [], `checkFinish warnings: ${JSON.stringify(fin.warnings)}`);
    assert.equal(fin.ok, true);
  });
});
