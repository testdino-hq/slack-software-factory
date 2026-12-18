// The single queue worker; each run is its own process so one crash cannot take the others down.
import { contextFileOf, progressFileOf } from '../core/progress.mts';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { audit } from '../core/audit.mts';
import { CLI_ENTRY, PATHS, type Config, nodeBinary } from '../core/config.mts';
import { stopThread, type RunOutcome } from '../core/run.mts';
import { isProcessAlive, processStartTime, readLock } from '../core/threads.mts';
import { openStore } from '../store/mongo.mts';
import type { Outcome, RequestStore, TrexRequest } from '../store/types.mts';

const ORCHESTRATOR = 'trex:orchestrator';
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const log = (text: string) => console.error(`${new Date().toISOString()} [orchestrator] ${text}`);

export const requestLogFile = (id: string) => join(PATHS.requests, `${id}.log`);
const resultFile = (id: string) => join(PATHS.requests, `${id}.result.json`);

export async function serve(config: Config, given: { store?: RequestStore; drain?: AbortSignal } = {}): Promise<number> {
  const store = given.store ?? (await openStore(config));
  await store.prepare();
  const owner = `${process.pid}-${Date.now()}`;
  const lease = { owner, pid: process.pid, pidStartedAt: processStartTime(process.pid) };
  const holdQueue = () => store.acquireLease(lease, config.orchestrator.leaseSec);
  if (!(await holdQueue())) {
    // A lease outlives a killed holder; waiting for expiry would leave the queue unattended.
    const holder = await store.currentLease();
    const holderDied = holder !== undefined && !isProcessAlive(holder.pid, holder.pidStartedAt);
    if (holderDied) await store.releaseLease(holder.owner);
    if (!holderDied || !(await holdQueue())) {
      log('another orchestrator already holds the queue; this one is not needed');
      await store.close();
      return 0;
    }
    log(`the previous orchestrator (pid ${holder.pid}) died; taking over its queue`);
  }
  log(`started (pid ${process.pid}), at most ${config.maxConcurrent} runs at once and ${config.maxPerActor} per person`);
  mkdirSync(PATHS.requests, { recursive: true });

  // The orchestrator does not exit while `children` or `unrecorded` holds anything.
  const children = new Map<string, ChildProcess>();
  const unrecorded = new Map<string, Outcome>();
  const stopSent = new Set<string>();
  // Drops are audited exactly once per failed request, whichever path notices them.
  const dropsRecorded = new Set<string>();
  const recordDrops = (failedId: string, dropped: TrexRequest[]): void => {
    if (dropsRecorded.has(failedId)) return;
    dropsRecorded.add(failedId);
    auditDropped(dropped);
  };
  const dropsWaiting = (outcome: Outcome) => outcome.state === 'failed' || outcome.state === 'timed_out';
  let draining = false;
  const drain = () => {
    if (!draining) log('stop requested: finishing the runs in progress, starting no more');
    draining = true;
  };
  process.on('SIGTERM', drain);
  process.on('SIGINT', drain);
  given.drain?.addEventListener('abort', drain);

  const record = async (request: TrexRequest, outcome: Outcome): Promise<void> => {
    try {
      const { recorded, dropped } = await store.finish(request.id, outcome);
      if (recorded) {
        log(`request ${request.id} ${outcome.state}${dropped.length ? `; dropped ${dropped.map((d) => d.id).join(', ')}` : ''}`);
        if (dropsWaiting(outcome)) recordDrops(request.id, dropped);
      } else if (unrecorded.has(request.id) && dropsWaiting(unrecorded.get(request.id) as Outcome)) {
        // An earlier write landed but its reply, with the dropped list, was lost.
        recordDrops(request.id, await store.droppedBy(request.id));
      }
      unrecorded.delete(request.id);
      stopSent.delete(request.id);
    } catch (err) {
      unrecorded.set(request.id, outcome);
      log(`could not record the outcome of request ${request.id}, will retry: ${(err as Error).message}`);
    } finally {
      children.delete(request.id);
    }
  };

  const launch = (request: TrexRequest): void => {
    try {
      const child = startRun(request);
      children.set(request.id, child);
      let ended = false;
      const onEnd = (exitText: string): void => {
        if (ended) return;
        ended = true;
        void record(request, readOutcome(request.id, exitText, stopSent.has(request.id)));
      };
      child.on('close', (code, signal) => onEnd(signal ? `signal ${signal}` : `exit ${code}`));
      child.on('error', (err) => onEnd(`could not start: ${err.message}`));
      log(`request ${request.id} started on thread ${request.threadId} for ${request.actor}`);
    } catch (err) {
      // Already claimed, so it must get an outcome or its thread would stay busy forever.
      log(`request ${request.id} could not be started: ${(err as Error).message}`);
      unrecorded.set(request.id, { state: 'failed', reason: `the run could not be started: ${(err as Error).message}` });
    }
  };

  if (!(await recoverAfterRestart(config, store, holdQueue))) {
    log('lost the queue to another orchestrator while recovering; stopping');
    await store.close();
    return 0;
  }

  while (!(draining && children.size === 0 && unrecorded.size === 0)) {
    try {
      if (!(await holdQueue())) {
        log('lost the queue to another orchestrator; stopping');
        break;
      }
      const running = await store.running();
      // A write reported as failed may have landed; keeping it would stop the orchestrator ever exiting.
      for (const [id, outcome] of unrecorded) {
        if (running.some((r) => r.id === id)) continue;
        if (dropsWaiting(outcome)) recordDrops(id, await store.droppedBy(id));
        log(`request ${id} ${outcome.state} (its outcome had been written after all)`);
        unrecorded.delete(id);
        stopSent.delete(id);
      }
      for (const request of running) {
        const child = children.get(request.id);
        if (!child) {
          await record(request, unrecorded.get(request.id) ?? { state: 'failed', reason: 'no run process was found for this request' });
        } else if (request.stopRequested && !stopSent.has(request.id)) {
          stopSent.add(request.id);
          // The run process turns SIGTERM into a clean cancel.
          child.kill('SIGTERM');
        }
      }
      while (!draining) {
        const next = await store.claimNext({ maxRunning: config.maxConcurrent, maxPerActor: config.maxPerActor });
        if (!next) break;
        launch(next);
      }
    } catch (err) {
      log(`round failed, will retry: ${(err as Error).message}`);
    }
    await sleep(config.orchestrator.pollMs);
  }

  await store.releaseLease(owner);
  await store.close();
  log('stopped');
  return 0;
}

function startRun(request: TrexRequest): ChildProcess {
  const logFd = openSync(requestLogFile(request.id), 'a');
  try {
    rmSync(resultFile(request.id), { force: true });
    // Removed so a reused id never shows an earlier run's progress.
    rmSync(progressFileOf(request.id), { force: true });
    rmSync(contextFileOf(request.id), { force: true });
    if (request.context) writeFileSync(contextFileOf(request.id), request.context, { mode: 0o600 });
    // No shell, question on stdin; detached so Ctrl-C in this terminal drains runs instead of cancelling them.
    const child = spawn(nodeBinary(), [CLI_ENTRY, 'run', '--thread', request.threadId, '--result', resultFile(request.id), '--progress', progressFileOf(request.id), ...(request.context ? ['--context', contextFileOf(request.id)] : [])], {
      detached: true,
      stdio: ['pipe', 'ignore', logFd],
      env: { ...process.env, TREX_ACTOR: request.actor },
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(request.question);
    return child;
  } finally {
    closeSync(logFd);
  }
}

function auditDropped(dropped: TrexRequest[]): void {
  for (const d of dropped) {
    audit('run.dropped', d.threadId, { actor: ORCHESTRATOR, sender: d.actor, request: d.id, question: d.question, reason: d.reason });
  }
}

function readOutcome(requestId: string, exitText: string, stopWasSent: boolean): Outcome {
  let outcome: RunOutcome | undefined;
  try {
    outcome = JSON.parse(readFileSync(resultFile(requestId), 'utf8'));
  } catch {
    // A stop during start-up is a cancel, not a failure, so it must not drop what waits behind it.
    if (stopWasSent) return { state: 'cancelled', reason: 'stopped before the run had started' };
    return { state: 'failed', reason: `the run process ended without reporting a result (${exitText})` };
  }
  if (!outcome || outcome.kind === 'refused') return { state: 'failed', reason: outcome?.message ?? 'refused' };
  return {
    state: outcome.status,
    answer: outcome.answer,
    files: outcome.files && outcome.files.length > 0 ? outcome.files : undefined,
    runId: outcome.noRun ? undefined : outcome.thread.runs.at(-1)?.run,
  };
}

const PUBLISHING_WAIT_MS = Number(process.env.TREX_PUBLISHING_WAIT_MS ?? 15 * 60_000);

// Orphaned runs fail without dropping their waiters (a restart is not the thread's fault); false if the lease is lost.
async function recoverAfterRestart(config: Config, store: RequestStore, holdQueue: () => Promise<boolean>): Promise<boolean> {
  // One clock for the whole pass, since several short waits can outlast the lease too.
  let renewedAt = Date.now();
  for (const orphan of await store.running()) {
    // A run that ended unwatched keeps its own result.
    if (existsSync(resultFile(orphan.id))) {
      const outcome = readOutcome(orphan.id, 'ended while no orchestrator was running', false);
      auditDropped((await store.finish(orphan.id, outcome)).dropped);
      log(`request ${orphan.id} ended while no orchestrator was running: ${outcome.state}`);
      continue;
    }
    log(`request ${orphan.id} was running when the previous orchestrator stopped; ending it`);
    if (readLock(orphan.threadId)) stopThread(config, orphan.threadId);
    const deadline = Date.now() + (2 * config.stopGraceSec + 3) * 1000;
    // A run that is publishing ignores stop and must not be written off, so it gets a longer wait.
    const publishingUntil = Date.now() + PUBLISHING_WAIT_MS;
    const stillPublishing = (): boolean => readLock(orphan.threadId)?.publishing === true && Date.now() < publishingUntil;
    while (existsSync(join(PATHS.threads, `${orphan.threadId}.lock`)) && (Date.now() < deadline || stillPublishing())) {
      await sleep(100);
      // A lapsed lease would invite a second orchestrator.
      if (Date.now() - renewedAt > (config.orchestrator.leaseSec * 1000) / 3) {
        if (!(await renewOrReport(holdQueue))) return false;
        renewedAt = Date.now();
      }
    }
    if (!(await renewOrReport(holdQueue))) return false;
    renewedAt = Date.now();
    // A run writes its result just after releasing its lock; "cancelled" is our own stop, so it is ignored.
    for (let waited = 0; waited < 500 && !existsSync(resultFile(orphan.id)); waited += 50) await sleep(50);
    const own = existsSync(resultFile(orphan.id)) ? readOutcome(orphan.id, 'ended during recovery', false) : undefined;
    if (own && own.state !== 'cancelled') {
      auditDropped((await store.finish(orphan.id, own)).dropped);
      log(`request ${orphan.id} finished by itself while being recovered: ${own.state}`);
      continue;
    }
    await store.finish(orphan.id, { state: 'failed', reason: 'the orchestrator restarted during this run' }, true);
    audit('run.finished', orphan.threadId, {
      actor: ORCHESTRATOR,
      request: orphan.id,
      status: 'failed',
      problem: 'the orchestrator restarted during this run',
    });
  }
  return true;
}

// A database error is not a lost lease, so it reports true and the caller retries.
async function renewOrReport(holdQueue: () => Promise<boolean>): Promise<boolean> {
  try {
    return await holdQueue();
  } catch (err) {
    log(`could not renew the hold on the queue, will retry: ${(err as Error).message}`);
    return true;
  }
}
