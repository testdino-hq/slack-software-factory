// Several messages sent at once.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { requests, waitForRequests } from '../helpers/queue.mts';
import { trex, trexBackground, sandbox, thread, waitFor } from '../helpers/sandbox.mts';

test('batch jobs for one thread wait their turn instead of being refused, and run in the order given', async () => {
  const box = sandbox();
  assert.equal(trex(box, ['ask', 'STUB:slow first']).code, 0);
  const [{ threadId }] = await requests(box);

  // The second job takes long enough that the third arrives while the thread is busy.
  const run = trex(box, ['batch', `${threadId}::STUB:slow second`, `${threadId}::third`, 'a new thread']);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(
    thread(box, threadId).runs.map((r: { question: string }) => r.question),
    ['STUB:slow first', 'STUB:slow second', 'third'],
  );
  assert.match(run.out, /this question: a new thread/, 'a job for another thread is answered too');
});

test('one Ctrl-C on a batch stops its run cleanly and still reports what the run had done', async () => {
  const box = sandbox();
  const batch = trexBackground(box, ['batch', 'STUB:hang'], {}, true);
  const [started] = await waitForRequests(box, (all) => all[0]?.state === 'running', 'the run to start');
  // "Running" means the process started, not that it is up; a stop before then is another test's case.
  const log = join(box.data, 'requests', `${started._id}.log`);
  await waitFor(() => existsSync(log) && /^\[init\]/m.test(readFileSync(log, 'utf8')), 'the run to have begun its work');
  process.kill(-(batch.child.pid as number), 'SIGINT'); // what Ctrl-C does: the whole terminal group, once
  const result = await batch.done;
  assert.match(result.out, /cancelled .*Stopped on request before finishing/, `the job must wait for its run to stop and report it\n${result.out}`);
  assert.equal((await requests(box))[0].state, 'cancelled');
});

test('closing the terminal on a batch withdraws its messages', async () => {
  const box = sandbox();
  const batch = trexBackground(box, ['batch', 'STUB:hang']);
  await waitForRequests(box, (all) => all[0]?.state === 'running', 'the run to start');
  batch.child.kill('SIGHUP'); // the batch alone hears it: its jobs are in their own process groups
  await batch.done;
  await waitForRequests(box, (all) => all[0].state === 'cancelled', 'the run to be stopped', 8_000);
});
