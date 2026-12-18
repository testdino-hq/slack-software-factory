// What a run is allowed to see.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditLog, commitFile, gitIn, trex, trexBackground, sandbox, STUB_DIR, thread, threadIds, TMP, type Sandbox } from '../helpers/sandbox.mts';

const filesSeen = (out: string): string[] => (out.match(/files: ([^;]*)/)?.[1] ?? '').split(',');
const toolSaid = (out: string): string => out.match(/tool: ([^;]*)/)?.[1] ?? '';
const contents = (out: string): string => out.match(/contents: ([^;]*)/)?.[1] ?? '';
const tip = (repo: string, branch: string): string => gitIn(repo, 'rev-parse', branch).slice(0, 12);
const reposSetting = (...repos: Array<{ name: string; url: string; branch?: string }>) => ({
  TREX_REPOS: JSON.stringify(repos.map((r) => ({ branch: 'main', ...r }))),
});

// A branch beside main in the sample repo, holding one file main does not have. Leaves main checked out.
function addBranch(box: Sandbox, branch: string, file: string, text: string): void {
  gitIn(box.repo, 'checkout', '-q', '-B', branch, 'main');
  commitFile(box.repo, file, text);
  gitIn(box.repo, 'checkout', '-q', 'main');
}

test('a run sees committed files only: no .env, no untracked folders, no uncommitted edits', () => {
  const box = sandbox();
  writeFileSync(join(box.repo, '.env'), 'API_KEY=not-for-trex\n');
  mkdirSync(join(box.repo, 'keys'));
  writeFileSync(join(box.repo, 'keys', 'private.pem'), 'not-for-trex\n');
  writeFileSync(join(box.repo, 'draft.md'), 'not committed\n');

  const run = trex(box, ['run', 'STUB:ls']);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(filesSeen(run.out), ['repo/README.md']);
});

test('a thread keeps the code it started on, and a new thread gets what was committed since', () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'STUB:ls']).code, 0);
  const [first] = threadIds(box);
  commitFile(box.repo, 'later.md', 'added after the first thread started\n');

  const followUp = trex(box, ['run', '--thread', first, 'STUB:ls']);
  assert.deepEqual(filesSeen(followUp.out), ['repo/README.md'], 'a conversation must not have the code change under it');
  const fresh = trex(box, ['run', 'STUB:ls']);
  assert.deepEqual(filesSeen(fresh.out), ['repo/README.md', 'repo/later.md'], 'a new thread must not be answered from an old copy');
});

test('every repository is laid out side by side, and the run is told the branch and commit of each', () => {
  const box = sandbox();
  const other = join(box.repo, '..', 'other');
  mkdirSync(other);
  commitFile(other, 'guide.md', 'a second repository\n');
  const run = trex(box, ['run', 'STUB:ls STUB:rules'], reposSetting({ name: 'repo', url: box.repo }, { name: 'handbook', url: other }));
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(filesSeen(run.out), ['handbook/guide.md', 'repo/README.md']);
  assert.ok(run.out.includes(`repo/ is branch main at commit ${gitIn(box.repo, 'rev-parse', 'main').slice(0, 12)}`), run.out);
  assert.ok(run.out.includes(`handbook/ is branch main at commit ${gitIn(other, 'rev-parse', 'main').slice(0, 12)}`), run.out);
});

test('a repository that cannot be fetched and has no copy yet is refused, and no thread is created', () => {
  const box = sandbox();
  const plain = join(TMP, 'plain-folder');
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, '.env'), 'API_KEY=not-for-trex\n');
  const run = trex(box, ['run', 'STUB:ls'], reposSetting({ name: 'repo', url: plain }));
  assert.equal(run.code, 2);
  assert.match(run.err, /\[refused\] could not get repo from /);
  assert.deepEqual(threadIds(box), []);
});

test('a main branch that does not exist is refused by name', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'hello'], reposSetting({ name: 'repo', url: box.repo, branch: 'no-such-branch' }));
  assert.equal(run.code, 2);
  assert.match(run.err, /repo has no branch "no-such-branch"/);
});

test('when a repository cannot be refreshed the answer still comes, from the last copy, and says so first', () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const away = `${box.repo}-unreachable`;
  renameSync(box.repo, away);

  const run = trex(box, ['run', 'STUB:ls']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^Warning: Trex could not refresh repo \(last refreshed \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);
  assert.deepEqual(filesSeen(run.out), ['repo/README.md']);
  assert.deepEqual(auditLog(box).filter((e) => e.action === 'run.requested').at(-1)?.notRefreshed, ['repo']);

  renameSync(away, box.repo);
  assert.doesNotMatch(trex(box, ['run', 'hello']).out, /Warning/, 'a later thread that could refresh must not carry the warning');
});

test('another branch can be opened and read, while the main one stays as it is', () => {
  const box = sandbox();
  addBranch(box, 'feature/billing', 'only-here.md', 'written on the feature branch\n');
  const folder = `branches/repo/feature/billing@${tip(box.repo, 'feature/billing')}`;
  const run = trex(box, ['run', `STUB:tool open_branch {"repo":"repo","branch":"feature/billing"} STUB:cat ${folder}/only-here.md STUB:ls`]);
  assert.equal(run.code, 0, run.err);
  assert.equal(toolSaid(run.out), `repo at branch feature/billing (commit ${tip(box.repo, 'feature/billing')}) is in the folder ${folder}/`);
  assert.equal(contents(run.out), 'written on the feature branch');
  assert.ok(!filesSeen(run.out).includes('repo/only-here.md'), 'the main branch must not gain the other branch\'s files');

  const opened = join(thread(box, threadIds(box)[0]).repo, folder);
  assert.throws(() => writeFileSync(join(opened, 'only-here.md'), 'edited later\n'), /EACCES|EPERM/);
  assert.throws(() => writeFileSync(join(opened, 'slipped-in.md'), 'added later\n'), /EACCES|EPERM/);
});

test('a branch first opened late in a thread is the branch as it was when the thread started', () => {
  const box = sandbox();
  addBranch(box, 'feature', 'note.md', 'before the thread started\n');
  assert.equal(trex(box, ['run', 'hello']).code, 0); // the branch is not opened here, so nothing of it is copied yet
  const [first] = threadIds(box);
  const before = tip(box.repo, 'feature');
  addBranch(box, 'feature', 'note.md', 'pushed after the thread started\n');

  // Both threads read the same main commit; each must still get its own version of the branch.
  const open = (commit: string) => `STUB:tool open_branch {"repo":"repo","branch":"feature"} STUB:cat branches/repo/feature@${commit}/note.md`;
  assert.equal(contents(trex(box, ['run', open(tip(box.repo, 'feature'))]).out), 'pushed after the thread started');
  const late = trex(box, ['run', '--thread', first, open(before)]);
  assert.match(toolSaid(late.out), new RegExp(`commit ${before}`));
  assert.equal(contents(late.out), 'before the thread started');
  // The newer thread has opened the newer version by now. The older thread must not be able to read it.
  const peek = trex(box, ['run', '--thread', first, `STUB:cat branches/repo/feature@${tip(box.repo, 'feature')}/note.md STUB:ls`]);
  assert.equal(contents(peek.out), 'no such file', 'a thread must not see a branch as a later thread pinned it');
  assert.deepEqual(filesSeen(peek.out).filter((name) => name.startsWith('branches/')), ['branches/repo']);
});

test('the branch list follows the source: new branches appear, deleted ones go, and only listed ones open', () => {
  const box = sandbox();
  addBranch(box, 'old-idea', 'a.md', 'a\n');
  const list = 'STUB:tool list_branches {"repo":"repo"}';
  const listed = (out: string) => toolSaid(out).split('\n').map((line) => line.split('\t')[0]);
  const names = (out: string) => listed(out).sort();
  assert.deepEqual(names(trex(box, ['run', list]).out), ['main (already in the working directory)', 'old-idea']);

  gitIn(box.repo, 'branch', '-q', '-D', 'old-idea');
  addBranch(box, 'new-idea', 'b.md', 'b\n');
  assert.deepEqual(names(trex(box, ['run', list]).out), ['main (already in the working directory)', 'new-idea']);

  // Newest by real time, not local clock: 15:00 in California is later than 01:00 next day in India.
  const at = (branch: string, when: string) => {
    gitIn(box.repo, 'checkout', '-q', '-B', branch, 'main');
    const done = spawnSync('git', ['-C', box.repo, '-c', 'user.name=trex-test', '-c', 'user.email=asha+trex-test@example.com', 'commit', '-q', '--allow-empty', '-m', branch], {
      env: { ...process.env, GIT_COMMITTER_DATE: when },
    });
    assert.equal(done.status, 0);
    gitIn(box.repo, 'checkout', '-q', 'main');
  };
  at('from-india', '2030-01-02T01:00:00+05:30');
  at('from-california', '2030-01-01T15:00:00-07:00');
  assert.deepEqual(listed(trex(box, ['run', list]).out).slice(0, 2), ['from-california', 'from-india']);

  // A name that is not a listed branch must never become a path, whatever it looks like.
  const bundle = thread(box, threadIds(box).at(-1) as string).repo;
  for (const [input, problem] of [
    ['{"repo":"repo","branch":"old-idea"}', /ERROR repo has no branch "old-idea"/],
    ['{"repo":"repo","branch":"../../../threads"}', /ERROR repo has no branch/],
    ['{"repo":"../mirrors","branch":"main"}', /ERROR no repository named/],
    ['{"repo":"repo","branch":"__proto__"}', /ERROR repo has no branch/],
  ] as const) {
    const run = trex(box, ['run', `STUB:tool open_branch ${input}`]);
    assert.equal(run.code, 0, 'a refused tool call is an answer for the run, not a failed run');
    assert.match(toolSaid(run.out), problem);
  }
  assert.deepEqual(readdirSync(join(bundle, 'branches')), [], 'a refused call must leave nothing behind');
});

test('a committed symlink that points outside the copy is not there for a run to follow', () => {
  const box = sandbox();
  writeFileSync(join(box.repo, '.env'), 'API_KEY=not-for-trex\n');
  symlinkSync(join(box.repo, '.env'), join(box.repo, 'absolute-way-out'));
  symlinkSync('../../home', join(box.repo, 'relative-way-out'));
  symlinkSync('README.md', join(box.repo, 'alias.md')); // stays inside: harmless
  commitFile(box.repo, 'note.md', 'commits the links too\n', ['absolute-way-out', 'relative-way-out', 'alias.md']);

  const run = trex(box, ['run', 'STUB:ls']);
  assert.deepEqual(filesSeen(run.out), ['repo/README.md', 'repo/alias.md', 'repo/note.md']);
});

test('the copy holds every tracked file, including ones marked to be left out of release archives', () => {
  const box = sandbox();
  commitFile(box.repo, '.gitattributes', 'internal.md export-ignore\n');
  commitFile(box.repo, 'internal.md', 'tracked, but excluded from git archive\n');
  const run = trex(box, ['run', 'STUB:ls']);
  assert.deepEqual(filesSeen(run.out), ['repo/.gitattributes', 'repo/README.md', 'repo/internal.md']);
});

test('two tracked files named alike but for letter case do not make the whole repository unreadable', () => {
  const box = sandbox();
  // Made in git's own records, since a disk that ignores letter case cannot hold both to commit them.
  for (const name of ['Logo.svg', 'logo.svg']) {
    const blob = spawnSync('git', ['-C', box.repo, 'hash-object', '-w', '--stdin'], { input: `${name}\n`, encoding: 'utf8' }).stdout.trim();
    gitIn(box.repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
  }
  gitIn(box.repo, 'commit', '-q', '-m', 'two names, one letter apart');
  const run = trex(box, ['run', 'STUB:ls']);
  assert.equal(run.code, 0, run.err);
  assert.ok(filesSeen(run.out).some((name) => name.toLowerCase() === 'repo/logo.svg'));
});

test('what a thread reads cannot be changed once it exists, and a copy whose commit note does not match is refused', () => {
  const box = sandbox();
  mkdirSync(join(box.repo, 'docs'));
  commitFile(box.repo, 'docs/guide.md', 'a file in a subfolder\n');
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const folder = thread(box, threadIds(box)[0]).repo;
  assert.throws(() => writeFileSync(join(folder, '.env'), 'slipped in later\n'), /EACCES|EPERM/);
  assert.throws(() => writeFileSync(join(folder, 'repo', '.env'), 'slipped in later\n'), /EACCES|EPERM/);
  assert.throws(() => writeFileSync(join(folder, 'repo', 'docs', '.env'), 'slipped in later\n'), /EACCES|EPERM/);
  assert.throws(() => writeFileSync(join(folder, 'repo', 'README.md'), 'edited later\n'), /EACCES|EPERM/);

  const [copy] = readdirSync(join(box.data, 'snapshots')).filter((name) => !name.endsWith('.commit'));
  writeFileSync(join(box.data, 'snapshots', `${copy}.commit`), '0000000000000000000000000000000000000000\n'); // as if it were some other commit's copy
  // A second repository beside it, so the next thread's folder is built anew from the same copy of this one.
  const other = join(box.repo, '..', 'other');
  mkdirSync(other);
  commitFile(other, 'guide.md', 'a second repository\n');
  const run = trex(box, ['run', 'hello'], reposSetting({ name: 'repo', url: box.repo }, { name: 'handbook', url: other }));
  assert.equal(run.code, 2);
  assert.match(run.err, /is not marked as commit/);
});

test('removing a half-built folder does not make the shared copy writable', () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const folder = thread(box, threadIds(box)[0]).repo;
  // What a killed command leaves: a build folder whose files are the very files of the shared copy.
  const abandoned = `${folder}.building-999999`; // no process has that id
  mkdirSync(abandoned);
  linkSync(join(folder, 'repo', 'README.md'), join(abandoned, 'README.md'));
  addBranch(box, 'elsewhere', 'x.md', 'x\n');
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  assert.equal(existsSync(abandoned), false, 'the abandoned build must be cleared away');
  assert.throws(() => writeFileSync(join(folder, 'repo', 'README.md'), 'edited later\n'), /EACCES|EPERM/);
});

test('git settings left in the environment do not send the copy to a different repository', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'STUB:ls'], { GIT_DIR: join(TMP, 'some-other-repo', '.git'), GIT_WORK_TREE: TMP });
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(filesSeen(run.out), ['repo/README.md']);
});

test('a missing git is reported as that, and a build abandoned by a killed command is cleared away', () => {
  const box = sandbox();
  const noGit = trex(box, ['run', 'hello'], { PATH: STUB_DIR });
  assert.equal(noGit.code, 2, noGit.err);
  assert.match(noGit.err, /git could not be run/);

  const snapshots = join(box.data, 'snapshots');
  mkdirSync(join(snapshots, 'repo-abc.building-999999'), { recursive: true }); // no process has that id
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  assert.deepEqual(readdirSync(snapshots).filter((name) => name.includes('.building-')), []);
});

test('a symlink that leads out of the copy by way of another symlink is not there either', () => {
  const box = sandbox();
  // As text "d/../outside.env" stays inside; followed for real, "d" reaches the top first and ".." leaves.
  const deep = join(box.repo, 'p', 'q', 'r');
  mkdirSync(deep, { recursive: true });
  symlinkSync('../../..', join(deep, 'd'));
  symlinkSync('d/../outside.env', join(deep, 'x'));
  commitFile(box.repo, 'note.md', 'commits the links too\n', ['p']);
  mkdirSync(join(box.data, 'snapshots'), { recursive: true });
  writeFileSync(join(box.data, 'snapshots', 'outside.env'), 'API_KEY=not-for-trex\n'); // where "x" really lands

  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const copy = join(thread(box, threadIds(box)[0]).repo, 'repo');
  assert.throws(() => lstatSync(join(copy, 'p', 'q', 'r', 'x')), /ENOENT/, 'the link out must be gone');
  assert.ok(lstatSync(join(copy, 'p', 'q', 'r', 'd')).isSymbolicLink(), 'a link that stays inside is kept');
});

test('several first messages on new code at once all get it', async () => {
  const box = sandbox();
  const runs = await Promise.all([1, 2, 3, 4].map((n) => trexBackground(box, ['run', `message ${n}`]).done));
  assert.deepEqual(runs.map((r) => r.code), [0, 0, 0, 0], runs.map((r) => r.err).join('\n'));
});

test('code that cannot be got ready is a clean refusal, not a crash', () => {
  const box = sandbox();
  mkdirSync(box.data, { recursive: true });
  writeFileSync(join(box.data, 'snapshots'), 'a file where the folder of copies should be');
  const run = trex(box, ['run', 'hello']);
  assert.equal(run.code, 2, run.err);
  assert.match(run.err, /\[refused\] could not prepare a copy of the code/);
  assert.equal(existsSync(join(box.data, 'threads')), false, 'no thread may be created for it');
});

test('a thread whose record of what it reads is missing or unusable is refused, not run on guesswork', () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const [id] = threadIds(box);
  const record = join(box.data, 'bundles', `${thread(box, id).bundle}.json`);
  writeFileSync(record, '{"id":'); // cut short, as by a full disk
  const run = trex(box, ['run', '--thread', id, 'again']);
  assert.equal(run.code, 2);
  assert.match(run.err, /the record of what thread [0-9a-f]{8} reads is gone/);
});

test('a refresh lock left by a dead command, whose process id something else now has, does not hold questions up', () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  // Process 1 is always alive, but it is not the process that wrote this.
  writeFileSync(join(box.data, 'mirrors', 'repo.git.fetching'), JSON.stringify({ pid: 1, pidStartedAt: 'Thu Jan  1 00:00:00 1970', token: 'left-behind' }));
  commitFile(box.repo, 'later.md', 'pushed while the lock lay there\n');
  const started = Date.now();
  const run = trex(box, ['run', 'STUB:ls']);
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.out, /Warning/);
  assert.ok(filesSeen(run.out).includes('repo/later.md'), 'the refresh must really have happened');
  assert.ok(Date.now() - started < 10_000, 'it must not wait for the lock to age out');
});

test('a refresh in progress by a live command is waited for, not fetched alongside', async () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const lock = join(box.data, 'mirrors', 'repo.git.fetching');
  const startedAt = spawnSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'UTC', LC_ALL: 'C' } }).stdout.trim();
  writeFileSync(lock, JSON.stringify({ pid: process.pid, pidStartedAt: startedAt, token: 'held-by-the-test' }));
  const run = trexBackground(box, ['run', 'hello']);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(threadIds(box).length, 1, 'no new thread may start while the store is being refreshed by someone else');
  assert.ok(existsSync(lock), 'a waiting command must not remove a lock it does not hold');
  unlinkSync(lock);
  assert.equal((await run.done).code, 0);
});

test('a run searches a repository\'s commit history as it was when the thread started, with its words taken as written', () => {
  const box = sandbox();
  mkdirSync(join(box.repo, 'billing'));
  commitFile(box.repo, 'billing/refund.md', 'refunds\n');
  gitIn(box.repo, 'commit', '-q', '--allow-empty', '-m', 'fix(billing): never lose a refund [DEMO-12] (#1692)');
  addBranch(box, 'old-idea', 'a.md', 'a\n');
  const said = (input: object, more = ''): string => toolSaid(trex(box, ['run', `history ${more}STUB:tool search_history ${JSON.stringify(input)}`]).out);

  // By words, as written: a pull request number with marks a pattern would read otherwise.
  const found = said({ repo: 'repo', words: '(#1692)' });
  assert.match(found, /repo, branch main as of commit [0-9a-f]{12}, messages with "\(#1692\)"/);
  assert.match(found, /\t\d{4}-\d{2}-\d{2}\t[^\t]+\tfix\(billing\): never lose a refund \[DEMO-12\] \(#1692\)/);
  assert.doesNotMatch(found, /add README\.md/);
  assert.match(said({ repo: 'repo', words: 'lose.*refund' }), /^No commits found/, 'words are not a pattern');
  assert.match(said({ repo: 'repo', path: 'billing/*.md' }), /^No commits found/, 'a path is not a pattern');
  assert.match(said({ repo: 'repo', path: 'billing' }), /add billing\/refund\.md/);
  assert.doesNotMatch(said({ repo: 'repo', path: 'billing' }), /add README\.md/);
  assert.match(said({ repo: 'repo', branch: 'old-idea' }), /add a\.md/);
  assert.match(said({ repo: 'repo', words: 'nothing like this' }), /^No commits found in repo, branch main/);
  // Words or a path that look like options are text, never options.
  assert.match(said({ repo: 'repo', words: '--output=/tmp/trex-history' }), /^No commits found/);
  assert.equal(existsSync('/tmp/trex-history'), false);
  assert.match(said({ repo: 'repo', path: '--all' }), /^No commits found/);
  assert.match(said({ repo: 'repo', branch: 'no-such' }), /repo has no branch "no-such"/);
  assert.match(said({ repo: 'repo', since: 'last week' }), /"since" must be a date written YYYY-MM-DD/);
  for (const notADay of ['2026-02-30', '2026-13-01', '2026-00-10']) assert.match(said({ repo: 'repo', since: notADay }), /"since" must be a date written YYYY-MM-DD/, `${notADay}: a date that is not one would be ignored, and nothing filtered`);
  // On or after the day given, from its midnight: everything committed today, whatever the hour now.
  const today = new Date().toLocaleDateString('en-CA');
  assert.match(said({ repo: 'repo', since: today, words: '(#1692)' }), /never lose a refund/);
  assert.match(said({ repo: 'repo', since: '2099-01-01' }), /^No commits found/);
  assert.match(said({ repo: 'repo', since: '2100-01-01' }), /"since" must be a date/, 'a year git cannot read would filter nothing');
});

test('the history a thread searches does not move when the repository does', () => {
  const box = sandbox();
  const first = trex(box, ['run', 'STUB:tool search_history {"repo":"repo"}']);
  const id = first.err.match(/thread=([0-9a-f]{8})/)?.[1] as string;
  commitFile(box.repo, 'later.md', 'later\n');
  // A new thread brings Trex's own copy up to date; the first thread still searches what it started on.
  assert.match(toolSaid(trex(box, ['run', 'STUB:tool search_history {"repo":"repo"}']).out), /add later\.md/);
  const again = trex(box, ['ask', '--thread', id, 'STUB:tool search_history {"repo":"repo"}']);
  assert.equal(again.code, 0, again.err);
  assert.doesNotMatch(toolSaid(again.out), /add later\.md/);
});
