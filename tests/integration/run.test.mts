// One run from request to outcome.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { lockPath, trex, sandbox, stubRunning, thread, threadIds, waitFor } from '../helpers/sandbox.mts';

test('an unquoted multi-word question is not cut down to its first word', () => {
  const box = sandbox();
  trex(box, ['run', 'which', 'service', 'owns', 'billing']);
  assert.equal(thread(box, threadIds(box)[0]).runs[0].question, 'which service owns billing');
});

test('a run past its time limit is stopped, recorded as timed out, and leaves no process or lock', async () => {
  const box = sandbox({ TREX_TIMEOUT_SEC: '1' });
  const run = trex(box, ['run', 'STUB:hang']);
  assert.equal(run.code, 124, run.err);
  const [id] = threadIds(box);
  assert.equal(thread(box, id).runs[0].status, 'timed_out');
  assert.equal(existsSync(lockPath(box, id)), false);
  await waitFor(() => !stubRunning(thread(box, id).sessionId), 'the CLI process to end');
});

test('a CLI that ignores the polite stop is force-killed and the runner still finishes', () => {
  const box = sandbox({ TREX_TIMEOUT_SEC: '1' });
  const run = trex(box, ['run', 'STUB:ignore-term']);
  assert.equal(run.code, 124, `the runner must not hang when the CLI dies by signal\n${run.err}`);
  assert.equal(stubRunning(thread(box, threadIds(box)[0]).sessionId), false);
});

test('a run whose output is still held open after the CLI exits is ended by force, not waited on forever', () => {
  const box = sandbox({ TREX_TIMEOUT_SEC: '1' });
  const startedAt = Date.now();
  const run = trex(box, ['run', 'STUB:orphan-pipe']);
  assert.equal(run.code, 124, run.err);
  assert.ok(Date.now() - startedAt < 15_000, 'the runner must give up on the held-open output');
  assert.equal(existsSync(lockPath(box, threadIds(box)[0])), false);
});

test('a missing CLI fails the run with a clear message, without hanging', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'hello'], { PATH: '/usr/bin:/bin' });
  assert.equal(run.code, 1, run.err);
  assert.match(run.out, /could not start the host run/);
  assert.equal(thread(box, threadIds(box)[0]).runs[0].status, 'failed');
});

test('a run that reports a tool beyond the read-only set is failed, not answered', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'STUB:extra-tool']);
  assert.equal(run.code, 1);
  assert.match(run.out, /tools beyond read-only: Bash/);
});

test('a run that was promised its branch tools but started without them is failed, not answered from the wrong branch', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'STUB:lost-tools']);
  assert.equal(run.code, 1);
  assert.match(run.out, /was not given its tools: mcp__trex__list_branches,mcp__trex__open_branch/);
});

test('a resume that lands in a different session is failed, not answered', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'STUB:wrong-session']);
  assert.equal(run.code, 1);
  assert.match(run.out, /expected session/);
});

test('a rejected login is a failed run even though the CLI labels the result "success"', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'STUB:auth-fail']);
  assert.equal(run.code, 1);
  assert.equal(thread(box, threadIds(box)[0]).runs[0].status, 'failed');
});

test('what the CLI prints on stderr still reaches the operator', () => {
  const box = sandbox();
  assert.match(trex(box, ['run', 'STUB:stderr stub-diagnostic-line']).err, /stub-diagnostic-line/);
});

test('everything after a bare -- is the question, even when it looks like a flag', () => {
  const box = sandbox();
  trex(box, ['run', '--', '--thread', 'is not a flag here']);
  assert.equal(thread(box, threadIds(box)[0]).runs[0].question, '--thread is not a flag here');
});
