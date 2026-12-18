// What happens to a message once it has been sorted.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { requests, send, startOrchestrator, track, waitForRequests } from '../helpers/queue.mts'; // importing it stops any started orchestrator after each test
import { lockPath, trex, trexBackground, sandbox, waitFor } from '../helpers/sandbox.mts';

test('a request to change code that cannot be started is told so, and is never answered as a question', async () => {
  const box = sandbox();
  // The switch is the service's: what an asker has in their own environment does not reach it.
  await startOrchestrator(box, { TREX_TASKS: 'true' });
  const task = await (await send(box, ['bump the retry count to three STUB:sort-task'])).done;
  assert.notEqual(task.code, 0);
  assert.match(task.err + task.out, /this is a request to change code, and it could not be started: /);
  assert.doesNotMatch(task.out, /asked 1 time/, 'the stand-in CLI was never asked the question');
  const [first] = await requests(box);
  assert.equal(first.state, 'failed');
  assert.equal(existsSync(lockPath(box, first.threadId)), false, 'the thread is free again');
  // The thread has not become a task by failing to start one: a question in it is still answered.
  const next = await (await send(box, ['--thread', first.threadId, 'how does the retry count work?'])).done;
  assert.equal(next.code, 0, next.err);
});

test('with tasks switched off in the service nothing is sorted, and the same words are an ordinary question', async () => {
  // An asker who switches tasks on for themselves changes nothing: the service they start has them off.
  const box = sandbox({ TREX_TASKS: 'true' });
  track(box);
  const run = await trexBackground(box, ['ask', 'bump the retry count to three STUB:sort-task']).done;
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.out, /request to change code/);
  assert.equal(existsSync(join(box.env.HOME as string, 'sorted.log')), false, 'the model is not even asked');
});

test('the switch is true or false and nothing else', async () => {
  const run = await trexBackground(sandbox({ TREX_TASKS: '1' }), ['status']).done;
  assert.notEqual(run.code, 0);
  assert.match(run.err, /tasks\.enabled must be true or false, got "1"/);
});

test('a run that is still sorting holds its thread, and a stop then ends it and its sorter', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_TASKS: 'true' });
  const sent = await send(box, ['bump the retry count STUB:sort-slow']);
  const log = join(box.env.HOME as string, 'sorted.log');
  await waitFor(() => existsSync(log), 'the sorter to be asked');
  // Locked before sorting: a run alive without its lock would be marked failed by a restarted orchestrator.
  assert.equal(existsSync(lockPath(box, sent.request.threadId)), true);
  assert.match(trex(box, ['list']).out, /RUNNING/);

  assert.equal(trex(box, ['stop', sent.request.threadId]).code, 0);
  await waitForRequests(box, ([only]) => only.state === 'cancelled', 'the stop to be recorded');
  const sorter = JSON.parse(readFileSync(log, 'utf8').trim()).pid as number;
  await waitFor(() => {
    try {
      process.kill(sorter, 0);
      return false;
    } catch {
      return true;
    }
  }, 'the sorter to be ended with the run');
  assert.equal(existsSync(lockPath(box, sent.request.threadId)), false);
  const next = await (await send(box, ['--thread', sent.request.threadId, 'how does the retry count work?'])).done;
  assert.equal(next.code, 0, next.err);
});

test('a request to test the product that cannot be started is told so, and is not answered as a question about the code', async () => {
  const box = sandbox();
  // Tests are sorted only where tests.hosts is set; set here, not left to config/trex.json.
  await startOrchestrator(box, { TREX_TASKS: 'true', TREX_TEST_HOSTS: 'product.example' });
  const asked = await (await send(box, ['test the login flow end to end STUB:sort-test'])).done;
  assert.notEqual(asked.code, 0);
  assert.match(asked.err + asked.out, /this is a request to test the product, and it could not be started: /);
  assert.doesNotMatch(asked.out, /asked 1 time/);
});
