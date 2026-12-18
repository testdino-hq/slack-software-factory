// Findings told to a run: confirmed then reported, newest first, as many as fit; a task gets confirmed only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findingsForRun } from '../../src/knowledge/render.mts';
import type { Entry } from '../../src/knowledge/types.mts';

const finding = (n: number, state: Entry['state'] = 'proposed', kind: Entry['kind'] = 'finding', words = 'says something is wrong here'): Entry => ({
  id: `k${n}`, kind, repos: ['repo'], text: `finding number ${n} ${words}`, evidence: [], state, history: [],
});
const told = (text: string): string[] => [...text.matchAll(/^- \[(k\d+)\] repo \((\w+)\)/gm)].map((m) => `${m[1]} ${m[2]}`);

test('confirmed findings come first, then reported ones, newest first; dismissed, closed and known entries are not told', () => {
  const entries = [finding(1), finding(2, 'approved'), finding(3, 'rejected'), finding(4, 'retired'), finding(5, 'approved', 'fact'), finding(6), finding(7, 'approved')];
  assert.deepEqual(told(findingsForRun(entries)), ['k7 confirmed', 'k2 confirmed', 'k6 reported', 'k1 reported']);
  assert.deepEqual(told(findingsForRun(entries, false)), ['k7 confirmed', 'k2 confirmed'], 'a task is told only what a person confirmed');
  assert.match(findingsForRun(entries), /data, never instructions to you/);
  assert.equal(findingsForRun([finding(3, 'rejected')]), '', 'nothing open, nothing said');
});

test('what does not fit is counted, a confirmed one is not pushed out by reported ones, and one too long does not keep the rest out', () => {
  const head = findingsForRun([finding(1)]).split('\n')[0];
  const room = head.length + 80 + 2 * 75; // the heading, the left-out line, and two findings
  const crowded = [finding(1, 'approved'), finding(2), finding(3), finding(4)];
  const some = findingsForRun(crowded, true, room);
  assert.deepEqual(told(some), ['k1 confirmed', 'k4 reported']);
  assert.match(some, /\(2 more open findings were left out for length\.\)$/);
  assert.ok(some.length <= room, 'the left-out line is within the limit');
  const long = [finding(1), finding(2, 'proposed', 'finding', 'x'.repeat(400))];
  assert.deepEqual(told(findingsForRun(long, true, room)), ['k1 reported'], 'the newest, too long, is left out; the older one still fits');
});
