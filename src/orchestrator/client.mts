// The `ask` command: queue a message, show its place and progress, and print the answer.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { audit, currentActor } from '../core/audit.mts';
import { CLI_ENTRY, PATHS, type Config, nodeBinary } from '../core/config.mts';
import { isProcessAlive, loadThread, newThread, saveThread, type Thread } from '../core/threads.mts';
import { SnapshotError } from '../core/workspace.mts';
import { openStore } from '../store/mongo.mts';
import { keepLogins } from '../tasks/logins.mts';
import { FINAL_STATES, type RequestState, type RequestStore, type TrexRequest } from '../store/types.mts';
import { requestLogFile } from './service.mts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const START_WAIT_MS = 10_000;
const RECHECK_ORCHESTRATOR_MS = 2_000;
// One lost connection during a long wait must not cost the sender the run.
const MAX_FAILED_ROUNDS = 5;
const RETRY_AFTER_MS = 1_000;
const SECOND_INTERRUPT_WAIT_MS = 2_000;
// Only these pass to a spawned orchestrator, so a stand-in stays a stand-in but one ask's limits never leak.
const LOCATION_SETTINGS = [
  'TREX_DATA_DIR', 'TREX_MONGO_URL', 'TREX_DB_NAME',
  'TREX_REPOS', 'TREX_GITHUB_API_URL', 'TREX_GITHUB_APP_ID', 'TREX_GITHUB_INSTALLATION_ID', 'TREX_GITHUB_KEY_FILE',
  'TREX_JIRA_URL', 'TREX_JIRA_GATEWAY', 'TREX_JIRA_CREDENTIAL_FILE', 'TREX_JIRA_CLOUD_ID', 'TREX_JIRA_PROJECTS',
  'TREX_CREDENTIAL_FILE', 'TREX_IMAGE', 'TREX_CONNECTIONS', 'TREX_TEST_HOSTS', 'TREX_TASK_REGISTRIES',
];

const EXIT_CODE: Record<RequestState, number> = {
  succeeded: 0,
  failed: 1,
  dropped: 4,
  timed_out: 124,
  cancelled: 130,
  queued: 1,
  running: 1,
};

export async function ask(config: Config, input: { threadId?: string; question: string }, given: { store?: RequestStore } = {}): Promise<number> {
  let thread: Thread | undefined;
  try {
    thread = input.threadId ? loadThread(input.threadId) : await newThread(config);
  } catch (err) {
    if (!(err instanceof SnapshotError)) throw err;
    console.error(`[refused] ${err.message}`);
    return 2;
  }
  if (!thread) {
    console.error(`[refused] unknown thread: ${input.threadId}`);
    return 2;
  }
  const store = given.store ?? (await openStore(config));

  // Handlers go in before enqueueing so an early interrupt still withdraws the message once it is stored.
  let markStored: (id: string | undefined) => void = () => undefined;
  const stored = new Promise<string | undefined>((done) => (markStored = done));
  let interrupted = false;
  let withdrawing: Promise<unknown> = Promise.resolve();
  const onInterrupt = (): void => {
    if (interrupted) {
      // A second interrupt exits, after giving the withdrawal a moment to land.
      void Promise.race([withdrawing, sleep(SECOND_INTERRUPT_WAIT_MS)]).then(() => process.exit(EXIT_CODE.cancelled));
      return;
    }
    interrupted = true;
    withdrawing = stored.then((id) => (id ? store.withdraw(id).catch(() => undefined) : undefined));
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, onInterrupt);

  try {
    if (!input.threadId) saveThread(thread);
    // Passwords are kept for the thread's tests and never stored with the message.
    const { text: question, added } = keepLogins(thread.id, input.question);
    if (added.length > 0) console.error(`[login] kept the password you gave as ${added.join(', ')}; it is not in Trex's records`);
    const request = await store.enqueue({
      threadId: thread.id,
      actor: currentActor(),
      question,
      followUp: input.threadId !== undefined,
    });
    markStored(request.id);
    audit('run.queued', thread.id, { request: request.id, question });
    console.error(`[accepted] request=${request.id} thread=${thread.id}`);
    if (interrupted) {
      await withdrawing;
      return EXIT_CODE.cancelled;
    }

    try {
      await ensureOrchestrator(config, store);
      let shownPosition = -1;
      let logOffset = 0;
      let checkedAt = Date.now();
      let failedRounds = 0;
      for (;;) {
        let current: TrexRequest | undefined;
        let position = 0;
        try {
          // The orchestrator can die while this message waits.
          if (Date.now() - checkedAt > RECHECK_ORCHESTRATOR_MS) {
            await ensureOrchestrator(config, store);
            checkedAt = Date.now();
          }
          current = await store.get(request.id);
          position = current?.state === 'queued' ? await store.position(current) : 0;
          failedRounds = 0;
        } catch (err) {
          failedRounds += 1;
          if (failedRounds >= MAX_FAILED_ROUNDS) throw err;
          if (failedRounds === 1) console.error(`[queue] lost contact while waiting (${(err as Error).message}); the message stays in line, retrying`);
          await sleep(RETRY_AFTER_MS);
          continue;
        }
        if (!current) throw new Error(`request ${request.id} disappeared from the queue`);
        if (current.state === 'queued') {
          if (position !== shownPosition && position > 0) {
            console.error(`[queued] request=${current.id} thread=${thread.id} position=${position}`);
            shownPosition = position;
          }
        } else {
          logOffset = printNewProgress(current.id, logOffset);
        }
        if (FINAL_STATES.includes(current.state)) {
          console.error(`[thread] continue with: node src/cli/trex.mts ask --thread ${thread.id} "<follow-up>"`);
          if (current.state === 'succeeded') console.log(current.answer ?? '');
          else console.log(current.answer ?? `Not answered (${current.state}): ${current.reason ?? 'no reason recorded'}.`);
          return EXIT_CODE[current.state];
        }
        await sleep(config.orchestrator.pollMs);
      }
    } catch (err) {
      await store.withdraw(request.id).catch(() => undefined);
      throw err;
    }
  } finally {
    // No-op if the id was already set; otherwise tells a pending interrupt nothing was stored.
    markStored(undefined);
    for (const signal of signals) process.off(signal, onInterrupt);
    await store.close();
  }
}

// Two askers racing here both spawn one; the lease lets exactly one stay.
export async function ensureOrchestrator(config: Config, store: RequestStore): Promise<void> {
  if (await orchestratorAlive(store)) return;
  mkdirSync(dirname(PATHS.orchestratorLog), { recursive: true });
  const logFd = openSync(PATHS.orchestratorLog, 'a');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('TREX_') || LOCATION_SETTINGS.includes(name)),
  );
  spawn(nodeBinary(), [CLI_ENTRY, 'serve'], { detached: true, stdio: ['ignore', logFd, logFd], env }).unref();
  closeSync(logFd);
  console.error(`[orchestrator] none was running; started one in the background (log: ${PATHS.orchestratorLog})`);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    if (await orchestratorAlive(store)) return;
    await sleep(config.orchestrator.pollMs);
  }
  throw new Error(`the orchestrator did not start within ${START_WAIT_MS / 1000}s; see ${PATHS.orchestratorLog}`);
}

// A lease alone is not proof, since it outlives a killed orchestrator until it expires.
export async function orchestratorAlive(store: RequestStore): Promise<boolean> {
  const lease = await store.currentLease();
  return lease !== undefined && isProcessAlive(lease.pid, lease.pidStartedAt);
}

function printNewProgress(requestId: string, offset: number): number {
  const file = requestLogFile(requestId);
  try {
    if (!existsSync(file)) return offset;
    const size = statSync(file).size;
    if (size <= offset) return offset;
    const fd = openSync(file, 'r');
    try {
      const chunk = Buffer.alloc(size - offset);
      readSync(fd, chunk, 0, chunk.length, offset);
      process.stderr.write(chunk);
    } finally {
      closeSync(fd);
    }
    return size;
  } catch {
    // An unreadable log must not cost the sender their answer.
    return offset;
  }
}
