// Trex's own bare git store of each repository; nothing is ever read from, or written to, anyone's checkout.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitAccess, isOnGitHub, type GitAccess } from '../credentials/github.mts';
import { PATHS, type Config, type RepoSpec } from './config.mts';
import { isProcessAlive, processStartTime } from './process.mts';
import { GIT_ENV, git, must, SnapshotError } from './workspace.mts';

export type BranchPin = { commit: string; date: string; subject: string };

// refreshedAt: when the store last matched its source. problem: why this refresh failed, when it did.
type Mirror = { spec: RepoSpec; dir: string; refreshedAt: string; problem?: string };

const FIRST_FETCH_MS = 15 * 60_000; // a whole repository's history
const REFRESH_MS = 60_000; // only what changed; an unreachable source must not hold a question for long
const LOCK_POLL_MS = 100;
const STOP_GRACE_MS = 5_000;
const LOCK_TOO_OLD_MS = FIRST_FETCH_MS + 60_000; // no fetch lasts longer, so a lock this old was left behind

export const mirrorDir = (name: string): string => join(PATHS.mirrors, `${name}.git`);
const stampFile = (dir: string): string => `${dir}.refreshed`;
const lockFile = (dir: string): string => `${dir}.fetching`;

// A failed refresh falls back to the last good copy (reported); `patient` gives it the first-fetch timeout.
export async function refreshMirrors(config: Config, patient = false): Promise<Mirror[]> {
  mkdirSync(PATHS.mirrors, { recursive: true });
  // One sign-in serves every repository on GitHub; with none there, GitHub is not contacted at all.
  const access = await gitAccess(config.repos.some((spec) => isOnGitHub(spec.url)) ? config.github : undefined);
  // Every fetch is seen through to its end before any failure is reported, so none is left running.
  const done = await Promise.allSettled(config.repos.map((spec) => refresh(spec, patient, access)));
  const failed = done.find((d) => d.status === 'rejected');
  if (failed) throw failed.reason;
  return done.map((d) => (d as PromiseFulfilledResult<Mirror>).value);
}

// The stamp holds when the last good fetch began: what the store holds is the source as of then.
const stampTime = (dir: string): number => (existsSync(stampFile(dir)) ? Date.parse(readFileSync(stampFile(dir), 'utf8').trim()) : 0);

async function refresh(spec: RepoSpec, patient: boolean, access: GitAccess): Promise<Mirror> {
  const dir = mirrorDir(spec.name);
  const hadCopy = existsSync(stampFile(dir));
  const mine = access.for(spec.url);
  const problem = mine.problem ?? (await fetchAll(spec, dir, hadCopy && !patient ? REFRESH_MS : FIRST_FETCH_MS, mine.env, access.redact));
  if (problem !== undefined && !hadCopy) throw new SnapshotError(`could not get ${spec.name} from ${spec.url}: ${problem}`);
  return { spec, dir, refreshedAt: readFileSync(stampFile(dir), 'utf8').trim(), problem };
}

async function fetchAll(spec: RepoSpec, dir: string, timeoutMs: number, env: Record<string, string>, redact: GitAccess['redact']): Promise<string | undefined> {
  const asked = Date.now();
  const deadline = asked + timeoutMs;
  // Two fetches into one store at once can fail each other on a branch both want to move.
  let lock: string | undefined;
  while (!(lock = takeLock(dir))) {
    if (Date.now() > deadline) return 'another refresh of it did not finish in time';
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
  try {
    // A fetch by another command that began after this one was asked for has seen everything this one would.
    if (stampTime(dir) >= asked) return undefined;
    if (!existsSync(join(dir, 'HEAD'))) must(git(PATHS.mirrors, ['init', '--quiet', '--bare', dir]), `could not create the store for ${spec.name}`);
    const began = new Date().toISOString();
    const problem = await fetchOnce(spec, dir, deadline, env, redact);
    if (problem === undefined) writeFileSync(stampFile(dir), `${began}\n`); // while the lock is held, so whoever waits for it sees this refresh
    return problem;
  } finally {
    releaseLock(dir, lock);
  }
}

// Process groups of fetches in flight, killed with this process so none outlives the lock it ran under.
const fetching = new Set<number>();
const endGroup = (group: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-group, signal);
  } catch {
    // already gone
  }
};
const endAllFetches = (): void => fetching.forEach((group) => endGroup(group, 'SIGKILL'));
const onSignal = (signal: NodeJS.Signals): void => {
  endAllFetches();
  watchForExit(false);
  process.kill(process.pid, signal); // now with nothing of ours listening, it does what it would have done
};
// Only while a fetch runs: the rest of the time other code decides what a signal means.
function watchForExit(on: boolean): void {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process[on ? 'on' : 'off'](signal, onSignal);
  process[on ? 'on' : 'off']('exit', endAllFetches);
}

function fetchOnce(spec: RepoSpec, dir: string, deadline: number, env: Record<string, string>, redact: GitAccess['redact']): Promise<string | undefined> {
  return new Promise((done) => {
    // Every branch, exactly as the source has it: moved, rewound or deleted there means the same here.
    const child = spawn(
      'git',
      ['-C', dir, '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=30', 'fetch', '--quiet', '--prune', '--no-tags', '--force', spec.url, '+refs/heads/*:refs/heads/*'],
      // Its own process group, so a fetch that is ended takes the helper it started (https, ssh) with it.
      { env: { ...GIT_ENV(), ...env }, stdio: ['ignore', 'ignore', 'pipe'], detached: true },
    );
    const group = child.pid;
    if (group !== undefined) {
      if (fetching.size === 0) watchForExit(true);
      fetching.add(group);
    }
    let stderr = '';
    let outOfTime = false;
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    let force: NodeJS.Timeout | undefined;
    // Asked first, so git can clear its own lock files; one left behind would fail every later fetch.
    const timer = setTimeout(() => {
      outOfTime = true;
      if (group === undefined) return;
      endGroup(group, 'SIGTERM');
      force = setTimeout(() => endGroup(group, 'SIGKILL'), STOP_GRACE_MS);
    }, Math.max(deadline - Date.now(), 1000));
    const finish = (problem: string | undefined): void => {
      clearTimeout(timer);
      clearTimeout(force);
      if (group !== undefined && fetching.delete(group) && fetching.size === 0) watchForExit(false);
      done(problem);
    };
    child.once('error', (err) => finish(`git could not be run: ${err.message}`));
    child.once('close', (code) => {
      if (code === 0) finish(undefined);
      else finish(outOfTime ? 'it took too long' : redact(lastLine(stderr)) || `git fetch ended with code ${code}`);
    });
  });
}

const lastLine = (text: string): string => text.trim().split('\n').at(-1)?.replace(/^(fatal|error): /, '') ?? '';

type FetchLock = { pid: number; pidStartedAt: string; token: string };

// Returns the written content (proof of ownership at release), or undefined while another live holder has it.
function takeLock(dir: string): string | undefined {
  const mine = JSON.stringify({ pid: process.pid, pidStartedAt: ownStartTime(), token: randomUUID() } satisfies FetchLock);
  try {
    writeFileSync(lockFile(dir), mine, { flag: 'wx' });
    return mine;
  } catch {
    let found: string;
    let age: number;
    try {
      found = readFileSync(lockFile(dir), 'utf8');
      age = Date.now() - statSync(lockFile(dir)).mtimeMs;
    } catch {
      return undefined; // released between the two calls; the next attempt takes it
    }
    if (age < LOCK_TOO_OLD_MS) {
      let holder: FetchLock | undefined;
      try {
        holder = JSON.parse(found);
      } catch {
        // not readable yet: a holder between creating the file and writing to it
      }
      // The start time tells the holder from a later process that was given its id.
      if (holder ? isProcessAlive(holder.pid, holder.pidStartedAt) : age < 10_000) return undefined;
    }
    // Moved aside, not deleted, so only one racer wins; a lock that changed since it was judged is put back.
    const aside = `${lockFile(dir)}.abandoned-${process.pid}`;
    try {
      renameSync(lockFile(dir), aside);
      if (readFileSync(aside, 'utf8') !== found) linkSync(aside, lockFile(dir));
    } catch {
      // someone else cleared it, or took it, first
    }
    rmSync(aside, { force: true });
    return undefined;
  }
}

// Only the holder's own lock is removed: one taken over as too old may belong to someone else by now.
function releaseLock(dir: string, mine: string): void {
  try {
    if (readFileSync(lockFile(dir), 'utf8') === mine) rmSync(lockFile(dir));
  } catch {
    // already gone
  }
}

let startTime: string | undefined;
const ownStartTime = (): string => (startTime ??= processStartTime(process.pid));

export function branchesOf(dir: string): Record<string, BranchPin> {
  const listed = git(dir, ['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)%00%(subject)', 'refs/heads']);
  must(listed, `could not list the branches in ${dir}`);
  const branches: Record<string, BranchPin> = {};
  for (const line of listed.stdout.split('\n').filter(Boolean)) {
    const [name, commit, date, subject] = line.split('\0');
    // Kept in one time zone: dates as their committers wrote them do not sort, or compare, by time.
    branches[name] = { commit, date: new Date(date).toISOString(), subject: subject ?? '' };
  }
  return branches;
}
