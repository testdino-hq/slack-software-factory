// Quiet time counts only while awake: a laptop lid closed for an hour must not end a run on waking.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quietTimer } from '../../src/core/quiet.mts';

const STEP = 30_000;
const LIMIT = 30 * 60_000;
// A clock moved by hand, and no real timer: the test calls tick as the interval would.
const clocked = () => {
  let at = 1_000_000;
  let stuck = 0;
  const timer = quietTimer(LIMIT, () => (stuck += 1), STEP, () => at, () => undefined);
  return { timer, stuck: () => stuck, pass: (ms: number) => { at += ms; timer.tick(); }, awake: (ms: number) => { for (let gone = 0; gone < ms; gone += STEP) { at += STEP; timer.tick(); } } };
};

test('a run quiet for the limit while the machine is awake is taken for stuck, once', () => {
  const c = clocked();
  c.awake(LIMIT - STEP);
  assert.equal(c.stuck(), 0);
  c.awake(STEP);
  assert.equal(c.stuck(), 1);
  c.awake(5 * STEP);
  assert.equal(c.stuck(), 1);
});

test('the time the machine slept does not count, and the run goes on after waking', () => {
  const c = clocked();
  c.awake(10 * 60_000);
  c.pass(46 * 60_000); // the lid closed: the next step comes 46 minutes late
  assert.equal(c.stuck(), 0, 'not ended on waking');
  assert.ok(c.timer.quietMs() <= 10 * 60_000 + 2 * STEP);
  c.awake(19 * 60_000 - 2 * STEP);
  assert.equal(c.stuck(), 0);
  c.awake(2 * STEP);
  assert.equal(c.stuck(), 1, 'quiet for the limit in awake time all the same');
});

test('a word from the run starts the count again', () => {
  const c = clocked();
  c.awake(LIMIT - STEP);
  c.timer.reset();
  c.awake(LIMIT - STEP);
  assert.equal(c.stuck(), 0);
});
