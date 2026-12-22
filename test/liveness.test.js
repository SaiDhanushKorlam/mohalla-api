import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, newSteps, startChallenge, takeChallenge, LIVENESS } from '../src/liveness.js';

const face = (o = {}) => ({ faces: 1, score: 0.95, faceWidth: 0.4, yaw: 0, mouth: 0.01, real: 0.9, live: 0.9, ...o });
const good = { center: face(), side: face({ yaw: 0.45 }), other_side: face({ yaw: -0.45 }), mouth: face({ mouth: 0.12 }) };
const run = (steps, over = {}, sims) => judge(steps, steps.map(s => over[s] ?? good[s]), sims ?? steps.map(() => 0.9));
const S = ['center', 'side', 'mouth', 'other_side'];

test('moves come in a random order, straight first, sides in pairs', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const s = newSteps();
    assert.equal(s[0], 'center');
    assert.equal(s.length, 4);
    assert.ok(s.indexOf('side') < s.indexOf('other_side'));
    seen.add(s.join());
  }
  assert.equal(seen.size, 3);
});

test('a real person doing every move passes, whichever way they turn first', () => {
  assert.deepEqual(run(S), { ok: true });
  assert.deepEqual(run(S, { side: face({ yaw: -0.4 }), other_side: face({ yaw: 0.4 }) }), { ok: true });
});

test('refusals', () => {
  assert.equal(run(S, { center: face({ faces: 0 }) }).code, 'no_face');
  assert.equal(run(S, { mouth: face({ faces: 2, mouth: 0.2 }) }).code, 'many_faces');
  assert.equal(run(S, { center: face({ faceWidth: 0.08 }) }).code, 'too_far');
  assert.equal(run(S, { center: face({ real: 0.2 }) }).code, 'not_real', 'printed photo or screen');
  assert.equal(run(S, { center: face({ live: 0.2 }) }).code, 'not_live');
  assert.equal(run(S, { center: face({ yaw: 0.5 }) }).code, 'not_center');
  assert.equal(run(S, { side: face({ yaw: 0.1 }) }).code, 'no_turn', 'a still photo cannot turn');
  assert.equal(run(S, { other_side: face({ yaw: 0.45 }) }).code, 'no_turn_back', 'same side twice');
  assert.equal(run(S, { mouth: face({ mouth: 0.02 }) }).code, 'mouth_closed');
  assert.equal(run(S, {}, [1, 0.9, 0.2, 0.9]).code, 'different_person');
  assert.equal(judge(S, [good.center], [1]).code, 'wrong_frames');
});

test('a challenge works once, for its owner, and tries are limited', () => {
  const c = startChallenge('alice');
  assert.equal(takeChallenge(c.challengeId, 'bob'), null);
  const c2 = startChallenge('alice');
  assert.ok(takeChallenge(c2.challengeId, 'alice'));
  assert.equal(takeChallenge(c2.challengeId, 'alice'), null);
  for (let i = 2; i < LIVENESS.attemptsPerHour; i++) assert.ok(startChallenge('alice'));
  assert.equal(startChallenge('alice'), null);
});
