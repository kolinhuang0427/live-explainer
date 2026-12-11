import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildProjectDigest } from '../plugin/lib/digest.mjs';
import { createTempDir } from './helpers/temp-home.mjs';

describe('project digest returned by start', () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()();
  });

  function project(files) {
    const tmp = createTempDir('lx-digest-');
    cleanups.push(() => tmp.cleanup());
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmp.dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp.dir, rel), text);
    }
    return tmp.dir;
  }

  it('returns the README, the manifest and a sorted file list', () => {
    const root = project({
      'README.md': '# Tiny\r\n\r\nA tiny service.\r\n',
      'package.json': '{"name":"tiny"}',
      'src/server.mjs': 'x'.repeat(2048),
      'src/lib/store.mjs': '1',
    });
    assert.deepEqual(buildProjectDigest(root), {
      overview: { file: 'README.md', text: '# Tiny\n\nA tiny service.' },
      manifest: { file: 'package.json', text: '{"name":"tiny"}' },
      files: ['package.json (15 B)', 'README.md (27 B)', 'src/', 'src/lib/', 'src/lib/store.mjs (1 B)', 'src/server.mjs (2.0 KB)'],
      filesTruncated: false,
    });
  });

  it('prefers an architecture document over a nested README when the root has none', () => {
    const root = project({ 'plugin/README.md': 'plugin', 'docs/ARCHITECTURE.md': 'the design', 'docs/notes.md': 'n' });
    assert.deepEqual(buildProjectDigest(root).overview, { file: 'docs/ARCHITECTURE.md', text: 'the design' });
    assert.equal(buildProjectDigest(project({ 'a.txt': 'a' })).overview, null);
  });

  it('leaves out hidden, generated, sensitive and linked files', () => {
    const root = project({
      'src/app.js': '1',
      '.env': 'KEY=1',
      '.git/config': 'x',
      'node_modules/a/index.js': '1',
      'deploy.pem': 'x',
      'config/credentials.json': '{}',
    });
    fs.symlinkSync('/etc', path.join(root, 'linked'));
    assert.deepEqual(buildProjectDigest(root).files, ['config/', 'src/', 'src/app.js (1 B)']);
  });

  it('stays small for large projects and covers the top level first', () => {
    const files = { 'README.md': 'long '.repeat(5000), 'zz-last.txt': '1' };
    for (let i = 0; i < 300; i++) files[`aaa/file-${String(i).padStart(3, '0')}.js`] = '1';
    files['a/b/c/d/deep.js'] = '1';
    const digest = buildProjectDigest(project(files));
    assert.equal(digest.filesTruncated, true);
    assert.equal(digest.files.length, 120);
    assert.ok(digest.files.some((f) => f.startsWith('zz-last.txt')));
    assert.ok(JSON.stringify(digest).length < 12_000);
  });
});
