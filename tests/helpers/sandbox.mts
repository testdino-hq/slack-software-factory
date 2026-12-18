// An isolated Trex world per test, driving the real CLI against the stand-in Claude; importing adds cleanup.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, afterEach } from 'node:test';

export const ROOT = resolve(import.meta.dirname, '..', '..');
const CLI = join(ROOT, 'src', 'cli', 'trex.mts');

mkdirSync(join(ROOT, 'tests', '.tmp'), { recursive: true });
export const TMP = mkdtempSync(join(ROOT, 'tests', '.tmp', 'file-'));
// A stub folder per test file: files run side by side, so cleanup kills only this file's stand-ins.
export const STUB_DIR = join(TMP, 'stub-bin');
mkdirSync(STUB_DIR);
symlinkSync(join(ROOT, 'tests', 'helpers', 'claude-stub', 'claude'), join(STUB_DIR, 'claude'));
// Copies of the sample repo are read-only, so they are made writable again before removal.
after(() => {
  spawnSync('chmod', ['-R', 'u+w', TMP]);
  rmSync(TMP, { recursive: true, force: true });
});

// A failed assertion must not leave a runner alive: the test process would wait on it.
const background = new Set<ChildProcess>();
afterEach(() => {
  for (const child of background) child.kill('SIGKILL');
  background.clear();
  spawnSync('pkill', ['-9', '-f', join(STUB_DIR, 'claude')]);
  spawnSync('pkill', ['-9', '-f', `stub-orphan ${TMP}`]);
});

export type Sandbox = { env: NodeJS.ProcessEnv; data: string; repo: string; dbName: string };

export function sandbox(extraEnv: NodeJS.ProcessEnv = {}): Sandbox {
  const dir = mkdtempSync(join(TMP, 'case-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  commitFile(repo, 'README.md', 'sample repo\n');
  mkdirSync(join(dir, 'home'));
  // Only ever a throwaway database: the queue helpers refuse to drop anything not named like this.
  const dbName = `trex_test_${randomBytes(6).toString('hex')}`;
  return {
    data: join(dir, 'data'),
    repo,
    dbName,
    env: {
      PATH: `${STUB_DIR}:${process.env.PATH}`,
      HOME: join(dir, 'home'),
      USER: process.env.USER,
      TREX_DATA_DIR: join(dir, 'data'),
      TREX_REPOS: JSON.stringify([{ name: 'repo', url: repo, branch: 'main' }]),
      TREX_GITHUB_APP_ID: '', // no test signs in to the real GitHub
      TREX_SANDBOX_ORG: '', // nor creates anything in Trex's own organisation: a test that needs it sets its own
      TREX_JIRA_URL: '', // nor reads the real Jira
      TREX_JIRA_GATEWAY: 'http://127.0.0.1:1', // if a test ever used a cloud id, nothing answers here
      TREX_JIRA_CREDENTIAL_FILE: join(dir, 'no-jira-account.env'), // never the real account: a test brings its own file
      TREX_IMAGE: 'no-such-image-in-tests', // no test starts a real container: one that needs docker brings a stand-in
      TREX_CREDENTIAL_FILE: join(dir, 'no-claude-credential.env'), // nor uses the real credential
      TREX_CONNECTIONS: '[]', // nor any of the team's own tool servers: a test that needs one brings a stand-in
      TREX_SLACK_FOLLOW_CHANNEL: 'false', // each on only in the tests about it
      TREX_SLACK_PERSONA: 'false',
      TREX_SLACK_MEMORY: 'false',
      // Set it to test against a throwaway database instead of the one a live Trex on this machine uses.
      ...(process.env.TREX_MONGO_URL ? { TREX_MONGO_URL: process.env.TREX_MONGO_URL } : {}),
      TREX_DB_NAME: dbName,
      TREX_POLL_MS: '50',
      TREX_RUNTIME: 'host',
      TREX_ACTOR: 'tester',
      TREX_STOP_GRACE_SEC: '1',
      TREX_TIMEOUT_SEC: '20', // a run a failing test leaves behind ends by itself
      ...extraEnv,
    },
  };
}

// Trex only shows runs what is committed; `alsoAdd` commits extra paths already in the folder.
export function commitFile(repo: string, name: string, content: string, alsoAdd: string[] = []): void {
  if (!existsSync(join(repo, '.git'))) gitIn(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, name), content);
  gitIn(repo, 'add', name, ...alsoAdd);
  gitIn(repo, 'commit', '-q', '-m', `add ${name}`);
}

export function gitIn(repo: string, ...args: string[]): string {
  // Scratch lives inside this repo: without a ceiling, git would climb up and act on the project itself.
  const done = spawnSync('git', ['-C', repo, '-c', 'user.name=trex-test', '-c', 'user.email=asha+trex-test@example.com', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CEILING_DIRECTORIES: TMP },
  });
  assert.equal(done.status, 0, done.stderr);
  return done.stdout.trim();
}

export function trex(box: Sandbox, args: string[], env: NodeJS.ProcessEnv = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], { env: { ...box.env, ...env }, encoding: 'utf8', timeout: 30_000 });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr };
}

export function trexAsync(box: Sandbox, args: string[]): { child: ChildProcess; done: Promise<number | null> } {
  const child = spawn(process.execPath, [CLI, ...args], { env: box.env, stdio: 'ignore' });
  background.add(child);
  return { child, done: new Promise((res) => child.on('close', res)) };
}

export function trexBackground(box: Sandbox, args: string[], env: NodeJS.ProcessEnv = {}, ownProcessGroup = false) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...box.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: ownProcessGroup });
  background.add(child);
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (err += chunk));
  const done = new Promise<{ code: number | null; out: string; err: string }>((res) =>
    child.on('close', (code) => res({ code, out: out.trim(), err })),
  );
  return { child, done, seen: () => err };
}

export const threadIds = (box: Sandbox): string[] =>
  existsSync(join(box.data, 'threads')) ? readdirSync(join(box.data, 'threads')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, 8)) : [];
export const thread = (box: Sandbox, id: string) => JSON.parse(readFileSync(join(box.data, 'threads', `${id}.json`), 'utf8'));
export const lockPath = (box: Sandbox, id: string) => join(box.data, 'threads', `${id}.lock`);
export const auditLog = (box: Sandbox) =>
  readFileSync(join(box.data, 'audit', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
export const stubRunning = (sessionId: string) => spawnSync('pgrep', ['-f', sessionId], { encoding: 'utf8' }).stdout.trim() !== '';

export async function waitFor(condition: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Starts a run that waits until stopped, and returns once the stand-in CLI is idle.
export async function startHangingRun(box: Sandbox) {
  const run = trexAsync(box, ['run', 'STUB:hang']);
  await waitFor(() => threadIds(box).length === 1, 'the thread record');
  const id = threadIds(box)[0];
  const { sessionId } = thread(box, id);
  await waitFor(() => stubRunning(sessionId), 'the CLI process');
  // Killed while still writing, the CLI would die on its own broken pipe and the test would prove nothing.
  const events = join(box.data, 'audit', 'runs', id, `${id}-1.events.jsonl`);
  await waitFor(() => existsSync(events) && readFileSync(events, 'utf8').includes('tool_result'), 'the run to reach its waiting point');
  return { ...run, id, sessionId };
}
