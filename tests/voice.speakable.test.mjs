import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { speakable } from '../plugin/lib/voice/speakable.mjs';

describe('voice/speakable', () => {
  it('strips backticks, drops trailing (), splits snake_case and camelCase, and says slash in paths', () => {
    const input = 'Call `createVoice()` inside `plugin/lib/say_engine.mjs` for `HTTPServer`.';
    const { text, warnings } = speakable(input);

    assert.equal(
      text,
      'Call create Voice inside plugin slash lib slash say engine.mjs for HTTP Server.'
    );
    assert.equal(warnings.length, 0);
  });

  it('handles leading-slash paths and SCREAMING_SNAKE_CASE', () => {
    const { text, warnings } = speakable('POST `/api/film` reads `LIVE_EXPLAINER_HOME`.');
    assert.equal(text, 'POST slash api slash film reads LIVE EXPLAINER HOME.');
    assert.equal(warnings.length, 0);
  });

  it('warns on URLs, hex hashes, and paths deeper than 3 segments without false positives on English words', () => {
    const urlRes = speakable('Visit https://example.com/docs/intro for details.');
    assert.equal(urlRes.warnings.length, 1);
    assert.equal(urlRes.warnings[0].code, 'voice.speakable');
    assert.equal(urlRes.warnings[0].kind, 'url');

    const hashRes = speakable('Commit e3b0c44298fc1c14 changed the router.');
    assert.equal(hashRes.warnings.length, 1);
    assert.equal(hashRes.warnings[0].kind, 'hash');

    const deepPathRes = speakable('Open `plugin/lib/voice/say.mjs` next.');
    assert.equal(deepPathRes.warnings.length, 1);
    assert.equal(deepPathRes.warnings[0].kind, 'deep-path');

    const cleanWordRes = speakable('The facade was effaced before the decade ended.');
    assert.equal(cleanWordRes.warnings.length, 0);
  });

  it('keeps plural initialisms whole instead of splitting them like camelCase', () => {
    assert.equal(speakable('The APIs, IDs and URLs differ.').text, 'The APIs, IDs and URLs differ.');
    assert.equal(speakable('Many APIs.').text, 'Many APIs.');
    // Real camelCase boundaries still split, including before a plural
    assert.equal(speakable('HTTPServer and HTTPServers').text, 'HTTP Server and HTTP Servers');
    assert.equal(speakable('userIDs').text, 'user IDs');
  });

  it('says paired initialisms such as I/O and CI/CD without the word slash', () => {
    assert.equal(speakable('Fast I/O, then CI/CD, then I/O!').text, 'Fast I O, then CI CD, then I O!');
    assert.equal(speakable('CI/CD runs here and I/O waits.').text, 'CI CD runs here and I O waits.');
    assert.equal(speakable('Is it I/O?').text, 'Is it I O?');
    // Ordinary paths and ratios keep their slashes
    assert.equal(speakable('Read/write and 24/7').text, 'Read slash write and 24 slash 7');
  });

  it('says paired initialisms the same way at the end of a sentence', () => {
    assert.equal(speakable('It handles I/O.').text, 'It handles I O.');
    assert.equal(speakable('We use CI/CD.').text, 'We use CI CD.');
    assert.equal(speakable('It runs over TCP/IP.').text, 'It runs over TCP IP.');
  });
});
