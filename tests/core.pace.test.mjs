import test from 'node:test';
import assert from 'node:assert/strict';
import { computePace } from '../plugin/lib/pace.mjs';

function pace(aheadMs, viewer = 'playing', extra = {}) {
  return computePace({ buffer: { readyMs: 120_000, aheadMs, viewer }, ...extra });
}

test('finished films need nothing more, whatever the buffer says', () => {
  assert.deepEqual(pace(0, 'holding', { finished: true }), {
    aheadMs: 0,
    viewer: 'holding',
    urgency: 'ok',
    advice: 'The film is finished; nothing more is needed.',
  });
});

test('no ready scenes is urgent for every viewer state', () => {
  for (const viewer of ['not-connected', 'waiting', 'paused', 'playing']) {
    const res = computePace({ buffer: { readyMs: 0, aheadMs: 0, viewer } });
    assert.equal(res.urgency, 'now', viewer);
    assert.equal(res.viewer, viewer);
    assert.equal(
      res.advice,
      'No scene is ready yet: send ONE short scene immediately, before any more reading.'
    );
  }
});

test('thresholds at 20 and 60 seconds', () => {
  assert.equal(pace(19_999).urgency, 'now');
  assert.equal(pace(20_000).urgency, 'soon');
  assert.equal(pace(59_999).urgency, 'soon');
  assert.equal(pace(60_000).urgency, 'ok');
  assert.equal(pace(60_000).aheadMs, 60_000);
});

test('advice names the seconds left and what to send', () => {
  assert.equal(
    pace(12_400).advice,
    'About 12 seconds of film are left: send ONE short scene immediately, before any more reading.'
  );
  assert.match(pace(1_200).advice, /^About 1 second of film is left:/);
  assert.equal(
    pace(45_900).advice,
    'About 45 seconds of film are left: send the next one or two scenes before doing deeper research.'
  );
  assert.equal(
    pace(90_000).advice,
    'About 90 seconds of film are left: there is time to read and write a full chapter (2–4 scenes).'
  );
});

test('a holding viewer is always urgent; paused and not-connected go by the film left', () => {
  const holding = pace(90_000, 'holding');
  assert.equal(holding.urgency, 'now');
  assert.match(holding.advice, /^The viewer has caught up and is waiting: send ONE short scene immediately/);

  for (const viewer of ['paused', 'not-connected']) {
    assert.equal(pace(19_999, viewer).urgency, 'now');
    assert.equal(pace(30_000, viewer).urgency, 'soon');
    assert.equal(pace(90_000, viewer).urgency, 'ok');
  }
});

test('suggests finishing once every chapter has a scene, unless something was rejected', () => {
  const covered = { allChaptersCovered: true };
  assert.match(pace(10_000, 'playing', covered).advice, /send ONE short scene.* run `finish` now\.$/);
  assert.match(pace(90_000, 'playing', covered).advice, /run `finish` now\.$/);
  assert.doesNotMatch(pace(90_000).advice, /finish/);
  assert.doesNotMatch(pace(90_000, 'playing', { ...covered, rejected: { id: 'a' } }).advice, /finish/);
});

test('a rejected scene comes first at every urgency', () => {
  assert.equal(
    pace(5_000, 'playing', { rejected: { id: 's02-flow' } }).advice,
    'Fix the rejected scene "s02-flow" first and resend it with any skipped scenes, before any more reading. About 5 seconds of film are left.'
  );
  assert.match(pace(40_000, 'playing', { rejected: { id: null } }).advice, /^Fix the rejected scene first /);
  const relaxed = pace(90_000, 'playing', { rejected: { id: 'a' } });
  assert.equal(relaxed.urgency, 'ok');
  assert.match(relaxed.advice, /^Fix the rejected scene "a" first /);
  assert.match(
    computePace({ buffer: { readyMs: 0, aheadMs: 0, viewer: 'waiting' }, rejected: { id: 'a' } }).advice,
    /^Fix .* No scene is ready yet\.$/
  );
});
