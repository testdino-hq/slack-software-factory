// Threads: follow-ups, the one-run-per-thread lock, stop, and recovery from a dead runner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditLog, lockPath, trex, sandbox, startHangingRun, STUB_DIR, stubRunning, thread, threadIds, waitFor } from '../helpers/sandbox.mts';

test('a follow-up resumes the same conversation and numbers its run after the first', () => {
  const box = sandbox();
  const first = trex(box, ['run', 'what is this']);
  assert.equal(first.code, 0, first.err);
  const [id] = threadIds(box);
  const second = trex(box, ['run', '--thread', id, 'and then?']);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /asked 2 time\(s\); first question: what is this/);
  assert.deepEqual(thread(box, id).runs.map((r: { run: string }) => r.run), [`${id}-1`, `${id}-2`]);
});

test('a busy thread refuses a second run, and stop from another process cancels the first', async () => {
  const box = sandbox();
  const first = await startHangingRun(box);
  const second = trex(box, ['run', '--thread', first.id, 'me too']);
  assert.equal(second.code, 2);
  assert.match(second.err, /already has a run in progress/);
  assert.match(trex(box, ['list']).out, /RUNNING/, 'a thread must be listed during its first run');

  assert.equal(trex(box, ['stop', first.id]).code, 0);
  assert.equal(await first.done, 130);
  assert.equal(thread(box, first.id).runs.at(-1).status, 'cancelled');
  assert.equal(trex(box, ['stop', first.id]).code, 1, 'stopping an idle thread reports that nothing was running');
  const actions = auditLog(box).map((e) => e.action);
  assert.ok(actions.includes('run.refused') && actions.includes('run.stop_requested'));
});

test('when the runner is killed outright, stop ends the orphaned CLI and the thread works again', async () => {
  const box = sandbox();
  const run = await startHangingRun(box);
  run.child.kill('SIGKILL');
  await run.done;
  assert.equal(stubRunning(run.sessionId), true, 'precondition: the CLI outlives its runner');

  assert.equal(trex(box, ['stop', run.id]).code, 0);
  await waitFor(() => !stubRunning(run.sessionId), 'the orphaned CLI to end');
  assert.equal(existsSync(lockPath(box, run.id)), false);
  assert.equal(trex(box, ['run', '--thread', run.id, 'again']).code, 0);
  assert.deepEqual(
    thread(box, run.id).runs.map((r: { run: string; status: string }) => `${r.run} ${r.status}`),
    [`${run.id}-1 failed`, `${run.id}-2 succeeded`],
    'the dead run keeps its number and gets an outcome; the next run must not reuse it',
  );
  assert.ok(auditLog(box).some((e) => e.action === 'run.finished' && e.run === `${run.id}-1` && e.status === 'failed'));
});

test('a new run on a thread whose runner died takes over and ends the orphaned CLI', async () => {
  const box = sandbox();
  const run = await startHangingRun(box);
  run.child.kill('SIGKILL');
  await run.done;
  assert.equal(stubRunning(run.sessionId), true, 'precondition: the CLI outlives its runner');
  const next = trex(box, ['run', '--thread', run.id, 'again']);
  assert.equal(next.code, 0, next.err);
  assert.equal(thread(box, run.id).runs.at(-1).run, `${run.id}-2`, "the takeover must not reuse the dead run's number");
  await waitFor(() => !stubRunning(run.sessionId), 'the orphaned CLI to end');
});

test('a lock is live only if its pid still belongs to the process that took it', () => {
  const box = sandbox();
  trex(box, ['run', 'hello']);
  const [id] = threadIds(box);
  const myStart = spawnSync('ps', ['-p', String(process.pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TZ: 'UTC', LC_ALL: 'C' },
  }).stdout.trim();
  const lock = { pid: process.pid, run: `${id}-2`, runtime: 'host', runName: 'x', sessionId: 'none', startedAt: new Date().toISOString(), question: 'q' };

  // The holder is alive but is not the Trex command line: it must still count as holding the thread.
  writeFileSync(lockPath(box, id), JSON.stringify({ ...lock, pidStartedAt: myStart }));
  assert.equal(trex(box, ['run', '--thread', id, 'again']).code, 2, 'a live holder must not have its lock taken');
  assert.equal(
    trex(box, ['run', '--thread', id, 'again'], { TZ: 'Asia/Tokyo', LC_ALL: 'fr_FR.UTF-8' }).code,
    2,
    'the check must give the same answer whatever time zone or language the checker runs in',
  );
  assert.equal(
    trex(box, ['run', '--thread', id, 'again'], { PATH: STUB_DIR }).code,
    2,
    'when the liveness check cannot run at all, the holder keeps its lock',
  );

  // Same pid, different start time: the original holder died and the pid was reused.
  writeFileSync(lockPath(box, id), JSON.stringify({ ...lock, pidStartedAt: 'Thu Jan  1 00:00:00 1970' }));
  assert.equal(trex(box, ['run', '--thread', id, 'again']).code, 0, 'a reused pid must not keep the thread busy');
});

test('a thread recorded with a symlinked folder still finds its conversation on the next message', () => {
  const box = sandbox();
  const link = join(box.repo, '..', 'repo-link');
  symlinkSync(box.repo, link);
  // The shape of a record from before paths were resolved: the folder is stored as it was typed.
  const legacy = { id: 'abcdef12', sessionId: randomUUID(), runtime: 'host', repo: link, model: 'sonnet', createdAt: new Date().toISOString(), runs: [] };
  mkdirSync(join(box.data, 'threads'), { recursive: true });
  writeFileSync(join(box.data, 'threads', 'abcdef12.json'), JSON.stringify(legacy));
  assert.equal(trex(box, ['run', '--thread', 'abcdef12', 'first']).code, 0);
  const second = trex(box, ['run', '--thread', 'abcdef12', 'second']);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /asked 2 time\(s\)/);
});
