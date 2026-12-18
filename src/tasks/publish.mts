// Publishes the judged tree as one unforced commit on the task branch plus a draft pull request; never merges.
import { audit } from '../core/audit.mts';
import type { Config, RepoSpec } from '../core/config.mts';
import { SnapshotError } from '../core/workspace.mts';
import { GitHubSignInError, isOnGitHub, signIn } from '../credentials/github.mts';
import { ISSUED_CREDENTIAL, shown } from '../knowledge/screen.mts';
import { judge } from './changes.mts';
import { ciProblems, type Workflow } from './ci.mts';
import { taskDir, taskGit, type TaskRepo } from './workspace.mts';

type PublishRequest = { taskId: string; actor: string; title: string; body: string };
// described: the pull request's text is this run's account of the change.
export type Published = { url: string; number: number; commit: string; branch: string; opened: boolean; described: boolean };

export class PublishRefused extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join('; '));
    this.problems = problems;
  }
}
// Publishing was allowed but GitHub could not be reached or refused.
export class PublishFailed extends Error {}

const API_TIMEOUT_MS = 30_000;
const MAX_TITLE = 120;
const MAX_BODY = 20_000;
const ON_GITHUB = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(\.git)?$/;
// The main branch as GitHub has it now.
const BASE_NOW = 'refs/trex/base-now';

const characters = (text: string, max: number): string => [...text].slice(0, max).join(''); // whole characters, never half of one
// Run text is confined, not defused (that was bypassed): plain-word titles, boxed bodies, none in commits.
const plainWords = (text: string, max: number): string => characters(text.replace(/[^\p{L}\p{N} .,:;()'"/_-]+/gu, ' ').replace(/\s+/g, ' ').trim(), max).trim();

// In a code block GitHub notifies and links nothing; the fence outruns any backticks inside so it cannot be closed.
function boxed(text: string, max: number): string {
  const body = characters(text.replace(/\r/g, '').replace(/\t/g, '    ').split('\n').map(shown).join('\n').trim(), max);
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}

export async function publish(config: Config, task: TaskRepo, spec: RepoSpec, request: PublishRequest): Promise<Published> {
  const noted = { actor: request.actor, repo: spec.name, branch: task.branch };
  const refuse = (problems: string[]): never => {
    audit('task.refused', request.taskId, { ...noted, problems });
    throw new PublishRefused(problems);
  };
  if (!/^[0-9a-f]{8}$/.test(request.taskId)) throw new PublishRefused([`not a task id: ${plainWords(String(request.taskId), 40)}`]);
  const where = spec.url.match(ON_GITHUB);
  const app = config.github;
  if (!app || !isOnGitHub(spec.url) || !where) return refuse([`${spec.name} is not a GitHub repository Trex signs in to, so it cannot be published to`]);
  const [, owner, repo] = where;
  if (!/^trex\/[a-z0-9-]+$/.test(task.branch)) return refuse([`${task.branch} is not a task branch`]);
  const run = (args: string[], env: Record<string, string> = {}) => {
    try {
      return taskGit(task, args, env);
    } catch (err) {
      if (!(err instanceof SnapshotError)) throw err;
      throw new PublishFailed(`a git step did not finish in ${spec.name}: ${err.message}`);
    }
  };
  const git = (args: string[], env: Record<string, string> = {}): string => {
    const done = run(args, env);
    if (done.status !== 0) throw new PublishFailed(`a git step failed in ${spec.name}: ${shown((done.stderr ?? '').trim().split('\n').at(-1) ?? 'no details')}`);
    return done.stdout.trim();
  };
  if (task.repo !== spec.name || !task.dir.startsWith(`${taskDir(request.taskId)}/`) || git(['config', '--get', 'remote.origin.url']) !== spec.url) {
    return refuse([`the checkout is not task ${request.taskId}'s checkout of ${spec.name}`]);
  }

  let judged;
  try {
    judged = judge(config, task);
  } catch (err) {
    if (!(err instanceof SnapshotError)) throw err;
    throw new PublishFailed(err.message);
  }
  if (judged.problems.length > 0 || !judged.tree) return refuse(judged.problems);
  // A push runs the workflows the branch itself carries (a task cannot have changed them).
  const carried = ciProblems(workflowsIn(git, judged.tree), task.branch);
  if (carried.length > 0) return refuse(carried);

  const title = plainWords(request.title, MAX_TITLE) || `Trex task ${request.taskId}`;
  const actor = plainWords(request.actor, 80) || 'someone';
  const text = `Opened by Trex for ${actor} (task ${request.taskId}). A draft: review it before merging.\n\nWhat Trex wrote about this change:\n\n${boxed(request.body, MAX_BODY)}`;
  // Checked as sent, since tidying can join two halves of a credential.
  if (ISSUED_CREDENTIAL.test(title) || ISSUED_CREDENTIAL.test(text)) return refuse(['the title or text of the pull request holds what looks like a credential']);
  // No run-written words in the commit message, which can never be edited afterwards.
  const commit = commitTree(app, git, task, judged.tree, `Trex task ${request.taskId} for ${spec.name}\n\nRequested by ${actor} through Trex.\n`);

  let session;
  try {
    session = await signIn(app, { permissions: { contents: 'write', pull_requests: 'write' }, repositories: [repo] });
  } catch (err) {
    if (!(err instanceof GitHubSignInError)) throw err;
    throw new PublishFailed(err.message);
  }
  const api = async (method: string, path: string, body?: object): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${app.apiUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'trex', 'X-GitHub-Api-Version': '2022-11-28' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: undefined };
    }
  };
  try {
    // A pull request runs main's current workflows, which may have changed since the task began.
    const fetched = run(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${spec.branch}:${BASE_NOW}`], session.gitEnv);
    if (fetched.status !== 0) throw new PublishFailed(`could not read ${spec.name} as it is on GitHub now: ${session.redact(shown((fetched.stderr ?? '').trim().split('\n').at(-1) ?? 'no details'))}`);
    const current = ciProblems(workflowsIn(git, BASE_NOW), task.branch);
    if (current.length > 0) return refuse(current);

    // Never forced: if someone pushed to the branch meanwhile, this fails and a person looks.
    let pushed;
    try {
      pushed = run(['push', '--quiet', 'origin', `refs/heads/${task.branch}:refs/heads/${task.branch}`], session.gitEnv);
    } catch (err) {
      // Cut off part-way, the branch may or may not have reached GitHub.
      audit('task.pushed', request.taskId, { ...noted, commit, files: judged.changed.length, outcome: 'unknown: the push did not finish, so the branch may be on GitHub' });
      throw err;
    }
    if (pushed.status !== 0) throw new PublishFailed(`could not push ${task.branch} to ${spec.name}: ${session.redact(shown((pushed.stderr ?? '').trim().split('\n').at(-1) ?? 'no details'))}`);
    // Audited at once: the code is on GitHub whatever happens next.
    audit('task.pushed', request.taskId, { ...noted, commit, files: judged.changed.length });

    const asPull = (value: unknown): { url: string; number: number; own: boolean } | undefined => {
      const pull = value as { html_url?: unknown; number?: unknown; draft?: unknown; user?: { login?: unknown }; head?: { ref?: unknown; repo?: { full_name?: unknown } }; base?: { ref?: unknown } } | undefined;
      // Only a same-repository pull request from the task branch into main is this task's.
      if (typeof pull?.html_url !== 'string' || typeof pull.number !== 'number') return undefined;
      if (pull.head?.ref !== task.branch || pull.base?.ref !== spec.branch) return undefined;
      if (String(pull.head?.repo?.full_name ?? '').toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return undefined;
      // Not own (not Trex's, or no longer a draft) means a person has taken it up and its text is theirs.
      return { url: pull.html_url, number: pull.number, own: pull.draft === true && pull.user?.login === app.botName };
    };
    let created;
    let existing;
    try {
      created = await api('POST', `/repos/${owner}/${repo}/pulls`, { title, head: task.branch, base: spec.branch, body: text, draft: true, maintainer_can_modify: false });
      // 422: the branch already has its pull request, which the push above updated.
      if (created.status === 422) existing = await api('GET', `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${task.branch}`)}`);
    } catch (err) {
      throw new PublishFailed(`${task.branch} was pushed to ${spec.name}, but GitHub could not be reached to open the pull request (${(err as Error).name === 'TimeoutError' ? 'no answer in time' : 'the connection failed'})`);
    }
    const opened = created.status === 201 ? asPull(created.body) : undefined;
    const found = !opened && existing?.status === 200 && Array.isArray(existing.body) ? existing.body.map(asPull).find(Boolean) : undefined;
    const pull = opened ?? found;
    if (!pull) {
      const message = (created.body as { message?: unknown } | undefined)?.message;
      throw new PublishFailed(`${task.branch} was pushed to ${spec.name}, but the pull request could not be opened (GitHub answered ${created.status}${typeof message === 'string' ? `: ${characters(shown(message.replace(/\s+/g, ' ')), 200)}` : ''})`);
    }
    // An existing pull request keeps its title and gets this run's description.
    let described = opened !== undefined;
    if (!described && pull.own) {
      try {
        described = (await api('PATCH', `/repos/${owner}/${repo}/pulls/${pull.number}`, { body: text })).status === 200;
      } catch {
        // Published either way; the stale description is audited below.
      }
    }
    audit('task.published', request.taskId, { ...noted, commit, pullRequest: pull.url, files: judged.changed.length, described });
    return { url: pull.url, number: pull.number, commit, branch: task.branch, opened: opened !== undefined, described };
  } finally {
    // Revoked at once rather than left valid for the rest of its hour.
    await api('DELETE', '/installation/token').catch(() => undefined);
  }
}

// Returns the branch head unchanged when its tree already equals the judged tree.
function commitTree(app: NonNullable<Config['github']>, git: (args: string[], env?: Record<string, string>) => string, task: TaskRepo, tree: string, message: string): string {
  const parent = git(['rev-parse', '--verify', `refs/heads/${task.branch}`]);
  if (git(['rev-parse', `${parent}^{tree}`]) === tree) return parent;
  const name = app.botName ?? 'trex';
  const email = app.botEmail ?? 'trex@users.noreply.github.com';
  const commit = git(['commit-tree', tree, '-p', parent, '-m', message], { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
  // Compare-and-swap, so two concurrent publishes cannot both win.
  git(['update-ref', `refs/heads/${task.branch}`, commit, parent]);
  return commit;
}

// An unreadable workflow throws and stops the publish, since it cannot be vouched for.
function workflowsIn(git: (args: string[]) => string, tree: string): Workflow[] {
  return git(['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', tree, '--', '.github/workflows'])
    .split('\0')
    .filter((path) => /\.ya?ml$/i.test(path))
    .map((path) => ({ path, text: git(['cat-file', 'blob', `${tree}:${path}`]) }));
}

// Closes Trex's own draft for a change taken back; one a person has taken up is left open.
export async function withdraw(config: Config, spec: RepoSpec, branch: string, number: number, taskId: string): Promise<'closed' | 'taken' | 'gone' | 'merged'> {
  const where = spec.url.match(ON_GITHUB);
  const app = config.github;
  if (!app || !isOnGitHub(spec.url) || !where) throw new PublishFailed(`${spec.name} is not a GitHub repository Trex signs in to`);
  if (!/^trex\/[a-z0-9-]+$/.test(branch) || !Number.isInteger(number) || number <= 0) throw new PublishFailed('not a pull request of a task');
  const [, owner, repo] = where;
  let session;
  try {
    session = await signIn(app, { permissions: { pull_requests: 'write' }, repositories: [repo] });
  } catch (err) {
    if (!(err instanceof GitHubSignInError)) throw err;
    throw new PublishFailed(err.message);
  }
  const api = async (method: string, path: string, body?: object): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${app.apiUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'trex', 'X-GitHub-Api-Version': '2022-11-28' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const text = await response.text();
    try {
      return { status: response.status, body: text ? JSON.parse(text) : undefined };
    } catch {
      return { status: response.status, body: undefined };
    }
  };
  try {
    const found = await api('GET', `/repos/${owner}/${repo}/pulls/${number}`);
    // Status first: an error body has no state and must not read as "already closed".
    if (found.status === 404) return 'gone';
    if (found.status !== 200) throw new PublishFailed(`GitHub answered ${found.status} for pull request ${number}`);
    const pull = found.body as { state?: unknown; merged?: unknown; merged_at?: unknown; draft?: unknown; user?: { login?: unknown }; head?: { ref?: unknown } } | undefined;
    if (pull?.head?.ref !== branch) throw new PublishFailed(`pull request ${number} is not from ${branch}`);
    if (pull.merged === true || typeof pull.merged_at === 'string') return 'merged';
    if (pull.state !== 'open') return 'gone';
    if (pull.draft !== true || pull.user?.login !== app.botName) return 'taken';
    // Close before commenting, so a "closed" comment never sits on an open pull request.
    const closed = await api('PATCH', `/repos/${owner}/${repo}/pulls/${number}`, { state: 'closed' });
    if (closed.status !== 200) throw new PublishFailed(`GitHub would not close pull request ${number} (it answered ${closed.status})`);
    await api('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, { body: `Closed by Trex (task ${taskId}): a later message in the task took this change back, so there is nothing here to review.` }).catch(() => undefined);
    audit('task.withdrawn', taskId, { repo: spec.name, branch, pullRequest: number });
    return 'closed';
  } catch (err) {
    if (err instanceof PublishFailed) throw err;
    throw new PublishFailed(`GitHub could not be reached to close pull request ${number} (${(err as Error).name === 'TimeoutError' ? 'no answer in time' : 'the connection failed'})`);
  } finally {
    await api('DELETE', '/installation/token').catch(() => undefined);
  }
}
