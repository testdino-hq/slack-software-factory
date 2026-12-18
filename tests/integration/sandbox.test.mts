// The sandbox organisation's plan cannot force repositories private, so Trex's own code is the guard.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ROOT, sandbox } from '../helpers/sandbox.mts';

type Asked = { path: string; body: string };
const asked: Asked[] = [];
// What GitHub answers about the repository it made, when it makes it and when asked again.
let made: { private: boolean; visibility: string } = { private: true, visibility: 'private' };
let askedAgain: { private: boolean; visibility: string } = { private: true, visibility: 'private' };
// How GitHub answers each request to look the new repository up, in turn (then 200), and the creation itself.
let lookups: number[] = [];
let creationStatus: number | undefined;
// A forced status for branch lookups; unset, the answer follows the bare repository.
let branchLookup: number | undefined;

const box = sandbox();
const dir = dirname(box.repo);
const org = join(dir, 'acme-sandbox-org');
mkdirSync(org);
const server = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', async () => {
    const path = `${request.method} ${request.url}`;
    asked.push({ path, body });
    const created = /^POST \/orgs\/acme-sandbox\/repos$/.test(path);
    const name = created ? JSON.parse(body).name : '';
    if (created && existsSync(join(org, `${name}.git`))) return reply(response, 422, { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] });
    if (created && creationStatus) return reply(response, creationStatus, { message: 'Server Error' });
    if (created) spawnSync('git', ['init', '--quiet', '--bare', join(org, `${name}.git`)]);
    const branch = /^GET \/repos\/acme-sandbox\/([^/]+)\/branches\/(.+)$/.exec(path);
    if (branch && branchLookup) return reply(response, branchLookup, { message: 'Server Error' });
    if (branch) {
      const there = spawnSync('git', ['--git-dir', join(org, `${branch[1]}.git`), 'rev-parse', '--verify', '--quiet', `refs/heads/${decodeURIComponent(branch[2])}`]).status === 0;
      return reply(response, there ? 200 : 404, there ? { name: decodeURIComponent(branch[2]) } : { message: 'Branch not found' });
    }
    const lookup = path.startsWith('GET /repos/acme-sandbox/') ? (lookups.shift() ?? 200) : 200;
    if (lookup !== 200) return reply(response, lookup, { message: 'Not Found' });
    const answer = path.includes('/access_tokens')
      ? [201, { token: 'ghs_sandboxtokenfortests0123456789', expires_at: new Date(Date.now() + 3600_000).toISOString() }]
      : created
        ? [201, { ...made, html_url: `https://github.com/acme-sandbox/${name}` }]
        : path.startsWith('GET /repos/acme-sandbox/')
          ? [200, askedAgain]
          : [204, {}];
    reply(response, answer[0] as number, answer[1] as object);
  });
});
const reply = (response: import('node:http').ServerResponse, status: number, body: object): void => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
};
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
// A `git` that sends the sandbox organisation's addresses to the folder above.
const bin = join(dir, 'bin');
mkdirSync(bin);
const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
writeFileSync(join(bin, 'git'), ['#!/bin/sh', `exec "${realGit}" -c "url.${org}/.insteadOf=https://github.com/acme-sandbox/" "$@"`, ''].join('\n'), { mode: 0o755 });
const keyFile = join(dir, 'app.pem');
writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
const world = {
  PATH: `${bin}:${box.env.PATH}`,
  TREX_GITHUB_APP_ID: '12345',
  TREX_GITHUB_INSTALLATION_ID: '77',
  TREX_GITHUB_KEY_FILE: keyFile,
  TREX_GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  TREX_SANDBOX_ORG: 'acme-sandbox',
  TREX_SANDBOX_INSTALLATION_ID: '88',
};
const folder = (files: Record<string, string>): string => {
  const at = join(dir, `files-${asked.length}-${Math.random().toString(36).slice(2, 8)}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), text);
  }
  return at;
};
// Run without blocking, so the stand-in GitHub in this process can answer.
const create = (name: string, files: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> =>
  new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli', 'trex.mts'), 'sandbox', 'create', name, files, '--description', 'made by a test'], { cwd: ROOT, env: { ...box.env, ...world, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => done({ code, out, err }));
  });
const audited = (): Array<{ action: string; repo?: string }> =>
  readFileSync(join(box.data, 'audit', 'audit.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.action.startsWith('sandbox.'));

test.after(() => server.close());

test("a repository is created private with the sandbox's own installation, by tokens that can do only their part, and holds the folder", async () => {
  asked.length = 0;
  const done = await create('device-lab', folder({ 'README.md': '# lab\n', '.github/workflows/run.yml': 'name: run\non: workflow_dispatch\n' }));
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /created https:\/\/github\.com\/acme-sandbox\/device-lab \(private\)/);
  const creation = asked.find((a) => a.path === 'POST /orgs/acme-sandbox/repos');
  assert.deepEqual([JSON.parse(creation?.body ?? '{}').private, JSON.parse(creation?.body ?? '{}').visibility], [true, 'private']);
  // Never the team's installation (77): only the sandbox's (88), and each token asked for its part alone.
  const tokens = asked.filter((a) => a.path.includes('/access_tokens'));
  assert.deepEqual(tokens.map((a) => a.path), ['POST /app/installations/88/access_tokens', 'POST /app/installations/88/access_tokens']);
  assert.deepEqual(tokens.map((a) => JSON.parse(a.body)), [{ permissions: { repository_creation: 'write' } }, { permissions: { contents: 'write', workflows: 'write' }, repositories: ['device-lab'] }]);
  const inRemote = (...args: string[]) => spawnSync('git', ['--git-dir', join(org, 'device-lab.git'), ...args], { encoding: 'utf8' }).stdout.trim();
  assert.equal(inRemote('ls-tree', '-r', '--name-only', 'main'), '.github/workflows/run.yml\nREADME.md');
  assert.deepEqual(audited().map((entry) => [entry.action, entry.repo]), [['sandbox.created', 'acme-sandbox/device-lab'], ['sandbox.pushed', 'acme-sandbox/device-lab']]);
});

test('a repository GitHub does not report as private, when made or when asked again, gets nothing put in it and is flagged', async () => {
  for (const [when, wrong] of [['made', { private: false, visibility: 'public' }], ['asked again', { private: true, visibility: 'internal' }]] as const) {
    made = when === 'made' ? wrong : { private: true, visibility: 'private' };
    askedAgain = when === 'asked again' ? wrong : { private: true, visibility: 'private' };
    const name = `leaky-${when.replace(' ', '-')}`;
    const done = await create(name, folder({ 'secret-plan.md': 'internal\n' }));
    assert.equal(done.code, 3, `${when}: ${done.err}`);
    assert.match(done.err, /does not report it as private .* nothing was put in it, and a person must make it private or delete it/);
    assert.equal(spawnSync('git', ['--git-dir', join(org, `${name}.git`), 'rev-parse', '--verify', '--quiet', 'main']).status, 1, `${when}: nothing was pushed`);
    assert.ok(audited().some((entry) => entry.action === 'sandbox.not_private' && entry.repo === `acme-sandbox/${name}`), when);
  }
  made = { private: true, visibility: 'private' };
  askedAgain = { private: true, visibility: 'private' };
});

test('a bad name, a link, a git record, a credential-shaped file or an empty folder is refused before GitHub is asked for anything', async () => {
  const linked = folder({ 'a.md': 'x\n' });
  symlinkSync('/etc/hosts', join(linked, 'hosts'));
  const cases: Array<[string, string, RegExp]> = [
    ['Has_Capitals', folder({ 'a.md': 'x\n' }), /is not a usable name/],
    ['double--dash', folder({ 'a.md': 'x\n' }), /is not a usable name/],
    ['with-link', linked, /hosts: a link cannot be put in a repository/],
    ['with-record', folder({ '.git/config': '[core]\n' }), /\.git: a git record cannot be put in a repository/],
    ['with-key', folder({ 'env.txt': `TOKEN=ghp_${'a'.repeat(36)}\n` }), /env\.txt: holds something shaped like a credential/],
    ['with-password', folder({ '.env': 'DB_PASSWORD=Prod2024Secret!\n' }), /\.env: holds something shaped like a credential/],
    ['on-a-schedule', folder({ '.github/workflows/nightly.yml': 'on:\n  workflow_dispatch:\n  schedule:\n    - cron: "0 1 * * *"\n' }), /nightly\.yml: a workflow here may only start when Trex starts it/],
    ['with-wide-key', (() => { const at = folder({ 'a.md': 'x\n' }); writeFileSync(join(at, 'wide.txt'), Buffer.from(`ghp_${'b'.repeat(36)}`, 'utf16le')); return at; })(), /wide\.txt: holds something shaped like a credential/],
    ['given-as-link', (() => { const at = join(dir, 'link-to-folder'); symlinkSync(folder({ 'a.md': 'x\n' }), at); return at; })(), /is not a folder \(a link to one is not taken\)/],
    ['nothing-in-it', (() => { const at = join(dir, 'empty-folder'); mkdirSync(join(at, 'sub'), { recursive: true }); return at; })(), /there are no files to put in the repository/],
  ];
  for (const [name, files, why] of cases) {
    asked.length = 0;
    const done = await create(name, files);
    assert.equal(done.code, 2, `${name}: ${done.err}`);
    assert.match(done.err, why, name);
    assert.equal(asked.length, 0, `${name}: GitHub was not asked`);
  }
});

test('a name already taken in the sandbox is refused, and what is there is left alone', async () => {
  assert.equal((await create('taken', folder({ 'a.md': 'first\n' }))).code, 0);
  const again = await create('taken', folder({ 'a.md': 'second\n' }));
  assert.equal(again.code, 2, again.err);
  assert.match(again.err, /acme-sandbox\/taken already exists/);
  assert.equal(spawnSync('git', ['--git-dir', join(org, 'taken.git'), 'show', 'main:a.md'], { encoding: 'utf8' }).stdout, 'first\n');
});

test("the sandbox cannot be set to the team's own installation, and switching the app off switches it off", async () => {
  const same = await create('anything', folder({ 'a.md': 'x\n' }), { TREX_SANDBOX_INSTALLATION_ID: '77' });
  assert.equal(same.code, 2);
  assert.match(same.err, /sandbox\.installationId must not be the team's own installation/);
  const zero = await create('anything', folder({ 'a.md': 'x\n' }), { TREX_SANDBOX_INSTALLATION_ID: '077' });
  assert.equal(zero.code, 2, 'the same installation written with a leading zero');
  assert.match(zero.err, /no leading zero/);
  const alone = await create('anything', folder({ 'a.md': 'x\n' }), { TREX_GITHUB_APP_ID: '' });
  assert.equal(alone.code, 2);
  assert.match(alone.err, /no sandbox organisation is set up/, 'refused, and the settings still load for everything else');
});

test("the folder's own ignore list cannot leave a file out of what goes up", async () => {
  const done = await create('ignored-kept', folder({ '.gitignore': 'build.log\n', 'build.log': 'kept anyway\n', 'README.md': '# r\n' }));
  assert.equal(done.code, 0, done.err);
  assert.equal(spawnSync('git', ['--git-dir', join(org, 'ignored-kept.git'), 'ls-tree', '--name-only', 'main'], { encoding: 'utf8' }).stdout, '.gitignore\nREADME.md\nbuild.log\n');
});

test('a new repository GitHub cannot show yet is asked for again, and one it never shows is not taken for a public one', async () => {
  lookups = [404, 404];
  const late = await create('late-to-answer', folder({ 'a.md': 'x\n' }));
  assert.equal(late.code, 0, late.err);
  lookups = [404, 404, 404, 404, 404];
  const never = await create('never-answers', folder({ 'a.md': 'x\n' }));
  assert.equal(never.code, 1, never.err);
  assert.match(never.err, /acme-sandbox\/never-answers was created, and GitHub would not say what it is \(it answered 404\): nothing was put in it/);
  const about = audited().filter((entry) => entry.repo === 'acme-sandbox/never-answers').map((entry) => entry.action);
  assert.deepEqual(about, ['sandbox.created'], 'written down as made, and not as public');
  lookups = [];
});

test('a creation GitHub may or may not have done is written down for a person to check', async () => {
  creationStatus = 502;
  const done = await create('maybe-made', folder({ 'a.md': 'x\n' }));
  creationStatus = undefined;
  assert.equal(done.code, 1, done.err);
  assert.ok(audited().some((entry) => entry.action === 'sandbox.unclear' && entry.repo === 'acme-sandbox/maybe-made'));
});

const push = (repo: string, branch: string, files: string): Promise<{ code: number | null; out: string; err: string }> =>
  new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli', 'trex.mts'), 'sandbox', 'push', repo, branch, files], { cwd: ROOT, env: { ...box.env, ...world } });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => done({ code, out, err }));
  });
const inRepo = (name: string, ...args: string[]): string => spawnSync('git', ['--git-dir', join(org, `${name}.git`), ...args], { encoding: 'utf8' }).stdout.trim();

test('a folder pushed to main becomes one new commit on top of it, with what it no longer holds removed, and an unchanged one pushes nothing', async () => {
  assert.equal((await create('lab', folder({ 'README.md': '# lab\n', 'old.yml': 'x\n' }))).code, 0);
  const first = inRepo('lab', 'rev-parse', 'main');
  const pushed = await push('lab', 'main', folder({ 'README.md': '# lab, again\n', '.github/workflows/run.yml': 'name: run\non: workflow_dispatch\n' }));
  assert.equal(pushed.code, 0, pushed.err);
  assert.equal(inRepo('lab', 'rev-parse', 'main~1'), first, 'on top of what was there, never in place of it');
  assert.equal(inRepo('lab', 'ls-tree', '-r', '--name-only', 'main'), '.github/workflows/run.yml\nREADME.md');
  const again = await push('lab', 'main', folder({ 'README.md': '# lab, again\n', '.github/workflows/run.yml': 'name: run\non: workflow_dispatch\n' }));
  assert.match(again.out, /nothing changed on main/);
  assert.equal(inRepo('lab', 'rev-list', '--count', 'main'), '2');
});

test('a run branch starts from main and holds the whole folder, and a branch that is not main or run/ is refused before GitHub is asked', async () => {
  assert.equal((await create('runs', folder({ 'README.md': '# runs\n' }))).code, 0);
  const run = await push('runs', 'run/abc123', folder({ 'README.md': '# runs\n', 'code/app.js': 'x\n', 'recipe/test.sh': 'echo test\n' }));
  assert.equal(run.code, 0, run.err);
  assert.equal(inRepo('runs', 'rev-parse', 'run/abc123~1'), inRepo('runs', 'rev-parse', 'main'));
  assert.equal(inRepo('runs', 'ls-tree', '-r', '--name-only', 'run/abc123'), 'README.md\ncode/app.js\nrecipe/test.sh');
  for (const branch of ['dev', 'run/../main', 'refs/heads/main', 'run/Has_Caps']) {
    asked.length = 0;
    const refused = await push('runs', branch, folder({ 'a.md': 'x\n' }));
    assert.equal(refused.code, 2, `${branch}: ${refused.err}`);
    assert.equal(asked.length, 0, `${branch}: GitHub was not asked`);
  }
});

test('nothing is pushed to a repository GitHub no longer reports as private', async () => {
  assert.equal((await create('turned', folder({ 'README.md': '# t\n' }))).code, 0);
  askedAgain = { private: false, visibility: 'public' };
  const pushed = await push('turned', 'main', folder({ 'README.md': '# changed\n' }));
  askedAgain = { private: true, visibility: 'private' };
  assert.equal(pushed.code, 3, pushed.err);
  assert.equal(inRepo('turned', 'rev-list', '--count', 'main'), '1', 'nothing was pushed');
  assert.ok(audited().some((entry) => entry.action === 'sandbox.not_private' && entry.repo === 'acme-sandbox/turned'));
});

test('a repository whose first push failed has its main filled by the next push, and no run starts from a missing main', async () => {
  // As GitHub leaves it when the first push did not get through: made, private, and empty.
  spawnSync('git', ['init', '--quiet', '--bare', join(org, 'left-empty.git')]);
  const run = await push('left-empty', 'run/early', folder({ 'a.md': 'x\n' }));
  assert.equal(run.code, 2, run.err);
  assert.match(run.err, /has no main to start run\/early from/);
  const filled = await push('left-empty', 'main', folder({ 'README.md': '# filled\n' }));
  assert.equal(filled.code, 0, filled.err);
  assert.equal(inRepo('left-empty', 'rev-list', '--count', 'main'), '1');
});

test('a run branch already there is refused by name, and left as it was', async () => {
  assert.equal((await create('reused', folder({ 'README.md': '# r\n' }))).code, 0);
  assert.equal((await push('reused', 'run/same', folder({ 'README.md': '# r\n', 'first.txt': '1\n' }))).code, 0);
  const tip = inRepo('reused', 'rev-parse', 'run/same');
  const again = await push('reused', 'run/same', folder({ 'README.md': '# r\n', 'second.txt': '2\n' }));
  assert.equal(again.code, 2, again.err);
  assert.match(again.err, /run\/same already exists in acme-sandbox\/reused/);
  assert.equal(inRepo('reused', 'rev-parse', 'run/same'), tip);
});

test('when GitHub will not say whether a run branch exists, nothing is pushed', async () => {
  assert.equal((await create('unsure', folder({ 'README.md': '# u\n' }))).code, 0);
  branchLookup = 503;
  const pushed = await push('unsure', 'run/maybe', folder({ 'README.md': '# u\n', 'a.txt': 'x\n' }));
  branchLookup = undefined;
  assert.equal(pushed.code, 1, pushed.err);
  assert.match(pushed.err, /GitHub would not say whether run\/maybe exists in acme-sandbox\/unsure \(it answered 503\)/);
  assert.equal(spawnSync('git', ['--git-dir', join(org, 'unsure.git'), 'rev-parse', '--verify', '--quiet', 'run/maybe']).status, 1, 'nothing was pushed');
});
