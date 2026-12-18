// The orchestrator and its queue, against a real MongoDB.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { orchestratorPid, patchRequest, requests, send, startOrchestrator, waitForRequests } from '../helpers/queue.mts';
import { lockPath, trex, trexBackground, sandbox, stubRunning, thread, waitFor } from '../helpers/sandbox.mts';

const stateOf = (all: Awaited<ReturnType<typeof requests>>, id: string) => all.find((r) => r._id === id)?.state;
const questionsRun = (box: ReturnType<typeof sandbox>, threadId: string): string[] =>
  thread(box, threadId).runs.map((r: { question: string }) => r.question);

test('a message to a busy thread waits, then runs as a follow-up in the same conversation', async () => {
  const box = sandbox();
  const first = await send(box, ['STUB:slow first']);
  await waitForRequests(box, (all) => stateOf(all, first.request._id) === 'running', 'the first message to start');

  const second = await send(box, ['--thread', first.request.threadId, 'second']);
  const result = await second.done;
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /\[queued\] .* position=2/, 'the sender must be told it is waiting');
  assert.match(result.out, /asked 2 time\(s\); first question: STUB:slow first/, 'it must continue the same conversation');
  assert.equal((await first.done).code, 0);
  assert.deepEqual(questionsRun(box, first.request.threadId), ['STUB:slow first', 'second']);
});

test('messages waiting on one thread run in the order they arrived', async () => {
  const box = sandbox();
  const first = await send(box, ['STUB:slow one']);
  const threadId = first.request.threadId;
  const second = await send(box, ['--thread', threadId, 'two']);
  const third = await send(box, ['--thread', threadId, 'three']);
  await Promise.all([first.done, second.done, third.done]);
  assert.deepEqual(questionsRun(box, threadId), ['STUB:slow one', 'two', 'three']);
});

test('a busy thread does not hold up a different thread', async () => {
  const box = sandbox();
  const stuck = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the first thread to be busy');
  assert.equal(trex(box, ['ask', 'other thread']).code, 0);
  assert.equal(stateOf(await requests(box), stuck.request._id), 'running');
});

test('stopping the run in progress lets the next waiting message proceed', async () => {
  const box = sandbox();
  const stuck = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the run to start');
  const waiting = await send(box, ['--thread', stuck.request.threadId, 'after the stop']);

  assert.equal(trex(box, ['stop', stuck.request.threadId], { TREX_ACTOR: 'someone-else' }).code, 0);
  assert.equal((await stuck.done).code, 130, 'the stopped message reports cancelled');
  const audit = readFileSync(join(box.data, 'audit', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(
    audit.some((e) => e.action === 'run.stop_requested' && e.actor === 'someone-else'),
    'the audit trail must name who asked for the stop, not only the run that received it',
  );
  const next = await waiting.done;
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /this question: after the stop/);
});

test('when a run fails, the messages waiting behind it are dropped and told why', async () => {
  const box = sandbox();
  const failing = await send(box, ['STUB:slow STUB:auth-fail']);
  const waiting = await send(box, ['--thread', failing.request.threadId, 'never runs']);
  assert.equal((await failing.done).code, 1);
  const dropped = await waiting.done;
  assert.equal(dropped.code, 4);
  assert.match(dropped.out, /the run ahead of it on this thread failed/);
  assert.deepEqual(questionsRun(box, failing.request.threadId), ['STUB:slow STUB:auth-fail'], 'a dropped message must never start');
  const audit = readFileSync(join(box.data, 'audit', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"action":"run.dropped"/, 'a dropped message must leave an audit entry');
});

test('when a run times out, the messages waiting behind it are dropped and told why', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_TIMEOUT_SEC: '1' });
  const stuck = await send(box, ['STUB:hang']);
  const waiting = await send(box, ['--thread', stuck.request.threadId, 'never runs']);
  assert.equal((await stuck.done).code, 124);
  const dropped = await waiting.done;
  assert.equal(dropped.code, 4);
  assert.match(dropped.out, /timed out/);
});

test('the overall limit holds a message back even when its own thread is free', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_MAX_CONCURRENT: '1' });
  const stuck = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the only slot to be taken');
  const other = await send(box, ['a different thread']);
  await new Promise((r) => setTimeout(r, 600)); // several scheduling rounds
  assert.equal(stateOf(await requests(box), other.request._id), 'queued', 'it must wait for a free slot');

  trex(box, ['stop', stuck.request.threadId]);
  assert.equal((await other.done).code, 0);
});

test('interrupting a waiting message takes it out of line, so it never runs', async () => {
  const box = sandbox();
  const stuck = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the run to start');
  const waiting = await send(box, ['--thread', stuck.request.threadId, 'changed my mind']);

  waiting.child.kill('SIGINT');
  assert.equal((await waiting.done).code, 130);
  trex(box, ['stop', stuck.request.threadId]);
  await stuck.done;
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(questionsRun(box, stuck.request.threadId), ['STUB:hang']);
});

test("one asker's own settings do not become the service's settings when their message starts it", async () => {
  const box = sandbox();
  // If this one-second limit leaked into the orchestrator it starts, the 1.5-second run would time out.
  const result = await trexBackground(box, ['ask', 'STUB:slow'], { TREX_TIMEOUT_SEC: '1' }).done;
  assert.equal(result.code, 0, result.err);
  assert.equal((await requests(box))[0].state, 'succeeded');
});

test('two messages sent at once with no orchestrator running leave exactly one orchestrator', async () => {
  const box = sandbox();
  const [a, b] = await Promise.all([trexBackground(box, ['ask', 'one']).done, trexBackground(box, ['ask', 'two']).done]);
  assert.equal(a.code, 0, a.err);
  assert.equal(b.code, 0, b.err);
  assert.deepEqual((await requests(box)).map((r) => r.state), ['succeeded', 'succeeded']);
  const log = readFileSync(join(box.data, 'orchestrator.log'), 'utf8');
  assert.equal(log.match(/started \(pid/g)?.length, 1, `exactly one orchestrator may work the queue\n${log}`);
});

test('after the orchestrator is killed mid-run, the run is marked failed and what was waiting resumes', async () => {
  const box = sandbox();
  const stuck = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the run to start');
  const waiting = await send(box, ['--thread', stuck.request.threadId, 'still here']);

  process.kill((await orchestratorPid(box)) as number, 'SIGKILL');
  // The waiting sender notices that nothing is working the queue and starts a new orchestrator.
  const resumed = await waiting.done;
  assert.equal(resumed.code, 0, resumed.err);
  assert.match(resumed.out, /this question: still here/);
  const orphan = (await requests(box)).find((r) => r._id === stuck.request._id);
  assert.equal(orphan?.state, 'failed');
  assert.match(orphan?.reason ?? '', /orchestrator restarted/);
  assert.equal((await stuck.done).code, 1);
});

test('a stop that lands while the run is still starting counts as a stop, so the next message proceeds', async () => {
  const box = sandbox();
  // Checking the queue every few milliseconds puts the stop well inside the run process's start-up.
  await startOrchestrator(box, { TREX_POLL_MS: '5' });
  const first = await send(box, ['STUB:hang']);
  const threadId = first.request.threadId;
  await waitForRequests(box, (all) => stateOf(all, first.request._id) === 'running', 'the first run to start');
  const second = await send(box, ['--thread', threadId, 'STUB:hang second']);
  const third = await send(box, ['--thread', threadId, 'third']);
  // Flagged early, so the stop reaches the second run process before it is ready to handle one.
  await patchRequest(box, second.request._id, { stopRequested: true });

  trex(box, ['stop', threadId]);
  assert.equal((await second.done).code, 130, 'it was stopped, not failed');
  const next = await third.done;
  assert.equal(next.code, 0, `a stop must not drop the message waiting behind it\n${next.out}`);
});

test('a message whose run cannot be started fails with a reason and does not block its thread', async () => {
  const box = sandbox();
  mkdirSync(join(box.data, 'requests', 'q1.log'), { recursive: true }); // the first request's log cannot be opened
  const failed = await trexBackground(box, ['ask', 'hello']).done;
  assert.equal(failed.code, 1, failed.err);
  assert.match(failed.out, /could not be started/);
  const [stored] = await requests(box);
  const again = trex(box, ['ask', '--thread', stored.threadId, 'second try']);
  assert.equal(again.code, 0, again.err);
});

test('a message is taken out of line again when its sender cannot get an orchestrator', async () => {
  const box = sandbox();
  mkdirSync(join(box.data, 'orchestrator.log'), { recursive: true }); // starting an orchestrator will fail
  const result = await trexBackground(box, ['ask', 'hello']).done;
  assert.notEqual(result.code, 0);
  assert.equal((await requests(box))[0].state, 'cancelled', 'it must not stay queued with nobody waiting for the answer');
});

test('stop still ends the run when no orchestrator is alive to pass it on', async () => {
  const box = sandbox();
  const stuck = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the run to start');
  const { sessionId } = thread(box, stuck.request.threadId);
  await waitFor(() => stubRunning(sessionId), 'the CLI process');
  stuck.child.kill('SIGKILL'); // its sender would otherwise start a new orchestrator
  process.kill((await orchestratorPid(box)) as number, 'SIGKILL');

  assert.equal(trex(box, ['stop', stuck.request.threadId], { TREX_ACTOR: 'someone-else' }).code, 0);
  await waitFor(() => !stubRunning(sessionId), 'the run to end');
  const stops = readFileSync(join(box.data, 'audit', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => e.action === 'run.stop_requested' && e.stage === 'requested');
  assert.equal(stops.length, 1, 'one stop is one audit entry');

  // When an orchestrator next starts, the run that was stopped keeps its real outcome.
  assert.equal(trex(box, ['ask', '--thread', stuck.request.threadId, 'after the stop']).code, 0);
  assert.equal(stateOf(await requests(box), stuck.request._id), 'cancelled', 'it was stopped, not lost to a restart');
});

test('interrupting the orchestrator in its own terminal lets the runs in progress finish', async () => {
  const box = sandbox();
  // Checking this often, the orchestrator notices the run has ended while its outcome is still being written.
  const service = await startOrchestrator(box, { TREX_POLL_MS: '1' }, true);
  const slow = await send(box, ['STUB:slow']);
  await waitForRequests(box, (all) => stateOf(all, slow.request._id) === 'running', 'the run to start');
  process.kill(-(service.child.pid as number), 'SIGINT'); // what Ctrl-C does: the whole terminal group
  await service.done;
  assert.equal(stateOf(await requests(box), slow.request._id), 'succeeded', 'the outcome must be recorded before the orchestrator exits');
  assert.equal((await slow.done).code, 0);
});

test('ending a stubborn run after a restart does not let a second orchestrator in', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_STOP_GRACE_SEC: '4' });
  const stuck = await send(box, ['STUB:ignore-term']);
  await waitForRequests(box, (all) => stateOf(all, stuck.request._id) === 'running', 'the run to start');
  const waiting = await send(box, ['--thread', stuck.request.threadId, 'still here']);
  process.kill((await orchestratorPid(box)) as number, 'SIGKILL');

  // The replacement holds the queue for one second at a time while it spends several ending the old run.
  await startOrchestrator(box, { TREX_LEASE_SEC: '1', TREX_STOP_GRACE_SEC: '2' });
  const resumed = await waiting.done;
  assert.equal(resumed.code, 0, resumed.err);
  const startedByASender = existsSync(join(box.data, 'orchestrator.log')) && /started \(pid/.test(readFileSync(join(box.data, 'orchestrator.log'), 'utf8'));
  assert.equal(startedByASender, false, 'no waiting sender may find the queue unattended and start another orchestrator');
});

test('one person cannot take more than their share of runs, and others are not held up by it', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_MAX_PER_ACTOR: '1' });
  const first = await send(box, ['STUB:hang'], { TREX_ACTOR: 'asha' });
  await waitForRequests(box, (all) => stateOf(all, first.request._id) === 'running', "asha's first run to start");
  const second = await send(box, ['a second thread'], { TREX_ACTOR: 'asha' });

  const other = await send(box, ['a third thread'], { TREX_ACTOR: 'ravi' });
  assert.equal((await other.done).code, 0, 'someone else still gets a run');
  assert.equal(stateOf(await requests(box), second.request._id), 'queued', "asha's second message waits for her first");

  trex(box, ['stop', first.request.threadId]);
  assert.equal((await second.done).code, 0);
});

test('a follow-up on an existing thread goes ahead of a message that starts a new thread', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_MAX_CONCURRENT: '1' });
  assert.equal(trex(box, ['ask', 'an existing thread']).code, 0);
  const [{ threadId: existing }] = await requests(box);
  const blocker = await send(box, ['STUB:hang']);
  await waitForRequests(box, (all) => stateOf(all, blocker.request._id) === 'running', 'the only slot to be taken');

  const newThread = await send(box, ['starts a new thread']);
  const followUp = await send(box, ['--thread', existing, 'continues a thread']); // sent later
  trex(box, ['stop', blocker.request.threadId]);
  await Promise.all([newThread.done, followUp.done]);
  const all = await requests(box);
  const startedAt = (id: string) => (all.find((r) => r._id === id)?.startedAt as Date).getTime();
  assert.ok(startedAt(followUp.request._id) < startedAt(newThread.request._id), 'the follow-up must start first');
});

test('a message never overtakes an earlier one on its thread, even when the earlier one has to wait for a limit', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_MAX_PER_ACTOR: '1' });
  assert.equal(trex(box, ['ask', 'shared thread']).code, 0);
  const [{ threadId: shared }] = await requests(box);
  const busy = await send(box, ['STUB:hang'], { TREX_ACTOR: 'asha' });
  await waitForRequests(box, (all) => stateOf(all, busy.request._id) === 'running', 'asha to be at her limit');

  const held = await send(box, ['--thread', shared, 'from asha'], { TREX_ACTOR: 'asha' }); // must wait: asha is at her limit
  const behind = await send(box, ['--thread', shared, 'from ravi'], { TREX_ACTOR: 'ravi' }); // free to run, but second in line
  await new Promise((r) => setTimeout(r, 600)); // several scheduling rounds
  assert.equal(stateOf(await requests(box), behind.request._id), 'queued', 'it must not jump the message ahead of it');

  trex(box, ['stop', busy.request.threadId]);
  await Promise.all([held.done, behind.done]);
  assert.deepEqual(questionsRun(box, shared), ['shared thread', 'from asha', 'from ravi']);
});

test('a run that finishes while it is being recovered keeps its own result', async () => {
  const box = sandbox();
  await startOrchestrator(box, { TREX_STOP_GRACE_SEC: '4' }); // the run is not force-killed before it can finish
  const slow = await send(box, ['STUB:slow STUB:deaf']);
  await waitForRequests(box, (all) => stateOf(all, slow.request._id) === 'running', 'the run to start');
  // Recovery finds a run through its thread's lock, so wait until the run process has taken it.
  await waitFor(() => existsSync(lockPath(box, slow.request.threadId)), 'the run to hold its thread');
  process.kill((await orchestratorPid(box)) as number, 'SIGKILL');

  await startOrchestrator(box); // recovery asks the run to stop while it still has about a second to go
  const result = await slow.done;
  assert.equal(result.code, 0, `a finished run must not be recorded as lost to the restart\n${result.out}`);
  assert.equal(stateOf(await requests(box), slow.request._id), 'succeeded');
});
