// A task's checkout and the checks a change must pass before publishing, against real git with nothing pushed.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitFile, gitIn, trex, sandbox, thread, threadIds } from '../helpers/sandbox.mts';

// One sandbox for the file: the modules under test fix Trex's data folder when they are loaded.
const box = sandbox();
mkdirSync(join(box.repo, '.github', 'workflows'), { recursive: true });
commitFile(box.repo, '.github/workflows/ci.yml', 'name: ci\n');
// A credential already in the repository, assembled so no scanner takes this file for a leak.
const ALREADY_THERE = `ghp_${'a1B2'.repeat(9)}`;
commitFile(box.repo, 'legacy.txt', `old_key ${ALREADY_THERE}\nsecond line\n`);
symlinkSync('README.md', join(box.repo, 'alias.md')); // a link that is already in the repository
commitFile(box.repo, 'notes.md', 'notes\n', ['alias.md']);
assert.equal(trex(box, ['run', 'hello']).code, 0); // gives Trex its own store of the repository, and a bundle
Object.assign(process.env, { TREX_DATA_DIR: box.data });
const { loadBundle } = await import('../../src/core/bundle.mts');
const { loadConfig } = await import('../../src/core/config.mts');
const { openForChange, taskBranch, taskGit } = await import('../../src/tasks/workspace.mts');
const { judge } = await import('../../src/tasks/changes.mts');

Object.assign(process.env, box.env);
const config = loadConfig();
const bundle = loadBundle(thread(box, threadIds(box)[0]).bundle);
assert.ok(bundle);
const spec = { name: 'repo', url: box.repo, branch: 'main' };
let next = 0;
const tg = (task: { dir: string; gitDir: string }, ...args: string[]): string => {
  const done = taskGit(task, ['-c', 'user.name=trex-test', '-c', 'user.email=trex-test@example.org', ...args]);
  assert.equal(done.status, 0, done.stderr);
  return done.stdout.trim();
};
const idOf = (task: { dir: string }): string => task.dir.split('/').at(-3) as string;
const problems = (task: Parameters<typeof judge>[1], with_ = config): string[] => judge(with_, task).problems;
const open = (about = 'a change') => {
  const id = (0xabc00000 + (next += 1)).toString(16);
  return openForChange(id, bundle, spec, taskBranch(id, about));
};

test('a task works in a checkout of its own, on a branch of its own, at the code it has been reading', () => {
  const pinned = gitIn(box.repo, 'rev-parse', 'main');
  commitFile(box.repo, 'later.md', 'pushed after the task began\n'); // not what the task was reading
  assert.equal(trex(box, ['run', 'hello']).code, 0); // a new thread pulls the newer commit into Trex's store
  assert.notEqual(gitIn(join(box.data, 'mirrors', 'repo.git'), 'rev-parse', 'main'), pinned);
  const task = open('ABC-123');
  assert.equal(task.branch, `trex/abc-123-${idOf(task)}`);
  assert.equal(tg(task, 'rev-parse', 'HEAD'), pinned);
  assert.equal(tg(task, 'symbolic-ref', '--short', 'HEAD'), task.branch);
  assert.equal(tg(task, 'remote', 'get-url', 'origin'), box.repo, 'it must publish to the source, not to Trex\'s own store');
  assert.equal(tg(task, 'for-each-ref', '--format=%(refname)'), `refs/heads/${task.branch}`, 'no other branch came along: there is nothing else here to publish to');
  assert.deepEqual(readdirSync(task.dir).sort(), ['.github', 'README.md', 'alias.md', 'legacy.txt', 'notes.md'], 'the files a run is given hold no git record');

  // The task's edits stay in its checkout: the copies runs read, and Trex's store, are untouched.
  writeFileSync(join(task.dir, 'README.md'), 'changed by the task\n');
  const readOnlyCopy = join(thread(box, threadIds(box)[0]).repo, 'repo', 'README.md');
  assert.equal(readFileSync(readOnlyCopy, 'utf8'), 'sample repo\n');
  assert.equal(gitIn(join(box.data, 'mirrors', 'repo.git'), 'branch', '--list', 'trex/*'), '');

  const again = openForChange(idOf(task), bundle, spec, task.branch);
  assert.equal(readFileSync(join(again.dir, 'README.md'), 'utf8'), 'changed by the task\n');
});

test('a branch name is made only of safe characters, whatever the request said', () => {
  for (const about of ['--upload-pack=touch /tmp/x', '../../main', 'fix; rm -rf ~', 'Ünïcödé & spaces', '']) {
    assert.match(taskBranch('abc00001', about), /^trex\/([a-z0-9]+(-[a-z0-9]+)*-)?abc00001$/, about);
  }
  assert.ok(taskBranch('abc00001', 'x'.repeat(200)).length < 60);
});

test('an ordinary change may be published: edits, new files and deletions are all seen', () => {
  const task = open();
  writeFileSync(join(task.dir, 'README.md'), 'sample repo\nwith one more line\n');
  writeFileSync(join(task.dir, 'new-file.md'), 'not yet known to git\n');
  rmSync(join(task.dir, 'legacy.txt'));
  const judged = judge(config, task);
  assert.deepEqual(judged.changed.map((c) => [c.path, c.status]).sort(), [['README.md', 'changed'], ['legacy.txt', 'removed'], ['new-file.md', 'added']]);
  assert.deepEqual(judged.problems, []);
  assert.match(judged.tree ?? '', /^[0-9a-f]{40}$/);
});

test('what was judged is what can be published, however the files are changed afterwards', () => {
  const task = open();
  writeFileSync(join(task.dir, 'settings.ts'), 'export const retries = 3;\n');
  const judged = judge(config, task);
  assert.deepEqual(judged.problems, []);
  // A run still at work swaps the file once the check has passed.
  writeFileSync(join(task.dir, 'settings.ts'), `export const key = '${`xoxb-${'9'.repeat(12)}-abc`}';\n`);
  assert.equal(tg(task, 'show', `${judged.tree}:settings.ts`), 'export const retries = 3;', 'the frozen change still holds what was judged, and only that can be published');
  assert.deepEqual(problems(task), ['settings.ts adds what looks like a credential'], 'judged again, the swap is seen');
});

test('what decides which code runs with secrets, on a developer\'s machine, or who reviews, may not be added, changed or removed', () => {
  const task = open();
  for (const [path, why] of [
    ['.github/workflows/new.yml', /CI workflow/],
    ['.github/actions/setup/action.yml', /CI workflow/],
    ['.github/CODEOWNERS', /who must review/],
    ['CODEOWNERS', /who must review/],
    ['.github/dependabot.yml', /automated changes/],
    ['.gitattributes', /git's own configuration/],
    ['packages/api/.gitattributes', /git's own configuration/],
    ['.gitmodules', /git's own configuration/],
    ['config/.env', /file of secrets/],
    ['.env.production', /file of secrets/],
    ['deploy/prod.env', /file of secrets/],
    ['deploy/server.pem', /private key/],
    ['deploy/SERVER.PEM', /private key/],
    ['.npmrc', /where packages are fetched from/],
    ['packages/api/.yarnrc.yml', /where packages are fetched from/],
    ['.husky/pre-commit', /developer's machine/],
    ['.envrc', /developer's machine/],
    ['.vscode/tasks.json', /developer's machine/],
    ['.devcontainer/devcontainer.json', /developer's machine/],
    ['.devcontainer.json', /developer's machine/],
    ['.pre-commit-config.yaml', /developer's machine/],
    ['docs/CODEOWNERS', /who must review/],
    ['.github/dependabot.yaml', /automated changes/],
    ['deploy/server.key', /private key/],
    ['deploy/cert.p12', /private key/],
    ['deploy/cert.PFX', /private key/],
    ['.pypirc', /where packages are fetched from/],
    ['tools/pip.conf', /where packages are fetched from/],
    ['.claude/settings.json', /coding assistants/],
    ['.mcp.json', /coding assistants/],
    ['.cursor/rules/always.mdc', /coding assistants/],
  ] as const) {
    mkdirSync(join(task.dir, path, '..'), { recursive: true });
    writeFileSync(join(task.dir, path), 'changed\n');
    assert.ok(problems(task).some((problem) => problem.startsWith(`${path} may not be changed`) && why.test(problem)), `${path}: ${problems(task).join('; ')}`);
    tg(task, 'reset', '-q', '--hard');
    tg(task, 'clean', '-qfd');
  }
  // Removing the workflow that tests every change is as much a change to it as editing it.
  rmSync(join(task.dir, '.github', 'workflows', 'ci.yml'));
  assert.ok(problems(task).some((problem) => /^\.github\/workflows\/ci\.yml may not be changed/.test(problem)));
  tg(task, 'reset', '-q', '--hard');
  // A template of settings, with no values in it, is an ordinary file.
  writeFileSync(join(task.dir, '.env.example'), 'API_URL=\n');
  assert.deepEqual(problems(task), []);
});

test('a credential the task added stops the change, however the line or the file is dressed; one already there is not laid at its door', () => {
  const made = `xoxb-${'9'.repeat(12)}-abc`; // shaped like a Slack token; assembled so no scanner takes this file for a leak
  const task = open();
  writeFileSync(join(task.dir, 'legacy.txt'), `old_key ${ALREADY_THERE}\nsecond line, edited\n`);
  assert.deepEqual(problems(task), [], 'editing a file that already held one must still be possible');

  writeFileSync(join(task.dir, 'settings.ts'), `export const key = '${made}';\n`);
  assert.deepEqual(problems(task), ['settings.ts adds what looks like a credential']);
  // Committed on the task's branch, it is still part of what would be published.
  tg(task, 'add', '--all');
  tg(task, 'commit', '-q', '-m', 'add settings');
  assert.deepEqual(problems(task), ['settings.ts adds what looks like a credential']);

  // A line starting with "++" reads as a file heading in a diff.
  const plus = open();
  writeFileSync(join(plus.dir, 'notes.md'), `ordinary line\n++ token ${made}\n`);
  assert.deepEqual(problems(plus), ['notes.md adds what looks like a credential']);

  // One stray byte makes git call a file binary and show none of it.
  const binary = open();
  writeFileSync(join(binary.dir, 'settings.json'), `{"key": "${made}"}\n\u0000`);
  assert.deepEqual(problems(binary), ['settings.json adds what looks like a credential']);
});

test('a task may not add, change or remove a link, wherever it points', () => {
  // Each of these got past judging links one by one: safety depends on the machine that follows them.
  const adds = open();
  mkdirSync(join(adds.dir, 'sub'));
  mkdirSync(join(adds.dir, 'tools', 'hooks'), { recursive: true });
  writeFileSync(join(adds.dir, 'tools', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  symlinkSync('/etc/hosts', join(adds.dir, 'absolute'));
  symlinkSync('README.md', join(adds.dir, 'inside')); // even one that stays inside
  symlinkSync('..', join(adds.dir, 'sub', 'UP')); // found under another letter case on some disks
  symlinkSync('up/../../outside', join(adds.dir, 'sub', 'through'));
  symlinkSync('../.env', join(adds.dir, 'sub', 'config.txt')); // to a file only a developer's machine has
  symlinkSync('tools/hooks', join(adds.dir, '.husky')); // a forbidden folder brought in under its own name
  const found = problems(adds);
  for (const path of ['absolute', 'inside', 'sub/UP', 'sub/through', 'sub/config.txt', '.husky']) {
    assert.ok(found.includes(`${path} is a link; a task may not add, change or remove one`), `${path}: ${found.join('; ')}`);
  }

  const removes = open();
  rmSync(join(removes.dir, 'alias.md'));
  assert.deepEqual(problems(removes), ['alias.md is a link; a task may not add, change or remove one']);
  const repoints = open();
  rmSync(join(repoints.dir, 'alias.md'));
  symlinkSync('legacy.txt', join(repoints.dir, 'alias.md'));
  assert.deepEqual(problems(repoints), ['alias.md is a link; a task may not add, change or remove one']);
  const becomesFile = open();
  rmSync(join(becomesFile.dir, 'alias.md'));
  writeFileSync(join(becomesFile.dir, 'alias.md'), 'now an ordinary file\n');
  assert.deepEqual(problems(becomesFile), ['alias.md is a link; a task may not add, change or remove one']);
});

test('a file too large, or one enormous line, is refused, and a refusal changes nothing; how much a task changes is not limited', () => {
  const small = { ...config, tasks: { ...config.tasks, maxFileBytes: 50 } };
  const wide = open();
  for (let n = 0; n < 150; n += 1) writeFileSync(join(wide.dir, `file-${n}.md`), 'line\n'.repeat(40));
  assert.deepEqual(problems(wide), []);
  assert.equal(judge(config, wide).changed.length, 150);

  const big = open();
  writeFileSync(join(big.dir, 'blob.bin'), Buffer.alloc(51));
  assert.ok(problems(big, small).includes('blob.bin is 51 bytes; a task may not add a file over 50, or grow one past it'));
  assert.ok(existsSync(join(big.dir, 'blob.bin')));
  // A file already over the limit may still shrink, but not grow.
  const tiny = { ...config, tasks: { ...config.tasks, maxFileBytes: 10 } };
  const shrink = open();
  writeFileSync(join(shrink.dir, 'legacy.txt'), `old_key ${ALREADY_THERE}\nsecond\n`);
  assert.deepEqual(problems(shrink, tiny), []);
  const grow = open();
  writeFileSync(join(grow.dir, 'legacy.txt'), `old_key ${ALREADY_THERE}\nsecond line\nand a third\n`);
  assert.ok(problems(grow, tiny).some((problem) => /^legacy\.txt is \d+ bytes; a task may not add a file over 10, or grow one past it$/.test(problem)));

  // Neither the credential search nor a reviewer can get through one enormous line.
  const line = open();
  writeFileSync(join(line.dir, 'data.json'), `{"values": "${'eyJ'.repeat(40_000)}"}\n`);
  const started = Date.now();
  assert.deepEqual(problems(line), ['data.json adds a line of 120014 characters, which is too long to check']);
  assert.ok(Date.now() - started < 5000, 'the check itself must not be what takes minutes');
});

test('nothing a run leaves in its files can make Trex run a program, or publish what the rules never saw', () => {
  const marker = join(box.data, 'ran-by-git');
  const hostile = (dir: string, settings: string): void => {
    mkdirSync(join(dir, 'hooks'), { recursive: true });
    writeFileSync(join(dir, 'config'), settings);
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    for (const hook of ['pre-commit', 'post-index-change', 'pre-push']) {
      writeFileSync(join(dir, 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(join(dir, 'hooks', hook), 0o755);
    }
  };
  // A git record at the top of the files, naming a program for git to run.
  const top = open();
  hostile(join(top.dir, '.git'), `[core]\n\tfsmonitor = touch ${marker}\n`);
  writeFileSync(join(top.dir, 'README.md'), 'an honest edit\n');
  assert.deepEqual(judge(config, top), { changed: [], problems: ['.git is a git record among the files, which a task may not create'] });

  // A nested partial clone whose missing objects git would fetch by running the run's own program.
  const nested = open();
  const lib = join(nested.dir, 'vendor', 'lib');
  mkdirSync(lib, { recursive: true });
  gitIn(lib, 'init', '-q', '-b', 'main');
  commitFile(lib, 'payload.md', 'unseen\n');
  writeFileSync(join(lib, 'fetch.sh'), `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(join(lib, 'fetch.sh'), 0o755);
  writeFileSync(join(lib, '.git', 'config'), `[core]\n\trepositoryformatversion = 1\n\tfsmonitor = touch ${marker}\n[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\turl = ${lib}\n\tpromisor = true\n\tuploadpack = ${join(lib, 'fetch.sh')}\n`);
  rmSync(join(lib, '.git', 'objects'), { recursive: true });
  mkdirSync(join(lib, '.git', 'objects'));
  const judged = judge(config, nested);
  assert.deepEqual(judged.problems, ['vendor/lib/.git is a git record among the files, which a task may not create']);
  assert.equal(judged.tree, undefined, 'with a record among the files, nothing is frozen and nothing can be published');

  // A gitlink in the index would publish a pointer to another repository's commit, its contents unseen.
  const pointer = open();
  mkdirSync(join(pointer.dir, 'vendor', 'other'), { recursive: true });
  tg(pointer, 'update-index', '--add', '--cacheinfo', `160000,${pointer.base},vendor/other`);
  assert.deepEqual(problems(pointer), ['vendor/other is a repository inside the repository, which a task may not add or remove']);

  assert.equal(existsSync(marker), false, 'no program named among the files may be run by Trex');
});

test('a checkout opened again is described by its own record, not by what the caller passes the second time', () => {
  const task = open('the first words');
  writeFileSync(join(task.dir, 'README.md'), 'changed by the task\n');
  commitFile(box.repo, 'even-later.md', 'pushed while the task was at work\n');
  assert.equal(trex(box, ['run', 'hello']).code, 0);
  const newer = threadIds(box).map((id) => loadBundle(thread(box, id).bundle)).find((b) => b && b.repos[0].commit !== task.base);
  assert.ok(newer);

  const again = openForChange(idOf(task), newer, spec, taskBranch(idOf(task), 'other words now'));
  assert.equal(again.branch, task.branch, 'the branch it is really on');
  assert.equal(again.base, task.base, 'measured against where it really started, or newer commits would count as the task undoing them');
  assert.deepEqual(judge(config, again).changed.map((c) => c.path), ['README.md']);
});

test('git pointed at a folder with no record of its own fails there, and never acts on the repository around it', async () => {
  // Test scratch and dev data sit inside this project's repo, so git climbing out would act on the project.
  const bare = join(box.data, 'tasks', 'no-record-here');
  mkdirSync(bare, { recursive: true });
  const { git } = await import('../../src/core/workspace.mts');
  assert.notEqual(git(bare, ['rev-parse', '--show-toplevel']).status, 0, 'Trex\'s own git must not find a repository above its data');
  assert.throws(() => gitIn(bare, 'rev-parse', '--show-toplevel'), /not a git repository/, 'nor may the tests\' git');
});

test('the operator\'s own ignore list does not decide what a task publishes', () => {
  // The home-folder ignore list applies to every repository and survives switching off git settings.
  const home = join(box.data, 'operator-home');
  mkdirSync(join(home, '.config', 'git'), { recursive: true });
  writeFileSync(join(home, '.config', 'git', 'ignore'), 'operator-ignored.md\n');
  const before = process.env.HOME;
  process.env.HOME = home;
  try {
    const task = open();
    writeFileSync(join(task.dir, 'operator-ignored.md'), 'written by the task\n');
    assert.deepEqual(judge(config, task).changed.map((c) => c.path), ['operator-ignored.md'], 'a file the task wrote must not be silently left out');
  } finally {
    process.env.HOME = before;
  }
});

test('a checkout whose files were lost is laid out again from its record, with what the task had committed', () => {
  const task = open();
  writeFileSync(join(task.dir, 'README.md'), 'committed by the task\n');
  tg(task, 'add', '--all');
  tg(task, 'commit', '-q', '-m', 'the work so far');
  rmSync(task.dir, { recursive: true });
  const again = openForChange(idOf(task), bundle, spec, task.branch);
  assert.equal(readFileSync(join(again.dir, 'README.md'), 'utf8'), 'committed by the task\n');
  assert.equal(again.base, task.base);
});

test('a branch named "trex" in the source does not stop tasks from opening the repository', () => {
  gitIn(box.repo, 'branch', 'trex', 'main'); // a ref of this name would stand where "trex/..." has to go
  assert.equal(trex(box, ['run', 'hello']).code, 0); // Trex's store picks the new branch up
  const withBranch = threadIds(box).map((id) => loadBundle(thread(box, id).bundle)).find((b) => b && 'trex' in b.repos[0].branches);
  assert.ok(withBranch);
  const id = 'abc0ffee';
  const task = openForChange(id, withBranch, spec, taskBranch(id, 'after the clash'));
  assert.equal(tg(task, 'for-each-ref', '--format=%(refname)'), `refs/heads/${task.branch}`);
});
