import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp } from '../src/server.mjs';

let tempDir;
let app;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinylink-test-'));
  app = await startApp({ port: 0, dataDir: tempDir });
});

after(async () => {
  if (app) await app.close();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('tinylink service', () => {
  it('shortens URLs idempotently, redirects, and tracks stats', async () => {
    const res1 = await fetch(`${app.baseUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/docs' }),
    });
    assert.equal(res1.status, 201);
    const body1 = await res1.json();
    assert.equal(body1.code.length, 7);
    assert.equal(body1.created, true);

    const res2 = await fetch(`${app.baseUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/docs' }),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.code, body1.code);
    assert.equal(body2.created, false);

    const redir = await fetch(`${app.baseUrl}/${body1.code}`, { redirect: 'manual' });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get('location'), 'https://example.com/docs');

    const stats = await fetch(`${app.baseUrl}/stats/${body1.code}`).then((r) => r.json());
    assert.equal(stats.hits, 1);
  });

  it('rejects non-http URLs and reloads persisted links on restart', async () => {
    const bad = await fetch(`${app.baseUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    });
    assert.equal(bad.status, 400);

    await app.close();
    app = await startApp({ port: 0, dataDir: tempDir });
    assert.equal(app.store.size(), 1);
  });
});
