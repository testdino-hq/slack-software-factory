// Database failures mid-flight, staged in-process with a store that fails at a chosen moment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { patchRequest, requests, waitForRequests } from '../helpers/queue.mts';
import { sandbox } from '../helpers/sandbox.mts';

// Trex reads where its data lives when its modules load, so the sandbox must be in place first.
const box = sandbox();
Object.assign(process.env, box.env);
const { loadConfig } = await import('../../src/core/config.mts');
const { openStore } = await import('../../src/store/mongo.mts');
const { ask } = await import('../../src/orchestrator/client.mts');
const { serve } = await import('../../src/orchestrator/service.mts');
const config = loadConfig();

const within = <T,>(ms: number, what: string, work: Promise<T>): Promise<T> =>
  Promise.race([work, new Promise<T>((_, fail) => setTimeout(() => fail(new Error(`${what} did not finish within ${ms} ms`)), ms))]);

test('a lost connection while a message waits does not cancel its run', async () => {
  await requests(box);
  const real = await openStore(config);
  let reads = 0;
  const flaky = {
    ...real,
    get: async (id: string) => {
      reads += 1;
      if (reads === 3 || reads === 4) throw new Error('connection lost');
      return real.get(id);
    },
  };
  const code = await within(20_000, 'the ask', ask(config, { question: 'STUB:slow' }, { store: flaky }));
  assert.equal(code, 0, 'the sender must still get the answer');
  assert.equal((await requests(box)).at(-1)?.state, 'succeeded', 'the run must not have been stopped');
});

test('an outcome the database applied but reported as failed does not keep the orchestrator from stopping', async () => {
  const real = await openStore(config);
  let failures = 1;
  const flaky = {
    ...real,
    finish: async (...args: Parameters<typeof real.finish>) => {
      const result = await real.finish(...args);
      if (failures > 0) {
        failures -= 1;
        throw new Error('the reply was lost');
      }
      return result;
    },
  };
  const stop = new AbortController();
  const serving = serve(config, { store: flaky, drain: stop.signal });
  const code = await within(20_000, 'the ask', ask(config, { question: 'hello' }));
  assert.equal(code, 0);
  stop.abort();
  assert.equal(await within(5_000, 'the orchestrator shutting down', serving), 0);
});

test('a retried failure still reports the messages an earlier attempt already dropped', async () => {
  const store = await openStore(config);
  try {
    await store.prepare();
    const message = (question: string) => store.enqueue({ threadId: 'bbbbbbbb', actor: 'tester', question, followUp: false });
    const failing = await message('fails');
    const early = await message('dropped by the first attempt');
    const late = await message('still waiting');
    assert.equal((await store.claimNext({ maxRunning: 4, maxPerActor: 4 }))?.id, failing.id);
    // What a first attempt failing partway leaves: one message dropped, the run still running.
    await patchRequest(box, early.id, { state: 'dropped', droppedBy: failing.id });

    const { dropped } = await store.finish(failing.id, { state: 'failed' });
    assert.deepEqual(dropped.map((r) => r.id), [early.id, late.id], 'both senders have to be told, not only the second');
  } finally {
    await store.close();
  }
});

test('an interrupt that arrives while the message is being stored still takes it out of line', async () => {
  const real = await openStore(config);
  const interruptedMidway = {
    ...real,
    enqueue: async (...args: Parameters<typeof real.enqueue>) => {
      const stored = await real.enqueue(...args);
      process.emit('SIGTERM', 'SIGTERM'); // the message is in the database; the sender does not know its id yet
      return stored;
    },
  };
  const code = await within(10_000, 'the ask', ask(config, { question: 'never runs' }, { store: interruptedMidway }));
  assert.equal(code, 130);
  assert.equal((await requests(box)).at(-1)?.state, 'cancelled', 'it must not stay in line with nobody waiting');
});

test('messages dropped by a write that was reported as failed still reach the audit trail', async () => {
  const real = await openStore(config);
  let failures = 1;
  const flaky = {
    ...real,
    finish: async (...args: Parameters<typeof real.finish>) => {
      const result = await real.finish(...args);
      if (args[1].state === 'failed' && failures > 0) {
        failures -= 1;
        throw new Error('the reply was lost');
      }
      return result;
    },
  };
  const stop = new AbortController();
  const serving = serve(config, { store: flaky, drain: stop.signal });
  const before = (await requests(box)).length;
  const failing = ask(config, { question: 'STUB:slow STUB:auth-fail' });
  const [stored] = (await waitForRequests(box, (all) => all.length === before + 1, 'the first message to be queued')).slice(-1);
  const waiting = ask(config, { threadId: stored.threadId, question: 'waiting behind it' });

  assert.equal(await within(20_000, 'the failing ask', failing), 1);
  assert.equal(await within(20_000, 'the waiting ask', waiting), 4);
  stop.abort();
  await within(5_000, 'the orchestrator shutting down', serving);
  const audit = readFileSync(join(box.data, 'audit', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"action":"run.dropped".*waiting behind it/, 'the dropped message must be on record');
});

test('a second interrupt while the message is still being stored waits for it and takes it out of line', async () => {
  const real = await openStore(config);
  const slowToConfirm = {
    ...real,
    enqueue: async (...args: Parameters<typeof real.enqueue>) => {
      const stored = await real.enqueue(...args);
      process.emit('SIGINT', 'SIGINT'); // an impatient double Ctrl-C, before the sender knows the id
      process.emit('SIGINT', 'SIGINT');
      await new Promise((r) => setTimeout(r, 300));
      return stored;
    },
  };
  // The second interrupt exits the process, so exit is replaced to record the queue at that moment.
  const realExit = process.exit;
  const stateAtExit: Array<Promise<string | undefined>> = [];
  process.exit = (() => {
    stateAtExit.push(requests(box).then((all) => all.at(-1)?.state));
  }) as never;
  try {
    await within(10_000, 'the ask', ask(config, { question: 'never runs' }, { store: slowToConfirm }));
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    process.exit = realExit;
  }
  assert.equal(stateAtExit.length, 1, 'the second interrupt must end the command');
  assert.equal(await stateAtExit[0], 'cancelled', 'by the time it ends, the message must be out of line');
});
