#!/usr/bin/env node
// Trex's command line: `serve` runs the orchestrator (the queue worker), `slack` the Slack gateway,
// `ask` and `run` send a message, and the rest inspect or manage threads, repositories and the
// sandbox organisation. Run it with no arguments for the full list.
// Exit codes of ask and run: 0 ok, 1 failed, 2 usage/refused, 3 no credential, 4 dropped, 124 timeout, 130 cancel.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { audit, currentActor } from '../core/audit.mts';
import { prepareBundle } from '../core/bundle.mts';
import { loadConfig, type Config, CLI_ENTRY, nodeBinary } from '../core/config.mts';
import { executeRun, stopThread, type RunOutcome } from '../core/run.mts';
import { SnapshotError } from '../core/workspace.mts';
import { isRunnerAlive, isThreadId, listThreads, readLock, type RunStatus } from '../core/threads.mts';
import { runBatch } from '../orchestrator/batch.mts';
import { KNOWLEDGE_USAGE, knowledgeCommand } from './knowledge.mts';
import { ask, orchestratorAlive } from '../orchestrator/client.mts';
import { serve } from '../orchestrator/service.mts';
import { containerSelfTest } from '../runtime/container.mts';
import { LOST_ROLE, runSlackGateway, SLACK_AWAY } from '../slack/bolt.mts';
import { openStore } from '../store/mongo.mts';
import { StoreUnavailableError } from '../store/types.mts';

const RUN_EXIT_CODE: Record<RunStatus, number> = { succeeded: 0, failed: 1, timed_out: 124, cancelled: 130 };
const USAGE = `usage: node src/cli/trex.mts <command>
  ask [--thread <id>] "<question>"     send a message; it waits its turn if the thread is busy
  stop <id>                            stop the run in progress on a thread
  forget-logins <id>                   forget any password kept for a thread's tests
  sandbox create <name> <folder> [--description "<text>"]   a private repository in Trex's own organisation, holding the folder
  sandbox push <repo> <branch> <folder>   the folder, whole, as one new commit on main or run/<name> of such a repository
  sandbox lab-key                      make the device lab's own key, and say how to give it to the lab
  queue                                show the orchestrator and what is waiting or running
  list                                 show known threads
  repos                                refresh Trex's copies of the repositories and show them
  serve                                run the orchestrator in this terminal
  slack                                connect to Slack and answer mentions there
  batch "<q>" "<id>::<follow-up>" ...  run several at once
  selftest                             check the container's restrictions (no Claude call)
${KNOWLEDGE_USAGE}`;

const [command, ...rest] = process.argv.slice(2);
let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[error] ${(err as Error).message}`);
  process.exit(2);
}

try {
  switch (command) {
    case 'ask': {
      const { threadId, question } = await readMessage(rest);
      process.exit(await ask(config, { threadId, question }));
    }
    case 'run':
      process.exit(await runDirectly(rest));
    case 'serve':
      process.exit(await serve(config));
    case 'slack':
      process.exit(rest.includes('--once') ? await runSlackGateway(config) : await keepSlackGatewayUp());
    case 'forget-logins': {
      const { forgetLogins } = await import('../tasks/logins.mts');
      if (!isThreadId(rest[0])) usage();
      console.log(forgetLogins(rest[0]) ? `forgot what was kept for thread ${rest[0]}` : `nothing was kept for thread ${rest[0]}`);
      process.exit(0);
    }
    case 'sandbox': {
      const { createSandboxRepo, pushSandboxBranch, SandboxNotPrivate, SandboxRefused } = await import('../tasks/sandbox.mts');
      if (rest[0] === 'lab-key') {
        const { makeLabKey } = await import('../tasks/devicelab.mts');
        const { file, made } = makeLabKey(config);
        console.log(`${made ? 'made' : 'already there'}: ${file} (readable by you only; its contents are never printed)`);
        console.log(`give it to the lab once: gh secret set LAB_KEY --repo ${config.sandbox?.org}/device-lab < ${file}`);
        process.exit(0);
      }
      if (rest[0] === 'push') {
        const [, repo, branch, folder] = rest;
        if (!repo || !branch || !folder) usage();
        try {
          const done = await pushSandboxBranch(config, { repo, branch, folder: resolve(folder), actor: currentActor() });
          console.log(done.changed ? `pushed ${done.commit.slice(0, 12)} to ${branch} of ${config.sandbox?.org}/${repo}` : `nothing changed on ${branch} of ${config.sandbox?.org}/${repo} (${done.commit.slice(0, 12)})`);
          process.exit(0);
        } catch (err) {
          console.error(`[sandbox] ${(err as Error).message}`);
          process.exit(err instanceof SandboxRefused ? 2 : err instanceof SandboxNotPrivate ? 3 : 1);
        }
      }
      const at = rest.indexOf('--description');
      const description = at >= 0 ? (rest[at + 1] ?? '') : '';
      const [action, name, folder] = at >= 0 ? rest.slice(0, at) : rest;
      if (action !== 'create' || !name || !folder) usage();
      try {
        const made = await createSandboxRepo(config, { name, description, folder: resolve(folder), actor: currentActor() });
        console.log(`created ${made.url} (private), first commit ${made.commit.slice(0, 12)}`);
        process.exit(0);
      } catch (err) {
        console.error(`[sandbox] ${(err as Error).message}`);
        process.exit(err instanceof SandboxRefused ? 2 : err instanceof SandboxNotPrivate ? 3 : 1);
      }
    }
    case 'stop':
      process.exit(await stop(rest[0]));
    case 'queue':
      process.exit(await showQueue());
    case 'list':
      list();
      process.exit(0);
    case 'knowledge': {
      const code = await knowledgeCommand(config, rest);
      if (code === undefined) usage();
      process.exit(code);
    }
    case 'repos':
      process.exit(await showRepos(rest.includes('--json')));
    case 'batch':
      if (rest.length === 0) usage();
      process.exit((await runBatch(rest)) ? 0 : 1);
    case 'selftest':
      process.exit((await containerSelfTest(config)) ? 0 : 1);
    default:
      usage();
  }
} catch (err) {
  console.error(`[error] ${(err as Error).message}`);
  process.exit(err instanceof StoreUnavailableError ? 2 : 1);
}

type Message = { threadId?: string; question: string; resultFile?: string; progressFile?: string; contextFile?: string };

async function readMessage(args: string[]): Promise<Message> {
  // Everything after a bare `--` is the question verbatim, even if it looks like a flag.
  const end = args.indexOf('--');
  const options = end >= 0 ? args.slice(0, end) : args;
  const verbatim = end >= 0 ? args.slice(end + 1) : [];
  const valueOf = (flag: string): string | undefined => {
    const at = options.indexOf(flag);
    return at >= 0 ? options[at + 1] : undefined;
  };
  const flagged = new Set(['--thread', '--result', '--progress', '--context'].flatMap((flag) => {
    const at = options.indexOf(flag);
    return at >= 0 ? [at, at + 1] : [];
  }));
  // All non-flag words form the question, so an unquoted question is not cut short.
  const words = [...options.filter((_, i) => !flagged.has(i)), ...verbatim];
  const question = words.length > 0 ? words.join(' ') : await readStdin();
  const threadId = valueOf('--thread');
  if (!question.trim() || (options.includes('--thread') && !isThreadId(threadId))) usage();
  return { threadId, question, resultFile: valueOf('--result'), progressFile: valueOf('--progress'), contextFile: valueOf('--context') };
}

// Restarts the gateway after transient exits, but not after exit 0, bad setup or a refused credential.
async function keepSlackGatewayUp(): Promise<number> {
  const asked = Number(process.env.TREX_SLACK_RESTART_MS ?? 5_000);
  const FIRST_WAIT_MS = Number.isFinite(asked) && asked >= 100 ? asked : 5_000;
  const KILL_AFTER_MS = 15_000;
  let wait = FIRST_WAIT_MS;
  let stopping = false;
  let child: ChildProcess | undefined;
  let wake: (() => void) | undefined;
  const stop = (signal: NodeJS.Signals) => () => {
    stopping = true;
    wake?.();
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill(signal);
    // A child that ignores the signal is killed so it cannot keep this process alive.
    const stuck = child;
    setTimeout(() => stuck.exitCode === null && stuck.signalCode === null && stuck.kill('SIGKILL'), KILL_AFTER_MS).unref();
  };
  process.on('SIGTERM', stop('SIGTERM'));
  process.on('SIGINT', stop('SIGINT'));
  for (;;) {
    const startedAt = Date.now();
    child = spawn(nodeBinary(), [CLI_ENTRY, 'slack', '--once'], { stdio: 'inherit' });
    const code = await new Promise<number>((done) => {
      child?.once('close', (exit, signal) => done(exit ?? (signal ? 1 : 0)));
      child?.once('error', () => done(1));
    });
    if (stopping) return 0;
    if (code === 0 || code === 2 || code === 3) return code;
    // Backoff resets after five healthy minutes.
    if (Date.now() - startedAt > 5 * 60_000) wait = FIRST_WAIT_MS;
    console.error(`${new Date().toISOString()} [slack] the gateway stopped (${code === LOST_ROLE ? 'the database was away' : code === SLACK_AWAY ? 'Slack could not be reached' : `exit ${code}`}); starting it again in ${Math.round(wait / 100) / 10}s`);
    await new Promise<void>((later) => {
      const timer = setTimeout(later, wait);
      wake = () => {
        clearTimeout(timer);
        later();
      };
    });
    wake = undefined;
    if (stopping) return 0;
    wait = Math.min(wait * 2, 60_000);
  }
}

// One run with no queue; the orchestrator starts every run this way and reads the result file.
async function runDirectly(args: string[]): Promise<number> {
  const { threadId, question, resultFile, progressFile, contextFile } = await readMessage(args);
  const outcome = await executeRun(config, { threadId, question, progressFile, context: readOnce(contextFile) });
  if (resultFile) writeOutcome(resultFile, outcome);
  if (outcome.kind === 'refused') {
    console.error(`[refused] ${outcome.message}`);
    return outcome.reason === 'no_credential' ? 3 : 2;
  }
  console.error(`[thread] continue with: node src/cli/trex.mts ask --thread ${outcome.thread.id} "<follow-up>"`);
  console.log(outcome.answer);
  for (const file of outcome.files ?? []) console.error(`[file] ${file}`);
  return RUN_EXIT_CODE[outcome.status];
}

// What Slack knows about a request only adds to it: without the file the question is answered all the same.
function readOnce(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`[context] not read: ${(err as Error).message}`);
    return undefined;
  } finally {
    rmSync(file, { force: true });
  }
}

// Renamed into place, so the orchestrator never reads half a file.
function writeOutcome(file: string, outcome: RunOutcome): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(outcome));
  renameSync(`${file}.tmp`, file);
}

async function stop(threadId: string | undefined): Promise<number> {
  if (!isThreadId(threadId)) usage();
  let requestRecorded = false;
  // Stopped through the queue so the orchestrator stays in charge of its own runs.
  try {
    const store = await openStore(config);
    try {
      const request = await store.requestStop(threadId);
      if (request) {
        // Audited here because only this process knows who asked.
        audit('run.stop_requested', threadId, { request: request.id, reason: 'cancelled', via: 'stop command', stage: 'requested' });
        requestRecorded = true;
        if (await orchestratorAlive(store)) {
          console.error(`[stop] asked request ${request.id} on thread ${threadId} to stop`);
          return 0;
        }
        console.error(`[stop] no orchestrator is running to pass this on; stopping the run on thread ${threadId} directly`);
      }
    } finally {
      await store.close();
    }
  } catch (err) {
    if (!(err instanceof StoreUnavailableError)) throw err;
  }
  const { stopped, gone, message } = stopThread(config, threadId, requestRecorded);
  // A flagged request with no process left is settled by the next orchestrator.
  const settledLater = !stopped && gone && requestRecorded;
  console.error(`[stop] ${settledLater ? 'its run process is already gone; the request is marked to stop' : message}`);
  return stopped || settledLater ? 0 : 1;
}

async function showQueue(): Promise<number> {
  const store = await openStore(config);
  try {
    const lease = await store.currentLease();
    console.log((await orchestratorAlive(store)) && lease ? `orchestrator: running (pid ${lease.pid})` : 'orchestrator: not running (the next ask starts it)');
    const active = await store.active();
    if (active.length === 0) console.log('nothing is waiting or running');
    for (const r of active) {
      console.log(`${r.id.padEnd(6)}  ${r.state.padEnd(7)}  ${r.threadId}  ${r.actor.padEnd(16)}  ${r.question.replace(/\s+/g, ' ').slice(0, 60)}`);
    }
    return 0;
  } finally {
    await store.close();
  }
}

function list(): void {
  for (const t of listThreads()) {
    const lock = readLock(t.id);
    const state = lock && isRunnerAlive(lock) ? 'RUNNING' : (t.runs.at(-1)?.status ?? (t.runs.length === 0 ? 'no runs' : 'unknown'));
    console.log(
      `${t.id}  ${(t.runtime ?? 'host').padEnd(9)}  runs=${String(t.runs.length).padEnd(2)}  ${state.padEnd(9)}  ${t.createdAt.slice(0, 19)}  ${(t.runs[0]?.question ?? '').replace(/\s+/g, ' ').slice(0, 60)}`,
    );
  }
}

// Same preparation as a new thread, so it also pre-fetches; --json is for a program about to start one.
async function showRepos(forProgram: boolean): Promise<number> {
  try {
    const { pinned: bundle, dir, stale } = await prepareBundle(config, !forProgram);
    if (forProgram) {
      console.log(JSON.stringify({ bundle: bundle.id, dir, stale }));
      return 0;
    }
    for (const r of bundle.repos) {
      const old = stale.find((s) => s.repo === r.name);
      console.log(
        `${r.name.padEnd(26)}  ${r.branch.padEnd(8)}  ${r.commit.slice(0, 12)}  ${String(Object.keys(r.branches).length).padStart(3)} branches  ${old ? `NOT REFRESHED (last ${old.refreshedAt.slice(0, 19)}Z)` : 'fresh'}`,
      );
    }
    console.log(`bundle ${bundle.id}`);
    return stale.length === 0 ? 0 : 1;
  } catch (err) {
    if (!(err instanceof SnapshotError)) throw err;
    console.error(`[refused] ${err.message}`);
    return 2;
  }
}

function usage(): never {
  console.error(USAGE);
  process.exit(2);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
