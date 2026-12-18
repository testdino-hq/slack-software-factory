// Publishing a task's change, against a stand-in GitHub API and a git wrapper that keeps "GitHub" local.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { auditLog, commitFile, gitIn, trex, sandbox, thread, threadIds } from '../helpers/sandbox.mts';

const TOKEN = 'stand-in-write-token-for-tests-only-0123456789'; // deliberately not shaped like a real one
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const ON_GITHUB = 'https://github.com/trex-test/';

const box = sandbox();
const dir = dirname(box.repo);
// The repository "on GitHub": a bare one in the scratch folder, which the wrapper below serves.
const remote = join(dir, 'the-remote.git');
assert.equal(spawnSync('git', ['clone', '--quiet', '--bare', box.repo, remote]).status, 0);
const inRemote = (...args: string[]): string => spawnSync('git', ['--git-dir', remote, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } }).stdout.trim();

// A `git` that logs each call's arguments and environment, then runs the real one against the local remote.
const bin = join(dir, 'bin');
mkdirSync(join(bin, 'calls'), { recursive: true });
const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
// insteadOf rewrites an address only when used, so a checkout's origin still records the GitHub one.
writeFileSync(join(bin, 'git'), ['#!/bin/sh', `{ printf 'CALL %s\\n' "$*"; env; } > "${bin}/calls/$$.log"`, `exec "${realGit}" -c "url.${dir}/.insteadOf=${ON_GITHUB}" "$@"`, ''].join('\n'), { mode: 0o755 });
const calls = (): Array<{ args: string; settings: string }> =>
  readdirSync(join(bin, 'calls')).map((file) => readFileSync(join(bin, 'calls', file), 'utf8')).map((call) => ({ args: call.split('\n')[0], settings: call.slice(call.indexOf('\n') + 1) }));

// GitHub's API: issues a token, and answers a request to open a pull request as `pulls` says.
type Asked = { path: string; authorization: string; body: string };
const asked: Asked[] = [];
// A pull request Trex opened and nobody took up: its own draft, from a branch of the repository itself.
const pullFor = (branch: string, number = 7) => ({ html_url: `https://github.com/trex-test/the-remote/pull/${number}`, number, draft: true, user: { login: config.github?.botName }, head: { ref: branch, repo: { full_name: 'trex-test/the-remote' } }, base: { ref: 'main' } });
let signInReply = (): { status: number; body: unknown } => ({ status: 201, body: { token: TOKEN } });
let pulls: (request: Asked) => { status: number; body: unknown } = (got) => ({ status: 201, body: pullFor(JSON.parse(got.body).head) });
const server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8').on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const got = { path: `${request.method} ${request.url}`, authorization: request.headers.authorization ?? '', body };
    asked.push(got);
    const reply = got.path.includes('/access_tokens') ? signInReply() : got.path === 'DELETE /installation/token' ? { status: 204, body: {} } : pulls(got);
    response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
});
await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
after(() => server.close());

const keyFile = join(dir, 'app.pem');
writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
const spec = { name: 'the-remote', url: `${ON_GITHUB}the-remote.git`, branch: 'main' };
const world = {
  PATH: `${bin}:${box.env.PATH}`,
  TREX_REPOS: JSON.stringify([spec]),
};
assert.equal(trex(box, ['run', 'hello'], world).code, 0, 'Trex takes its own copy of the repository through the wrapper');

Object.assign(process.env, box.env, world, {
  TREX_GITHUB_APP_ID: '12345',
  TREX_GITHUB_INSTALLATION_ID: '77',
  TREX_GITHUB_KEY_FILE: keyFile,
  TREX_GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
});
const { loadBundle } = await import('../../src/core/bundle.mts');
const { loadConfig, PATHS } = await import('../../src/core/config.mts');
const { openForChange, taskBranch, taskDir } = await import('../../src/tasks/workspace.mts');
const { publish, PublishFailed, PublishRefused, withdraw } = await import('../../src/tasks/publish.mts');
const { finishTask } = await import('../../src/tasks/run.mts');
const { proposeSelfChange } = await import('../../src/tasks/selfchange.mts');
const config = loadConfig();
const bundle = loadBundle(thread(box, threadIds(box)[0]).bundle);
assert.ok(bundle);

let next = 0;
const open = (about = 'a change') => {
  const id = (0xbcd00000 + (next += 1)).toString(16);
  return { id, task: openForChange(id, bundle, spec, taskBranch(id, about)) };
};
const request = (id: string, more: object = {}) => ({ taskId: id, actor: 'slack:U0TESTER', title: 'Fix the retry count', body: 'Raises the retry count to three.', ...more });
const reset = (): void => {
  asked.length = 0;
  signInReply = () => ({ status: 201, body: { token: TOKEN } });
  pulls = (got) => ({ status: 201, body: pullFor(JSON.parse(got.body).head) });
};
const pullRequests = (): Asked[] => asked.filter((a) => a.path.includes('/pulls'));

test('a change is published as one commit on the task\'s branch and a draft pull request, with a token for that repository only', async () => {
  reset();
  const { id, task } = open('ABC-123');
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nretries: 3\n');
  writeFileSync(join(task.dir, 'new.md'), 'a new file\n');
  const published = await publish(config, task, spec, request(id));

  assert.equal(inRemote('for-each-ref', '--format=%(refname)', 'refs/heads'), `refs/heads/main\nrefs/heads/${task.branch}`);
  assert.equal(inRemote('rev-parse', task.branch), published.commit);
  assert.equal(inRemote('rev-parse', `${task.branch}~1`), task.base);
  assert.equal(inRemote('show', `${task.branch}:README.md`), 'sample repo\nretries: 3');
  assert.equal(inRemote('show', `${task.branch}:new.md`), 'a new file');
  assert.equal(inRemote('log', '-1', '--format=%an <%ae>%n%s%n%b', task.branch), `${config.github?.botName} <${config.github?.botEmail}>\nTrex task ${id} for the-remote\nRequested by slack:U0TESTER through Trex.`, 'recorded as the app, in Trex\'s own words');
  assert.equal(inRemote('rev-parse', 'main'), task.base, 'the main branch is never pushed to');

  const signIn = asked[0];
  const [opened] = pullRequests();
  assert.equal(signIn.path, 'POST /app/installations/77/access_tokens');
  assert.deepEqual(JSON.parse(signIn.body), { permissions: { contents: 'write', pull_requests: 'write' }, repositories: ['the-remote'] });
  assert.equal(opened.path, 'POST /repos/trex-test/the-remote/pulls');
  assert.equal(opened.authorization, `Bearer ${TOKEN}`);
  const sent = JSON.parse(opened.body);
  assert.deepEqual({ ...sent, body: undefined }, { title: 'Fix the retry count', head: task.branch, base: 'main', draft: true, maintainer_can_modify: false, body: undefined });
  assert.equal(sent.body, `Opened by Trex for slack:U0TESTER (task ${id}). A draft: review it before merging.\n\nWhat Trex wrote about this change:\n\n\`\`\`text\nRaises the retry count to three.\n\`\`\``);
  assert.deepEqual(published, { url: 'https://github.com/trex-test/the-remote/pull/7', number: 7, commit: published.commit, branch: task.branch, opened: true, described: true });
  assert.equal(auditLog(box).find((e) => e.action === 'task.published')?.pullRequest, published.url);

  // Git gets the token only as a setting tied to GitHub's address, and only for push and fetch.
  const push = calls().filter((call) => / push /.test(call.args));
  assert.equal(push.length, 1);
  assert.match(push[0].args, new RegExp(`push --quiet origin refs/heads/${task.branch}:refs/heads/${task.branch}$`), 'only the task\'s branch, to the branch of the same name, and not forced');
  assert.ok(push[0].settings.includes(`GIT_CONFIG_VALUE_1=Authorization: Basic ${BASIC}\n`) && push[0].settings.includes('GIT_CONFIG_KEY_1=http.https://github.com/.extraheader\n'));
  for (const call of calls()) {
    assert.ok(!call.args.includes(TOKEN) && !call.args.includes(BASIC), 'not on a command line');
    const talksToGitHub = / (push|fetch) /.test(call.args);
    if (!talksToGitHub) assert.ok(!call.settings.includes(TOKEN) && !call.settings.includes(BASIC), `a command that stays on this machine is given the token in no form: ${call.args.slice(0, 80)}`);
    else assert.ok(!call.settings.split('\n').some((line) => line.includes(TOKEN) && !line.startsWith('GIT_CONFIG_VALUE_1=')), 'and for those two, only as that one setting');
  }
  assert.equal(spawnSync('grep', ['-rlF', TOKEN, box.data], { encoding: 'utf8' }).stdout, '', 'the token is in no file Trex writes');
  assert.equal(asked.at(-1)?.path, 'DELETE /installation/token', 'and it is given back once the work is done, not left good for its hour');
  assert.deepEqual(auditLog(box).filter((e) => e.thread === id).map((e) => e.action), ['task.pushed', 'task.published']);
});

test('a task records the draft it opened, so that a later message taking the change back can close it', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nadded by a task\n');
  const said = await finishTask(config, { id, taskRequest: 'add a line' } as never, { repos: [task], filesDir: dirname(task.dir), fresh: false }, 'Adds a line.');
  assert.match(said, /Draft pull request opened: (\S+)/);
  assert.deepEqual(JSON.parse(readFileSync(join(taskDir(id), 'published', 'the-remote.json'), 'utf8')), { number: 7, url: said.match(/opened: (\S+)/)?.[1] });
});

test('a change the rules refuse is not committed, not pushed, and GitHub is not asked for anything', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'settings.ts'), `export const key = '${`xoxb-${'9'.repeat(12)}-abc`}';\n`);
  await assert.rejects(publish(config, task, spec, request(id)), (err: unknown) => err instanceof PublishRefused && err.problems.join() === 'settings.ts adds what looks like a credential');
  assert.equal(inRemote('branch', '--list', task.branch), '');
  assert.equal(asked.length, 0, 'not even a sign-in: a refused change needs no token');
  assert.deepEqual(auditLog(box).filter((e) => e.thread === id).map((e) => [e.action, e.problems]), [['task.refused', ['settings.ts adds what looks like a credential']]], 'a refusal is on record, with why');

  const nothing = open();
  await assert.rejects(publish(config, nothing.task, spec, request(nothing.id)), (err: unknown) => err instanceof PublishRefused && err.problems.join() === 'nothing was changed');
});

test('publishing again adds to the same branch and finds its pull request, without forcing anything', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nfirst pass\n');
  const first = await publish(config, task, spec, request(id));
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nfirst pass\nsecond pass\n');
  // GitHub lists another open pull request first; only the one from this task's branch into main is its own.
  pulls = (got) =>
    got.path.startsWith('POST')
      ? { status: 422, body: { message: 'Validation Failed' } }
      : { status: 200, body: [{ ...pullFor('someone-elses-branch', 99) }, { ...pullFor(task.branch, 12), base: { ref: 'release' } }, pullFor(task.branch, first.number)] };
  const second = await publish(config, task, spec, request(id));
  assert.deepEqual([second.url, second.opened, second.described], [first.url, false, true]);
  assert.equal(inRemote('rev-parse', `${task.branch}~1`), first.commit, 'the second commit sits on the first; nothing was rewritten');
  assert.equal(pullRequests().at(-2)?.path, `GET /repos/trex-test/the-remote/pulls?state=open&head=${encodeURIComponent(`trex-test:${task.branch}`)}`);
  // The pull request that was already there gets this run's account of the change, and keeps its title.
  const described = pullRequests().at(-1);
  assert.equal(described?.path, `PATCH /repos/trex-test/the-remote/pulls/${first.number}`);
  assert.deepEqual(Object.keys(JSON.parse(described?.body ?? '{}')), ['body']);

  // A PR a person took up keeps its text; one from a same-named branch in someone's fork is not this task's.
  const mine = pullFor(task.branch, first.number);
  for (const [found, expected] of [
    [{ ...mine, draft: false }, 'kept'],
    [{ ...mine, user: { login: 'a-teammate' } }, 'kept'],
    [{ ...mine, head: { ref: task.branch, repo: { full_name: 'a-stranger/the-remote' } } }, 'not found'],
  ] as const) {
    writeFileSync(join(task.dir, 'README.md'), `sample repo\nfirst pass\nsecond pass\n${JSON.stringify(found).length} ${expected}\n`);
    pulls = (got) => (got.path.startsWith('POST') ? { status: 422, body: { message: 'Validation Failed' } } : { status: 200, body: [found] });
    const before = pullRequests().length;
    if (expected === 'not found') await assert.rejects(publish(config, task, spec, request(id)), PublishFailed);
    else assert.equal((await publish(config, task, spec, request(id))).described, false);
    assert.equal(pullRequests().slice(before).some((asked) => asked.path.startsWith('PATCH')), false, expected);
  }
  pulls = (got) => (got.path.startsWith('POST') ? { status: 422, body: { message: 'Validation Failed' } } : { status: 200, body: [mine] });

  // With nothing new, no empty commit is made.
  const published = inRemote('rev-parse', task.branch);
  const third = await publish(config, task, spec, request(id));
  assert.equal(third.commit, published);
});

test('a branch that someone else has pushed to is not overwritten', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nfrom the task\n');
  // A person pushes their own commit to the task's branch name first.
  const theirs = join(dir, 'a-persons-clone');
  assert.equal(spawnSync('git', ['clone', '--quiet', remote, theirs]).status, 0);
  gitIn(theirs, 'checkout', '-q', '-b', task.branch);
  commitFile(theirs, 'theirs.md', 'a person\'s work\n');
  gitIn(theirs, 'push', '-q', 'origin', task.branch);
  const before = inRemote('rev-parse', task.branch);

  await assert.rejects(publish(config, task, spec, request(id)), (err: unknown) => err instanceof PublishFailed && /could not push/.test((err as Error).message));
  assert.equal(inRemote('rev-parse', task.branch), before, 'their commit is still the tip');
  assert.equal(pullRequests().length, 0, 'no pull request is opened for a branch that was not pushed');
  assert.ok(!auditLog(box).some((e) => e.thread === id && e.action === 'task.pushed'));
});

test('what a run wrote cannot summon people, switch off the checks, close an issue or hide text, however it is dressed', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nchanged\n');
  // Each of these got past an attempt to find and defuse the words one by one.
  const title = 'Fix it for @cto [skip  ci] fixes #12 `x\n\nSigned-off-by: someone else  \u202e';
  const body = ['cc @octocat and @trex-test/admins', '` @cto please look', 'Closes #7, closes GH-12, fixes acme/api#9', '[skip\\r ci] and [skip [skip ci]ci]', '\tindented code', 'hidden\u001b[8m text\u001b[0m here', '```', '@security outside the box?', '````'].join('\n');
  await publish(config, task, spec, request(id, { title, body, actor: 'slack:U0TESTER @everyone [skip ci]' }));
  const sent = JSON.parse(pullRequests().at(-1)?.body ?? '{}');

  assert.equal(sent.title, 'Fix it for cto skip ci fixes 12 x Signed-off-by: someone else');
  assert.doesNotMatch(sent.title, /[@#[\]`]/);

  // Inside a code block GitHub notifies nobody and obeys nothing, so the text must not be able to close it.
  const [, fence, boxed] = sent.body.match(/What Trex wrote about this change:\n\n(`+)text\n([\s\S]*)\n\1$/) ?? [];
  assert.equal(fence, '`````', 'one longer than the longest run the text itself contains');
  assert.ok(!new RegExp(`^\`{${fence.length},}`, 'm').test(boxed), 'no line in the text can close the block');
  assert.ok(boxed.includes('@security outside the box?') && boxed.includes('    indented code') && boxed.includes('cc @octocat'));
  assert.doesNotMatch(sent.body, /[\u001b\u202e\r]/);
  // Outside the block there is only what Trex itself wrote.
  assert.equal(sent.body.slice(0, sent.body.indexOf('What Trex wrote')), `Opened by Trex for slack:U0TESTER everyone skip ci (task ${id}). A draft: review it before merging.\n\n`);

  // The commit message can never be edited afterwards, and holds none of the run's words at all.
  assert.equal(inRemote('log', '-1', '--format=%B', task.branch).trim(), `Trex task ${id} for the-remote\n\nRequested by slack:U0TESTER everyone skip ci through Trex.`);
});

test('a repository that is not on GitHub, or a branch that is not a task\'s, is refused outright', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nchanged\n');
  await assert.rejects(publish(config, task, { ...spec, url: box.repo }, request(id)), (err: unknown) => err instanceof PublishRefused && /is not a GitHub repository/.test(err.problems[0]));
  await assert.rejects(publish(config, { ...task, branch: 'main' }, spec, request(id)), (err: unknown) => err instanceof PublishRefused && /main is not a task branch/.test(err.problems[0]));
  assert.equal(asked.length, 0);
});

test('a credential in the title or text is refused like one in a file, before anything is committed', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nchanged\n');
  const made = `ghp_${'a1B2'.repeat(9)}`; // shaped like a GitHub token; assembled so no scanner takes this file for a leak
  for (const leak of [{ body: `the key I found is ${made}` }, { title: `use ${made}` }]) {
    await assert.rejects(publish(config, task, spec, request(id, leak)), (err: unknown) => err instanceof PublishRefused && /title or text of the pull request holds what looks like a credential/.test(err.problems[0]));
  }
  assert.equal(inRemote('branch', '--list', task.branch), '');
  assert.equal(asked.length, 0);
  // Tidying a title cannot join two halves into one: whatever is taken out leaves a space behind.
  const published = await publish(config, task, spec, request(id, { title: `use ${made.slice(0, 12)}@@${made.slice(12)}` }));
  assert.ok(published.url);
  assert.equal(JSON.parse(pullRequests().at(-1)?.body ?? '{}').title, `use ${made.slice(0, 12)} ${made.slice(12)}`);
});

test('when GitHub cannot be signed in to, or will not open the pull request, that is said, and what was pushed is on record', async () => {
  reset();
  const noSignIn = open();
  writeFileSync(join(noSignIn.task.dir, 'README.md'), 'sample repo\nchanged\n');
  signInReply = () => ({ status: 401, body: { message: 'Bad credentials' } });
  await assert.rejects(publish(config, noSignIn.task, spec, request(noSignIn.id)), (err: unknown) => err instanceof PublishFailed && /could not sign in to GitHub/.test((err as Error).message));
  assert.equal(inRemote('branch', '--list', noSignIn.task.branch), '');

  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nchanged\n');
  // The push goes through, then GitHub refuses the pull request and lists no existing one for the branch.
  pulls = (got) => (got.path.startsWith('POST') ? { status: 422, body: { message: 'Draft pull requests are not supported in this repository.' } } : { status: 200, body: [pullFor('someone-elses-branch', 99)] });
  await assert.rejects(
    publish(config, task, spec, request(id)),
    (err: unknown) => err instanceof PublishFailed && (err as Error).message === `${task.branch} was pushed to the-remote, but the pull request could not be opened (GitHub answered 422: Draft pull requests are not supported in this repository.)`,
  );
  // The code is on GitHub all the same, so the push is on record even though the publish failed.
  assert.notEqual(inRemote('rev-parse', task.branch), '');
  assert.deepEqual(auditLog(box).filter((e) => e.thread === id).map((e) => e.action), ['task.pushed']);
  assert.equal(asked.at(-1)?.path, 'DELETE /installation/token', 'the token is given back on a failure too');
});

test('a checkout that is not this task\'s, or is set to publish somewhere else, is refused', async () => {
  reset();
  const { id, task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nchanged\n');
  await assert.rejects(publish(config, task, spec, request('0000abcd')), (err: unknown) => err instanceof PublishRefused && /is not task 0000abcd's checkout/.test(err.problems[0]));
  await assert.rejects(publish(config, task, { ...spec, url: `${ON_GITHUB}some-other-repo.git` }, request(id)), (err: unknown) => err instanceof PublishRefused && /is not task .* checkout of the-remote/.test(err.problems[0]));
  assert.equal(asked.length, 0);
});

// Last in this file: it changes the main branch of the repository every test above publishes to.
test("a change to Trex's own code a run proposes becomes a draft pull request through every rule a task's change passes, and nothing else", async () => {
  reset();
  const at = join(dir, 'self-change');
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'good.patch'), '--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n sample repo\n+retries: 3\n');
  const said = await proposeSelfChange(config, bundle, { thread: 'abcd1234', actor: 'slack:U0TESTER', title: 'Add a retry setting', summary: 'The request needed retries.', patchFile: join(at, 'good.patch') }, 'the-remote');
  assert.match(said, /Opened a draft pull request on the-remote: https:\/\/github\.com\/trex-test\/the-remote\/pull\/\d+/);
  const opened = pullRequests().find((a) => a.path === 'POST /repos/trex-test/the-remote/pulls');
  assert.equal(JSON.parse(opened?.body ?? '{}').draft, true);
  const branch = JSON.parse(opened?.body ?? '{}').head as string;
  assert.equal(inRemote('show', `${branch}:README.md`), 'sample repo\nretries: 3');
  // A patch that does not apply, or touches a workflow, opens nothing and leaves no checkout behind.
  reset();
  const checkouts = (): string[] => readdirSync(PATHS.tasks).sort();
  const before = checkouts();
  writeFileSync(join(at, 'stale.patch'), '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-not what is there\n+anything\n');
  await assert.rejects(proposeSelfChange(config, bundle, { thread: 'abcd1234', actor: 'tester', title: 'Stale', summary: 's', patchFile: join(at, 'stale.patch') }, 'the-remote'), /does not apply to the-remote/);
  writeFileSync(join(at, 'ci.patch'), '--- /dev/null\n+++ b/.github/workflows/x.yml\n@@ -0,0 +1 @@\n+on: push\n');
  await assert.rejects(proposeSelfChange(config, bundle, { thread: 'abcd1234', actor: 'tester', title: 'CI', summary: 's', patchFile: join(at, 'ci.patch') }, 'the-remote'), /workflow|CI|\.github/i);
  symlinkSync(join(at, 'good.patch'), join(at, 'linked.patch'));
  await assert.rejects(proposeSelfChange(config, bundle, { thread: 'abcd1234', actor: 'tester', title: 'Linked', summary: 's', patchFile: join(at, 'linked.patch') }, 'the-remote'), /must be a plain file/);
  assert.equal(pullRequests().length, 0);
  assert.deepEqual(checkouts(), before);
  // The count is not in the run's own folder, where it could be emptied or made a link Trex writes through.
  assert.ok(!existsSync(join(PATHS.state, 'abcd1234')), "nothing of Trex's is kept in the run's /state");
  // Three drafts at most for a thread: two more, then no more.
  for (const n of [2, 3]) await proposeSelfChange(config, bundle, { thread: 'abcd1234', actor: 'tester', title: `Add ${n}`, summary: 's', patchFile: join(at, 'good.patch') }, 'the-remote');
  reset();
  await assert.rejects(proposeSelfChange(config, bundle, { thread: 'abcd1234', actor: 'tester', title: 'Add 4', summary: 's', patchFile: join(at, 'good.patch') }, 'the-remote'), /proposed its 3 changes/);
  assert.equal(pullRequests().length, 0);
});

test('a workflow that reached the main branch after the task began still stops the publish', async () => {
  reset();
  const { id, task } = open(); // begun while the repository had no workflows
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nan honest change\n');
  // GitHub would run this merged-meanwhile workflow on the task's PR, though the task's copy lacks it.
  mkdirSync(join(box.repo, '.github', 'workflows'), { recursive: true });
  commitFile(box.repo, '.github/workflows/e2e.yml', 'on:\n  pull_request:\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n        env:\n          KEY: ${{ secrets.API_TOKEN }}\n');
  gitIn(box.repo, 'push', '-q', remote, 'main');

  await assert.rejects(publish(config, task, spec, request(id)), (err: unknown) => err instanceof PublishRefused && /e2e\.yml would run a trex\/ branch's code on pull request with secret API_TOKEN/.test(err.problems[0]));
  assert.equal(inRemote('branch', '--list', task.branch), '', 'nothing was pushed');
  assert.equal(pullRequests().length, 0);

  // A task begun after that carries the workflow itself, and is stopped before GitHub is asked anything.
  assert.equal(trex(box, ['run', 'hello'], world).code, 0);
  const newer = threadIds(box).map((threadId) => loadBundle(thread(box, threadId).bundle)).find((b) => b && b.repos[0].commit !== bundle.repos[0].commit);
  assert.ok(newer);
  const later = openForChange('bcd0ffee', newer, spec, taskBranch('bcd0ffee', 'after the workflow'));
  writeFileSync(join(later.dir, 'README.md'), 'sample repo\nan honest change\n');
  reset();
  await assert.rejects(publish(config, later, spec, request('bcd0ffee')), (err: unknown) => err instanceof PublishRefused && /e2e\.yml would run/.test(err.problems[0]));
  assert.equal(asked.length, 0);
});

test('a request that names no task is refused before anything else is looked at', async () => {
  reset();
  const { task } = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nchanged\n');
  for (const taskId of ['', '../../x', 'bcd0000', '@everyone']) {
    await assert.rejects(publish(config, task, spec, request(taskId)), (err: unknown) => err instanceof PublishRefused && /^not a task id/.test(err.problems[0]), JSON.stringify(taskId));
  }
  assert.equal(asked.length, 0);
});

test('a draft whose change a later message took back is closed with a line saying why; one a person took up is left', async () => {
  reset();
  const { id, task } = open();
  const asIt = (more: object) => (got: Asked) => (got.path.startsWith('GET') ? { status: 200, body: { ...pullFor(task.branch, 21), state: 'open', ...more } } : { status: 200, body: {} });
  pulls = asIt({});
  assert.equal(await withdraw(config, spec, task.branch, 21, id), 'closed');
  // Closed first, then said.
  assert.ok(asked.findIndex((a) => a.path === 'PATCH /repos/trex-test/the-remote/pulls/21') < asked.findIndex((a) => a.path.endsWith('/issues/21/comments')));
  const said = asked.find((a) => a.path === 'POST /repos/trex-test/the-remote/issues/21/comments');
  assert.match(JSON.parse(said?.body ?? '{}').body, /took this change back, so there is nothing here to review/);
  assert.deepEqual(JSON.parse(asked.find((a) => a.path === 'PATCH /repos/trex-test/the-remote/pulls/21')?.body ?? '{}'), { state: 'closed' });
  // Taken up by a person (ready for review, or opened by someone else): nothing is said and nothing is closed.
  for (const more of [{ draft: false }, { user: { login: 'a-person' } }]) {
    reset();
    pulls = asIt(more);
    assert.equal(await withdraw(config, spec, task.branch, 21, id), 'taken');
    assert.equal(asked.some((a) => a.path.startsWith('PATCH') || a.path.includes('/comments')), false);
  }
  reset();
  pulls = asIt({ state: 'closed' });
  assert.equal(await withdraw(config, spec, task.branch, 21, id), 'gone');
  // Merged by a person: the change is on main, and that is what is said, not "closed".
  reset();
  pulls = asIt({ state: 'closed', merged: true, merged_at: '2026-11-28T10:00:00Z' });
  assert.equal(await withdraw(config, spec, task.branch, 21, id), 'merged');
  // An error from GitHub is an error, never "already closed": the draft may still be open.
  for (const status of [401, 403, 502]) {
    reset();
    pulls = (got) => (got.path.startsWith('GET') ? { status, body: { message: 'no' } } : { status: 200, body: {} });
    await assert.rejects(withdraw(config, spec, task.branch, 21, id), PublishFailed, String(status));
  }
  // A close GitHub refuses leaves no comment claiming it was closed.
  reset();
  pulls = (got) => (got.path.startsWith('GET') ? { status: 200, body: { ...pullFor(task.branch, 21), state: 'open' } } : got.path.startsWith('PATCH') ? { status: 403, body: {} } : { status: 201, body: {} });
  await assert.rejects(withdraw(config, spec, task.branch, 21, id), PublishFailed);
  assert.equal(asked.some((a) => a.path.includes('/comments')), false);
  reset();
  pulls = (got) => ({ status: 200, body: { ...pullFor('trex/someone-else', 21), state: 'open' } });
  await assert.rejects(withdraw(config, spec, task.branch, 21, id), PublishFailed);
});

test('a task that published, then took its change back in a later message, closes its draft and says so', async () => {
  reset();
  const { id, task } = open();
  const work = { repos: [task], filesDir: join(dirname(task.dir)), fresh: false };
  const theThread = { id, taskRequest: 'add a line' } as never;
  // What an earlier message's publish leaves: the draft it opened, recorded with the task.
  mkdirSync(join(taskDir(id), 'published'), { recursive: true });
  writeFileSync(join(taskDir(id), 'published', 'the-remote.json'), JSON.stringify({ number: 7, url: 'https://github.com/trex-test/the-remote/pull/7' }));
  // The later message leaves the files as they were: nothing is left to publish, and the draft goes.
  pulls = (got) => (got.path.startsWith('GET') ? { status: 200, body: { ...pullFor(task.branch), state: 'open' } } : { status: 200, body: {} });
  const second = await finishTask(config, theThread, work, 'Took it back.');
  assert.match(second, /the-remote: the change was taken back\. Its draft pull request was closed: https:\/\/github\.com\/trex-test\/the-remote\/pull\/7/);
  // Said once: the next message with nothing changed has nothing to close.
  assert.equal(await finishTask(config, theThread, work, 'Still nothing.'), 'Nothing was changed in any repository, so there is nothing to publish.');
});

