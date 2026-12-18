// Thread records and the one-run-per-thread lock. One JSON file per thread under data/threads/.
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS, realPath, type Config, type RuntimeName } from './config.mts';
import { isProcessAlive } from './process.mts';
import { prepareBundle, type Prepared, type Stale } from './bundle.mts';

export type RunStatus = 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

type ThreadRun = {
  at: string;
  run?: string;
  actor?: string;
  question: string;
  status?: RunStatus;
  elapsedMs?: number;
  turns?: number;
  costUsd?: number;
};

export type Thread = {
  id: string;
  sessionId: string;
  runtime: RuntimeName;
  repo: string; // the folder a run works in: its bundle's
  // Once a thread becomes a task (code change) or a test, every later message continues it.
  kind?: 'task' | 'test';
  taskRequest?: string; // the message that made it so: what a task's branch and pull requests are named for
  bundle?: string; // the fixed version of every repository this thread reads
  stale?: Stale[]; // repositories that could not be refreshed when the thread started
  sourceRepo?: string; // threads from before bundles: one repository's checkout, and the commit copied from it
  commit?: string;
  model: string;
  image?: string;
  createdAt: string;
  runs: ThreadRun[];
};

export type RunLock = {
  pid: number;
  pidStartedAt: string;
  run: string;
  runtime: RuntimeName;
  runName: string;
  sessionId: string;
  startedAt: string;
  question: string;
  publishing?: boolean; // the run has ended and its change is being judged and published: not to be written off
};

const THREAD_ID = /^[0-9a-f]{8}$/;

export function isThreadId(value: string | undefined): value is string {
  return value !== undefined && THREAD_ID.test(value);
}

// Throws SnapshotError when the code cannot be got ready; `prepare` lets a caller do that work in a child.
export async function newThread(config: Config, prepare: () => Promise<Prepared> = () => prepareBundle(config)): Promise<Thread> {
  const prepared = await prepare();
  const sessionId = randomUUID();
  return {
    id: sessionId.slice(0, 8),
    sessionId,
    runtime: config.runtime,
    repo: prepared.dir,
    bundle: prepared.bundle,
    stale: prepared.stale.length > 0 ? prepared.stale : undefined,
    model: config.model,
    image: config.runtime === 'container' ? config.container.image : undefined,
    createdAt: new Date().toISOString(),
    runs: [],
  };
}

export function loadThread(id: string): Thread | undefined {
  const file = join(PATHS.threads, `${id}.json`);
  if (!isThreadId(id) || !existsSync(file)) return undefined;
  const thread: Thread = JSON.parse(readFileSync(file, 'utf8'));
  thread.repo = realPath(thread.repo); // records written before paths were resolved may hold a symlink
  return thread;
}

export function saveThread(thread: Thread): void {
  writeAtomically(join(PATHS.threads, `${thread.id}.json`), thread);
}

export function listThreads(): Thread[] {
  if (!existsSync(PATHS.threads)) return [];
  return readdirSync(PATHS.threads)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(PATHS.threads, f), 'utf8')) as Thread)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function lockFile(id: string): string {
  return join(PATHS.threads, `${id}.lock`);
}

export function readLock(id: string): RunLock | undefined {
  return readJson(lockFile(id));
}

// Exclusive create, so of two runs racing for one thread exactly one gets the lock.
export function acquireLock(id: string, lock: RunLock): { busyWith?: RunLock; replaced?: RunLock } {
  mkdirSync(PATHS.threads, { recursive: true });
  let replaced: RunLock | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(lockFile(id), `${JSON.stringify(lock)}\n`, { flag: 'wx' });
      return { replaced };
    } catch {
      const holder = readLock(id);
      if (holder && isRunnerAlive(holder)) return { busyWith: holder };
      if (holder && clearStaleLock(id, holder)) replaced = holder;
    }
  }
  throw new Error(`could not take the lock for thread ${id}`);
}

export function updateLock(id: string, lock: RunLock): void {
  if (readLock(id)?.pid === lock.pid) writeAtomically(lockFile(id), lock);
}

export function releaseLock(id: string, pid: number = process.pid): void {
  if (readLock(id)?.pid === pid) rmSync(lockFile(id), { force: true });
}

// Moved aside then checked, so a slower racer never deletes the fresh lock a faster one just created.
export function clearStaleLock(id: string, stale: RunLock): boolean {
  const aside = `${lockFile(id)}.stale-${process.pid}`;
  try {
    renameSync(lockFile(id), aside);
  } catch {
    return false; // someone else already cleared it
  }
  const moved = readJson<RunLock>(aside);
  const isTheStaleOne = moved?.pid === stale.pid && moved.startedAt === stale.startedAt;
  if (!isTheStaleOne) {
    try {
      linkSync(aside, lockFile(id)); // put a live lock back; fails harmlessly if a newer one exists
    } catch {
      // a newer lock is in place
    }
  }
  rmSync(aside, { force: true });
  return isTheStaleOne;
}

// An uncheckable runner counts as alive: a wrong refusal is recoverable, taking a live runner's lock is not.
export function isRunnerAlive(lock: RunLock): boolean {
  return isProcessAlive(lock.pid, lock.pidStartedAt);
}

function writeAtomically(file: string, value: unknown): void {
  mkdirSync(PATHS.threads, { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export { isProcessAlive, processStartTime } from './process.mts';
