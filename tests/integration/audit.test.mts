// The audit trail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditLog, trex, sandbox } from '../helpers/sandbox.mts';

test('every run leaves requested, started and finished audit entries naming the actor', () => {
  const box = sandbox();
  trex(box, ['run', 'hello']);
  const entries = auditLog(box);
  assert.deepEqual(entries.map((e) => e.action), ['run.requested', 'run.started', 'run.finished']);
  assert.ok(entries.every((e) => e.actor === 'tester'));
  assert.equal(entries[2].tokens.output, 40, 'finished runs must report the exact final token count, not the stream undercount');
});
