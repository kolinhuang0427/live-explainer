import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSensitiveRoot, validateGrounding } from '../plugin/lib/gate/grounding.mjs';

let tempDir;
let repoDir;
let outsideDir;

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-gate-grounding-'));
  repoDir = path.join(tempDir, 'repo');
  outsideDir = path.join(tempDir, 'outside');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.aws'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.gnupg'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'src', 'app.mjs'),
    [
      'import http from "node:http";',
      'export function startServer(port) {',
      '  const srv = http.createServer();',
      '  return srv.listen(port);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'wide.mjs'),
    `\t${'a'.repeat(91)}\n`,
    'utf8',
  );

  // Sensitive files
  fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(repoDir, '.env.local'), 'SECRET=2\n');
  fs.writeFileSync(path.join(repoDir, '.envrc'), 'export TOKEN=1\n');
  fs.writeFileSync(path.join(repoDir, '.env-prod'), 'KEY=3\n');
  fs.mkdirSync(path.join(repoDir, '.envoy'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.envoy', 'config.js'), 'export const envoy = true;\n');
  fs.mkdirSync(path.join(repoDir, 'secret-santa'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'secret-santa', 'app.js'), 'export const gift = 1;\n');
  fs.writeFileSync(
    path.join(repoDir, 'src', 'bom.mjs'),
    '\uFEFFexport const first = 1;\nexport const second = 2;\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'bidi.mjs'),
    'const ok = 1;\nconst bad = "user\u202Eadmin";\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'cert.pem'), 'pem\n');
  fs.writeFileSync(path.join(repoDir, 'priv.key'), 'key\n');
  fs.writeFileSync(path.join(repoDir, 'bundle.p12'), 'p12\n');
  fs.writeFileSync(path.join(repoDir, 'bundle.pfx'), 'pfx\n');
  fs.writeFileSync(path.join(repoDir, 'id_rsa'), 'rsa\n');
  fs.writeFileSync(path.join(repoDir, 'id_ed25519.pub'), 'ed\n');
  fs.writeFileSync(path.join(repoDir, 'app.keystore'), 'ks\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'my-secret.txt'), 'sec\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'credentials.json'), '{}\n');
  fs.writeFileSync(path.join(repoDir, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(repoDir, '.ssh', 'config'), 'Host *\n');
  fs.writeFileSync(path.join(repoDir, '.aws', 'config'), '[default]\n');
  fs.writeFileSync(path.join(repoDir, '.gnupg', 'pubring.kbx'), 'gpg\n');

  // Binary, invalid UTF-8, >1MB
  fs.writeFileSync(path.join(repoDir, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
  fs.writeFileSync(path.join(repoDir, 'badutf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
  fs.writeFileSync(path.join(repoDir, 'big.txt'), Buffer.alloc(1024 * 1024 + 10, 0x61));

  // Outside file & symlinks
  fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'secret outside\n');
  fs.symlinkSync(path.join(outsideDir, 'leak.txt'), path.join(repoDir, 'src', 'escape-link.txt'));
  fs.symlinkSync(path.join(repoDir, '.env'), path.join(repoDir, 'src', 'env-link.txt'));
});

after(() => {
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('gate grounding', () => {
  it('rejects file references when film has no root', () => {
    const res = validateGrounding(
      {
        type: 'code',
        source: { file: 'src/app.mjs', start: 1, end: 5 },
        beats: [{ say: 'Look at how the server starts here.', focus: 'all' }],
      },
      { id: 'f1', title: 'Test', root: null },
    );
    assert.equal(res.errors[0].code, 'grounding.no-root');
    assert.equal(res.errors[0].path, '/source/file');
  });

  it('rejects path traversal, outside absolute paths, and symlink escapes', () => {
    const film = { id: 'f1', title: 'Test', root: repoDir };

    let res = validateGrounding(
      {
        type: 'code',
        source: { file: '../outside/leak.txt', start: 1, end: 1 },
        beats: [{ say: 'Trying to traverse out of root.', focus: 'all' }],
      },
      film,
    );
    assert.equal(res.errors[0].code, 'grounding.path-traversal');

    res = validateGrounding(
      {
        type: 'code',
        source: { file: path.join(outsideDir, 'leak.txt'), start: 1, end: 1 },
        beats: [{ say: 'Trying an absolute path outside root.', focus: 'all' }],
      },
      film,
    );
    assert.equal(res.errors[0].code, 'grounding.outside-root');

    res = validateGrounding(
      {
        type: 'code',
        source: { file: 'src/escape-link.txt', start: 1, end: 1 },
        beats: [{ say: 'Following a symlink that escapes the root.', focus: 'all' }],
      },
      film,
    );
    assert.equal(res.errors[0].code, 'grounding.symlink-escape');
  });

  it('rejects all sensitive filename patterns and symlinks to sensitive files', () => {
    const film = { id: 'f1', title: 'Test', root: repoDir };
    const sensitiveFiles = [
      '.env',
      '.env.local',
      '.envrc',
      '.env-prod',
      'cert.pem',
      'priv.key',
      'bundle.p12',
      'bundle.pfx',
      'id_rsa',
      'id_ed25519.pub',
      'app.keystore',
      'src/my-secret.txt',
      'src/credentials.json',
      '.git/config',
      '.ssh/config',
      '.aws/config',
      '.gnupg/pubring.kbx',
      'src/env-link.txt',
    ];

    for (const file of sensitiveFiles) {
      const res = validateGrounding(
        {
          type: 'code',
          source: { file, start: 1, end: 1 },
          beats: [{ say: 'Attempting to read a sensitive file.', focus: 'all' }],
        },
        film,
      );
      assert.equal(res.errors[0].code, 'grounding.sensitive', `Expected grounding.sensitive for ${file}`);
    }
  });

  it('rejects missing files, directories for source, >1MB, NUL bytes, invalid UTF-8, out-of-range lines, >92 cols', () => {
    const film = { id: 'f1', title: 'Test', root: repoDir };

    const cases = [
      { file: 'src/missing.mjs', code: 'grounding.not-found', path: '/source/file' },
      { file: 'src', code: 'grounding.not-regular-file', path: '/source/file' },
      { file: 'big.txt', code: 'grounding.file-too-large', path: '/source/file' },
      { file: 'bin.dat', code: 'grounding.binary-file', path: '/source/file' },
      { file: 'badutf8.txt', code: 'grounding.invalid-utf8', path: '/source/file' },
      { file: 'src/app.mjs', start: 1, end: 6, code: 'grounding.line-range', path: '/source/end' },
      { file: 'src/app.mjs', start: 9, end: 10, code: 'grounding.line-range', path: '/source/start' },
      { file: 'src/wide.mjs', start: 1, end: 1, code: 'grounding.line-too-long', path: '/source' },
    ];

    for (const c of cases) {
      const res = validateGrounding(
        {
          type: 'code',
          source: { file: c.file, start: c.start ?? 1, end: c.end ?? 1 },
          beats: [{ say: 'Checking source file validation edge cases.', focus: 'all' }],
        },
        film,
      );
      assert.equal(res.errors[0].code, c.code, `Failed for ${c.file}`);
      assert.equal(res.errors[0].path, c.path, `Wrong path for ${c.file}`);
    }
  });

  it('reads exact lines from disk, infers language, and warns on unshown backticked identifiers', () => {
    const film = { id: 'f1', title: 'Test', root: repoDir };

    const res = validateGrounding(
      {
        type: 'code',
        source: { file: 'src/app.mjs', start: 2, end: 5 },
        beats: [
          {
            say: 'Here `startServer()` calls `missingHelper` to bind the socket.',
            focus: [2, 4],
            note: 'Uses `http` from outside range',
          },
        ],
      },
      film,
    );

    assert.deepEqual(res.errors, []);
    assert.equal(res.sourcePatch.language, 'javascript');
    assert.equal(
      res.sourcePatch.text,
      [
        'export function startServer(port) {',
        '  const srv = http.createServer();',
        '  return srv.listen(port);',
        '}',
      ].join('\n'),
    );
    // `startServer()` matches `startServer`, `http` appears on line 3, only `missingHelper` is unshown!
    assert.equal(res.warnings.length, 1);
    assert.equal(res.warnings[0].code, 'grounding.identifier-not-shown');
    assert.equal(res.warnings[0].path, '/beats/0/say');
  });

  it('grounds filetree (allowing directories) and diagram node.file references', () => {
    const film = { id: 'f1', title: 'Test', root: repoDir };

    const ftOk = validateGrounding(
      {
        type: 'filetree',
        label: 'repo',
        entries: [{ path: 'src' }, { path: 'src/' }, { path: 'src/app.mjs' }],
        beats: [{ say: 'Here is the source directory layout.', focus: 'all' }],
      },
      film,
    );
    assert.deepEqual(ftOk.errors, []);
    assert.deepEqual(ftOk.filetreePatch, [true, true, false]);

    const ftFileSlash = validateGrounding(
      {
        type: 'filetree',
        label: 'repo',
        entries: [{ path: 'src' }, { path: 'src/app.mjs/' }],
        beats: [{ say: 'Checking trailing slash on a regular file.', focus: 'all' }],
      },
      film,
    );
    assert.equal(ftFileSlash.errors[0].code, 'grounding.not-directory');
    assert.equal(ftFileSlash.errors[0].path, '/entries/1/path');

    const dgBad = validateGrounding(
      {
        type: 'diagram',
        direction: 'lr',
        nodes: [
          { id: 'a', label: 'App', file: 'src/app.mjs' },
          { id: 'b', label: 'Ghost', file: 'src/ghost.mjs' },
        ],
        edges: [{ from: 'a', to: 'b' }],
        beats: [{ say: 'Showing two modules.', reveal: ['a', 'b'] }],
      },
      film,
    );
    assert.equal(dgBad.errors[0].code, 'grounding.not-found');
    assert.equal(dgBad.errors[0].path, '/nodes/1/file');
  });

  it('rejects bidi controls in source code with grounding.bidi-control at /source (A7)', () => {
    const film = { id: 'f1', title: 'Test', root: repoDir };
    const res = validateGrounding(
      {
        type: 'code',
        source: { file: 'src/bidi.mjs', start: 1, end: 2 },
        beats: [{ say: 'Checking bidi control detection in source.', focus: 'all' }],
      },
      film,
    );
    assert.equal(res.errors[0].code, 'grounding.bidi-control');
    assert.equal(res.errors[0].path, '/source');
    assert.match(res.errors[0].message, /U\+202E/);
  });

  it('detects sensitive root directories via isSensitiveRoot and allows secret-santa/.envoy (R8)', () => {
    assert.equal(isSensitiveRoot(path.join(repoDir, '.ssh')).sensitive, true);
    assert.equal(isSensitiveRoot(path.join(repoDir, '.aws')).sensitive, true);
    assert.equal(isSensitiveRoot(path.join(repoDir, '.gnupg')).sensitive, true);
    assert.equal(isSensitiveRoot(path.join(repoDir, '.git')).sensitive, true);
    assert.equal(isSensitiveRoot(path.join(repoDir, 'src')).sensitive, false);
    assert.equal(isSensitiveRoot(path.join(repoDir, 'secret-santa')).sensitive, false);
    assert.equal(isSensitiveRoot(path.join(repoDir, '.envoy')).sensitive, false);

    for (const okFile of ['secret-santa/app.js', '.envoy/config.js']) {
      const res = validateGrounding(
        {
          type: 'code',
          source: { file: okFile, start: 1, end: 1 },
          beats: [{ say: 'Reading file under harmless directory name.', focus: 'all' }],
        },
        { id: 'f1', title: 'Test', root: repoDir },
      );
      assert.deepEqual(res.errors, [], `Expected ${okFile} to be allowed`);
    }
  });

  it('strips leading UTF-8 BOM from source files without triggering bidi-control (R6)', () => {
    const res = validateGrounding(
      {
        type: 'code',
        source: { file: 'src/bom.mjs', start: 1, end: 2 },
        beats: [{ say: 'Reading a UTF-8 file with a leading BOM.', focus: 'all' }],
      },
      { id: 'f1', title: 'Test', root: repoDir },
    );
    assert.deepEqual(res.errors, []);
    assert.equal(res.sourcePatch.text, 'export const first = 1;\nexport const second = 2;');
  });
});
