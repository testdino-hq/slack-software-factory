// Trex's sandbox org cannot enforce privacy, so each repo is checked private before anything is pushed.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit } from '../core/audit.mts';
import { PATHS, type Config } from '../core/config.mts';
import { GitHubSignInError, signIn } from '../credentials/github.mts';
import { ASSIGNED_CREDENTIAL, ISSUED_CREDENTIAL } from '../knowledge/screen.mts';
import { parse } from 'yaml';

// A name GitHub keeps exactly as given.
const NAME = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,62}$/;
const MAX_DESCRIPTION = 200;
const RUN_BRANCH = /^(main|run\/[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,39})$/;
const MAX_FILE_BYTES = 1024 * 1024;
const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024;
const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
// A just-created repository can take a moment to answer to a token scoped to it.
const VISIBLE_TRIES = 5;
const VISIBLE_WAIT_MS = 2_000;

export type SandboxRepo = { fullName: string; url: string; commit: string };
// Nothing was made.
export class SandboxRefused extends Error {}
export class SandboxFailed extends Error {}
// Made but not private: nothing is put in it and a person must look.
export class SandboxNotPrivate extends Error {}

// Only the thread that made a repository may change or run it.
const ownersDir = (): string => join(PATHS.state, 'sandbox-owners');
export const REPOS_PER_THREAD = 5;

export function repoOwner(repo: string): string | undefined {
  if (!NAME.test(repo)) return undefined;
  const file = join(ownersDir(), repo);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined;
}

export function reposMadeBy(thread: string): number {
  if (!existsSync(ownersDir())) return 0;
  return readdirSync(ownersDir()).filter((repo) => repoOwner(repo) === thread).length;
}

// Claimed before GitHub is asked; the name stays the thread's unless released by releaseRepo.
export function claimRepo(repo: string, thread: string): void {
  if (!NAME.test(repo)) throw new SandboxRefused(`"${repo}" is not a usable name`);
  mkdirSync(ownersDir(), { recursive: true });
  try {
    writeFileSync(join(ownersDir(), repo), thread, { flag: 'wx', mode: 0o600 });
  } catch {
    if (repoOwner(repo) !== thread) throw new SandboxRefused(`${repo} belongs to another thread`);
  }
}

// Only for a repository refused before GitHub was asked for it.
export function releaseRepo(repo: string, thread: string): void {
  if (repoOwner(repo) === thread) rmSync(join(ownersDir(), repo), { force: true });
}

// Files are copied, screened and committed before GitHub is asked, so a refusal leaves nothing behind.
export async function createSandboxRepo(config: Config, request: { name: string; description: string; folder: string; actor: string; thread?: string }): Promise<SandboxRepo> {
  const { sandbox, github } = config;
  if (!sandbox || !github) throw new SandboxRefused('no sandbox organisation is set up (sandbox in the settings, with github)');
  const named = [
    ...(NAME.test(request.name) ? [] : [`"${request.name}" is not a usable name: lowercase letters, digits and single dashes, 2 to 63 characters`]),
    ...(request.description.length <= MAX_DESCRIPTION && !/[\u0000-\u001f]/.test(request.description) ? [] : [`the description must be one line of at most ${MAX_DESCRIPTION} characters`]),
  ];
  if (named.length > 0) throw new SandboxRefused(named.join('; '));

  const stage = mkdtempSync(join(tmpdir(), 'trex-sandbox-'));
  try {
    const files = freeze(request.folder, stage);
    const record = join(stage, 'record');
    const commit = firstCommit(config, files, record);

    const app = { ...github, installationId: sandbox.installationId };
    const fullName = `${sandbox.org}/${request.name}`;
    const where = request.thread ?? 'sandbox';
    const noted = { repo: fullName, actor: request.actor, ...(request.thread ? { thread: request.thread } : {}) };
    // The creating token may do nothing else.
    const creating = await session(app, { permissions: { repository_creation: 'write' } });
    let created: { status: number; body: Record<string, unknown> };
    try {
      created = await creating.api('POST', `/orgs/${sandbox.org}/repos`, {
        name: request.name,
        description: request.description,
        private: true,
        visibility: 'private',
        has_issues: false,
        has_projects: false,
        has_wiki: false,
        auto_init: false,
      });
    } catch (err) {
      // GitHub may have made it anyway, so it is audited for a person to check.
      audit('sandbox.unclear', where, { ...noted, reason: (err as Error).message });
      throw err;
    } finally {
      await creating.close();
    }
    if (created.status === 422 && /already exists/i.test(JSON.stringify(created.body))) throw new SandboxRefused(`${fullName} already exists`);
    if (created.status !== 201) {
      if (created.status >= 500) audit('sandbox.unclear', where, { ...noted, reason: `GitHub answered ${created.status}` });
      throw new SandboxFailed(`GitHub did not create ${fullName} (it answered ${created.status}${typeof created.body.message === 'string' ? `: ${created.body.message.slice(0, 200)}` : ''})`);
    }
    audit('sandbox.created', where, { ...noted, reported: [created.body.private, created.body.visibility] });

    // Privacy is checked twice: in the create answer and again with a token scoped to the repository.
    const filling = await session(app, { permissions: { contents: 'write', workflows: 'write' }, repositories: [request.name] });
    try {
      let asked = await filling.api('GET', `/repos/${fullName}`);
      for (let tries = 1; asked.status !== 200 && tries < VISIBLE_TRIES; tries += 1) {
        await new Promise((done) => setTimeout(done, VISIBLE_WAIT_MS));
        asked = await filling.api('GET', `/repos/${fullName}`);
      }
      if (asked.status !== 200) throw new SandboxFailed(`${fullName} was created, and GitHub would not say what it is (it answered ${asked.status}): nothing was put in it`);
      const visibility = [created.body.private, created.body.visibility, asked.body.private, asked.body.visibility];
      if (visibility.join() !== 'true,private,true,private') {
        audit('sandbox.not_private', where, { ...noted, reported: visibility });
        throw new SandboxNotPrivate(`${fullName} was created but GitHub does not report it as private (${visibility.join(', ')}): nothing was put in it, and a person must make it private or delete it`);
      }
      const pushed = pinnedGit(record, files, ['push', '--quiet', '--no-verify', `https://github.com/${fullName}.git`, 'refs/heads/main:refs/heads/main'], filling.gitEnv);
      if (pushed.status !== 0) throw new SandboxFailed(`${fullName} was created, and the files could not be pushed: ${filling.redact(lastLine(pushed.stderr))}`);
      audit('sandbox.pushed', where, { ...noted, commit });
      return { fullName, url: `https://github.com/${fullName}`, commit };
    } finally {
      await filling.close();
    }
  } finally {
    removeStage(stage);
  }
}

// Only this screened copy is pushed; `trusted` holds tracked team code, checked only against GitHub's limit.
function freeze(folder: string, stage: string, trusted?: string): string {
  const files = join(stage, 'files');
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new SandboxRefused(`${folder} is not a folder (a link to one is not taken)`);
  try {
    // Links are copied as links, to be refused below; nothing a link points at is read.
    cpSync(folder, files, { recursive: true, dereference: false, verbatimSymlinks: true });
  } catch (err) {
    throw new SandboxRefused(`the files could not be copied: ${(err as Error).message}`);
  }
  const problems = filesProblems(files, trusted);
  if (problems.length > 0) throw new SandboxRefused(problems.join('; '));
  return files;
}

// One unforced commit of the whole folder, after re-checking privacy; a run branch must be new unless `extend`.
export async function pushSandboxBranch(config: Config, request: { repo: string; branch: string; folder: string; actor: string; thread?: string; trusted?: string; extend?: boolean }): Promise<{ commit: string; changed: boolean }> {
  const { sandbox, github } = config;
  if (!sandbox || !github) throw new SandboxRefused('no sandbox organisation is set up (sandbox in the settings, with github)');
  if (!NAME.test(request.repo)) throw new SandboxRefused(`"${request.repo}" is not a usable name`);
  if (!RUN_BRANCH.test(request.branch)) throw new SandboxRefused(`"${request.branch}" is not a branch Trex pushes to: main, or run/ and a short name`);
  const stage = mkdtempSync(join(tmpdir(), 'trex-sandbox-'));
  try {
    const files = freeze(request.folder, stage, request.trusted);
    const record = join(stage, 'record');
    const app = { ...github, installationId: sandbox.installationId };
    const fullName = `${sandbox.org}/${request.repo}`;
    const url = `https://github.com/${fullName}.git`;
    const noted = { repo: fullName, branch: request.branch, actor: request.actor, ...(request.thread ? { thread: request.thread } : {}) };
    const filling = await session(app, { permissions: { contents: 'write', workflows: 'write' }, repositories: [request.repo] });
    try {
      const asked = await filling.api('GET', `/repos/${fullName}`);
      if (asked.status !== 200) throw new SandboxFailed(`GitHub would not say what ${fullName} is (it answered ${asked.status})`);
      if ([asked.body.private, asked.body.visibility].join() !== 'true,private') {
        audit('sandbox.not_private', request.thread ?? 'sandbox', { ...noted, reported: [asked.body.private, asked.body.visibility] });
        throw new SandboxNotPrivate(`${fullName} is not reported as private (${asked.body.private}, ${asked.body.visibility}): nothing was pushed, and a person must look`);
      }
      let onBranch = false;
      if (request.branch !== 'main') {
        const existing = await filling.api('GET', `/repos/${fullName}/branches/${encodeURIComponent(request.branch)}`);
        if (existing.status === 200 && !request.extend) throw new SandboxRefused(`${request.branch} already exists in ${fullName}`);
        if (existing.status !== 200 && existing.status !== 404) throw new SandboxFailed(`GitHub would not say whether ${request.branch} exists in ${fullName} (it answered ${existing.status})`);
        onBranch = existing.status === 200;
      }
      initRecord(record, files);
      const author = botAuthor(config);
      const from = onBranch ? request.branch : 'main';
      const fetched = pinnedGit(record, files, ['fetch', '--quiet', '--depth=1', '--no-tags', url, `refs/heads/${from}:refs/remotes/origin/main`], filling.gitEnv);
      // A repository whose first push failed has no main yet, so this becomes its first commit.
      const empty = fetched.status !== 0 && /couldn't find remote ref|not our ref/i.test(fetched.stderr ?? '');
      if (fetched.status !== 0 && !empty) throw new SandboxFailed(`main of ${fullName} could not be fetched: ${filling.redact(lastLine(fetched.stderr))}`);
      if (empty && request.branch !== 'main') throw new SandboxRefused(`${fullName} has no main to start ${request.branch} from`);
      steps(record, files, [...(empty ? [] : [['update-ref', `refs/heads/${request.branch}`, 'refs/remotes/origin/main']]), ['symbolic-ref', 'HEAD', `refs/heads/${request.branch}`], ['add', '--all', '--force']], author);
      const parent = empty ? '' : pinnedGit(record, files, ['rev-parse', 'HEAD']).stdout.trim();
      const same = !empty && pinnedGit(record, files, ['diff', '--cached', '--quiet']).status === 0;
      if (same && request.branch === 'main') return { commit: parent, changed: false };
      const committed = pinnedGit(record, files, ['commit', '--quiet', '--no-verify', '--no-gpg-sign', '--allow-empty', '-m', request.branch === 'main' ? 'Updated by Trex' : `Run ${request.branch.slice(4)}, by Trex`], author);
      if (committed.status !== 0) throw new SandboxFailed(`the commit could not be made (git commit: ${lastLine(committed.stderr)})`);
      const commit = pinnedGit(record, files, ['rev-parse', 'HEAD']).stdout.trim();
      const pushed = pinnedGit(record, files, ['push', '--quiet', '--no-verify', url, `refs/heads/${request.branch}:refs/heads/${request.branch}`], filling.gitEnv);
      if (pushed.status !== 0) throw new SandboxFailed(`${request.branch} could not be pushed to ${fullName}: ${filling.redact(lastLine(pushed.stderr))}`);
      audit('sandbox.pushed', request.thread ?? 'sandbox', { ...noted, commit });
      return { commit, changed: true };
    } finally {
      await filling.close();
    }
  } finally {
    removeStage(stage);
  }
}

// Never main; a branch already gone counts as removed.
export async function deleteSandboxBranch(config: Config, request: { repo: string; branch: string; actor: string; thread?: string }): Promise<void> {
  if (!RUN_BRANCH.test(request.branch) || request.branch === 'main') throw new SandboxRefused(`"${request.branch}" is not a run branch Trex removes`);
  await withSandbox(config, request.repo, { contents: 'write' }, async (api, fullName) => {
    const gone = await api('DELETE', `/repos/${fullName}/git/refs/heads/${request.branch}`);
    if (gone.status !== 204 && gone.status !== 404 && gone.status !== 422) throw new SandboxFailed(`${request.branch} could not be removed from ${fullName} (GitHub answered ${gone.status})`);
    audit('sandbox.branch_removed', request.thread ?? 'sandbox', { repo: fullName, branch: request.branch, actor: request.actor });
  });
}

export type SandboxApi = (method: string, path: string, body?: object) => Promise<{ status: number; body: Record<string, unknown> }>;
// A token scoped to one repository and the named permissions, revoked when `work` ends.
export async function withSandbox<T>(config: Config, repo: string, permissions: Record<string, 'read' | 'write'>, work: (api: SandboxApi, fullName: string, download: (path: string, maxBytes: number) => Promise<Buffer>) => Promise<T>): Promise<T> {
  const { sandbox, github } = config;
  if (!sandbox || !github) throw new SandboxRefused('no sandbox organisation is set up (sandbox in the settings, with github)');
  if (!NAME.test(repo)) throw new SandboxRefused(`"${repo}" is not a usable name`);
  const app = { ...github, installationId: sandbox.installationId };
  const held = await session(app, { permissions, repositories: [repo] });
  try {
    return await work(held.api, `${sandbox.org}/${repo}`, held.download);
  } finally {
    await held.close();
  }
}

// A copied bundle keeps its read-only modes, which would block removal.
export function removeStage(stage: string): void {
  spawnSync('chmod', ['-R', 'u+w', stage]);
  rmSync(stage, { recursive: true, force: true });
}

// Sandbox workflows may only run when Trex dispatches them, so they stay inside its per-thread limits.
export function onlyDispatched(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const on = (parsed as Record<string, unknown>).on;
  // Its own token, given actions write, could dispatch more runs itself.
  const workflow = parsed as Record<string, unknown>;
  const jobs = workflow.jobs && typeof workflow.jobs === 'object' ? Object.values(workflow.jobs as Record<string, unknown>) : [];
  const grants = [workflow.permissions, ...jobs.map((job) => (job && typeof job === 'object' ? (job as Record<string, unknown>).permissions : undefined))];
  if (grants.some((granted) => granted === 'write-all' || (!!granted && typeof granted === 'object' && Object.entries(granted).some(([scope, level]) => scope === 'actions' && level !== 'read' && level !== 'none')))) return false;
  if (on === 'workflow_dispatch') return true;
  if (Array.isArray(on)) return on.length === 1 && on[0] === 'workflow_dispatch';
  return !!on && typeof on === 'object' && Object.keys(on).length === 1 && Object.hasOwn(on, 'workflow_dispatch');
}

// Credentials are searched as bytes and as UTF-16: a private sandbox is still not the place for a key.
function filesProblems(folder: string, trusted?: string): string[] {
  const problems: string[] = [];
  let count = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const shown = path.slice(folder.length + 1);
      if (entry.name === '.git') problems.push(`${shown}: a git record cannot be put in a repository`);
      else if (trusted && (shown === trusted || shown.startsWith(`${trusted}/`))) {
        if (entry.isDirectory() && !entry.isSymbolicLink()) walk(path);
        else if (entry.isFile() && lstatSync(path).size > GITHUB_MAX_FILE_BYTES) problems.push(`${shown}: over GitHub's 100 MB limit for a file`);
        else count += 1;
      }
      else if (entry.isSymbolicLink()) problems.push(`${shown}: a link cannot be put in a repository`);
      else if (entry.isDirectory()) walk(path);
      else if (!entry.isFile()) problems.push(`${shown}: not a plain file`);
      else if (lstatSync(path).size > MAX_FILE_BYTES) problems.push(`${shown}: over 1 MB`);
      else {
        count += 1;
        const bytes = readFileSync(path);
        if (/^\.github\/workflows\/[^/]+$/.test(shown) && !onlyDispatched(bytes.toString('utf8'))) problems.push(`${shown}: a workflow here may only start when Trex starts it (on: workflow_dispatch, and nothing else)`);
        if ([bytes.toString('latin1'), bytes.toString('utf16le')].some((text) => ISSUED_CREDENTIAL.test(text) || ASSIGNED_CREDENTIAL.test(text))) problems.push(`${shown}: holds something shaped like a credential`);
      }
    }
  };
  try {
    walk(folder);
  } catch (err) {
    return [`the files could not be read: ${(err as Error).message}`];
  }
  return count === 0 && problems.length === 0 ? ['there are no files to put in the repository'] : problems;
}

// Forced add with a separate git dir, so nothing in the folder can drop a file or change what git does.
function firstCommit(config: Config, files: string, record: string): string {
  initRecord(record, files);
  steps(record, files, [['add', '--all', '--force'], ['commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', 'Made by Trex']], botAuthor(config));
  return pinnedGit(record, files, ['rev-parse', 'HEAD']).stdout.trim();
}

function initRecord(record: string, files: string): void {
  const init = spawnSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', record], { encoding: 'utf8', env: pinnedEnv(record) });
  if (init.status !== 0) throw new SandboxFailed(`the commit could not be made (git init: ${lastLine(init.stderr)})`);
  steps(record, files, [['config', 'core.bare', 'false']]);
}

function steps(record: string, files: string, list: string[][], env: Record<string, string> = {}): void {
  for (const step of list) {
    const done = pinnedGit(record, files, step, env);
    if (done.status !== 0) throw new SandboxFailed(`the commit could not be made (git ${step[0]}: ${lastLine(done.stderr)})`);
  }
}

const lastLine = (text: string | null | undefined): string => (text ?? '').trim().split('\n').at(-1) || 'no details';

function botAuthor(config: Config): Record<string, string> {
  const name = config.github?.botName ?? 'trex';
  const email = config.github?.botEmail ?? 'trex@users.noreply.github.com';
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

// No system or operator git settings, and no prompts.
const pinnedEnv = (home: string): Record<string, string> => ({ PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: tmpdir() });

function pinnedGit(record: string, files: string, args: string[], env: Record<string, string> = {}) {
  const fixed = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null'];
  // signIn's auth header settings come in via env; the machine's settings stay out either way.
  return spawnSync('git', ['--git-dir', record, '--work-tree', files, ...fixed, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...pinnedEnv(record), ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
}

type Session = { api: SandboxApi; download(path: string, maxBytes: number): Promise<Buffer>; gitEnv: Record<string, string>; redact(text: string): string; close(): Promise<void> };

async function session(app: NonNullable<Config['github']>, scope: { permissions: Record<string, 'read' | 'write'>; repositories?: string[] }): Promise<Session> {
  let signedIn;
  try {
    signedIn = await signIn(app, scope);
  } catch (err) {
    throw new SandboxFailed(err instanceof GitHubSignInError ? err.message : String(err));
  }
  const api = async (method: string, path: string, body?: object) => {
    try {
      const response = await fetch(`${app.apiUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${signedIn.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'trex', 'X-GitHub-Api-Version': '2022-11-28' },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error', // the token goes to the address asked, never on to another
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // an answer that is not JSON is judged by its status alone
      }
      return { status: response.status, body: parsed };
    } catch (err) {
      throw new SandboxFailed(`GitHub could not be reached (${(err as Error).name === 'TimeoutError' ? 'no answer in time' : signedIn.redact((err as Error).message)})`);
    }
  };
  // Size is enforced while streaming: what a run left behind is not trusted to be small.
  const download = async (path: string, maxBytes: number): Promise<Buffer> => {
    try {
      const headers = { Authorization: `Bearer ${signedIn.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'trex', 'X-GitHub-Api-Version': '2022-11-28' };
      const first = await fetch(`${app.apiUrl}${path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      const where = first.status >= 300 && first.status < 400 ? first.headers.get('location') : undefined;
      // The redirect target is a signed URL, so the token is not sent on.
      const answer = where ? await fetch(where, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }) : first;
      if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status}`);
      if (Number(answer.headers.get('content-length') ?? 0) > maxBytes) throw new Error(`it is over ${Math.round(maxBytes / 1024 / 1024)} MB`);
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of answer.body ?? []) {
        size += (chunk as Uint8Array).length;
        if (size > maxBytes) throw new Error(`it is over ${Math.round(maxBytes / 1024 / 1024)} MB`);
        parts.push(Buffer.from(chunk as Uint8Array));
      }
      return Buffer.concat(parts);
    } catch (err) {
      throw new SandboxFailed(`a file could not be fetched from GitHub (${signedIn.redact((err as Error).message)})`);
    }
  };
  return { api, download, gitEnv: signedIn.gitEnv, redact: signedIn.redact, close: async () => void (await api('DELETE', '/installation/token').catch(() => undefined)) };
}
