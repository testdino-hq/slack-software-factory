// Signing in to GitHub as Trex's app, against a stand-in API and a git wrapper that records each call.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { gitAccess } from '../../src/credentials/github.mts';
import { commitFile, trex, trexBackground, sandbox, type Sandbox } from '../helpers/sandbox.mts';

const TOKEN = 'stand-in-token-for-tests-only-0123456789'; // deliberately not shaped like a real one
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const ON_GITHUB = 'https://github.com/trex-test/';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

type SignIn = { path: string; authorization: string; body: string };
const servers: Server[] = [];
after(() => servers.forEach((server) => server.close()));

async function standInGitHub(answer: { status: number; body: string }): Promise<{ url: string; seen: SignIn[] }> {
  const seen: SignIn[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      seen.push({ path: `${request.method} ${request.url}`, authorization: request.headers.authorization ?? '', body });
      response.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body);
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const issuesToken = { status: 201, body: JSON.stringify({ token: TOKEN }) };

type GitCall = { args: string; settings: string };

// ON_GITHUB addresses are served from same-named folders beside the sample repo, so no test reaches GitHub.
function withApp(box: Sandbox, apiUrl: string): { env: NodeJS.ProcessEnv; keyFile: string; fetches: () => GitCall[] } {
  const dir = dirname(box.repo);
  const keyFile = join(dir, 'app.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  const bin = join(dir, 'bin');
  mkdirSync(join(bin, 'calls'), { recursive: true });
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const wrapper = [
    '#!/bin/sh',
    // One file per call: fetches run concurrently and their records must not interleave.
    `{ printf 'CALL %s\\n' "$*"; env | grep '^GIT_CONFIG'; } > "${bin}/calls/$$.log"`,
    'for arg; do shift; case "$arg" in',
    `  ${ON_GITHUB}*) name="\${arg#${ON_GITHUB}}"; set -- "$@" "${dir}/\${name%.git}";;`,
    '  *) set -- "$@" "$arg";;',
    'esac; done',
    `exec "${realGit}" "$@"`,
    '',
  ].join('\n');
  writeFileSync(join(bin, 'git'), wrapper, { mode: 0o755 });
  return {
    keyFile,
    env: { PATH: `${bin}:${box.env.PATH}`, TREX_GITHUB_APP_ID: '12345', TREX_GITHUB_INSTALLATION_ID: '77', TREX_GITHUB_KEY_FILE: keyFile, TREX_GITHUB_API_URL: apiUrl },
    fetches: () =>
      readdirSync(join(bin, 'calls'))
        .map((file) => readFileSync(join(bin, 'calls', file), 'utf8'))
        .filter((call) => / fetch /.test(call.split('\n')[0]))
        .map((call) => ({ args: call.split('\n')[0], settings: call.slice(call.indexOf('\n') + 1) })),
  };
}
const repos = (...list: Array<{ name: string; url: string }>) => ({ TREX_REPOS: JSON.stringify(list.map((r) => ({ ...r, branch: 'main' }))) });

test('Trex signs in once as its app and hands the one-hour token to fetches from GitHub only, and nowhere else', async () => {
  const box = sandbox();
  const elsewhere = join(dirname(box.repo), 'elsewhere');
  mkdirSync(elsewhere);
  commitFile(elsewhere, 'README.md', 'a repository that is not on GitHub\n');
  const github = await standInGitHub(issuesToken);
  const app = withApp(box, github.url);
  const run = await trexBackground(box, ['run', 'hello'], {
    ...app.env,
    ...repos({ name: 'one', url: `${ON_GITHUB}repo.git` }, { name: 'two', url: `${ON_GITHUB}repo.git` }, { name: 'elsewhere', url: elsewhere }),
  }).done;
  assert.equal(run.code, 0, run.err);

  // GitHub refuses an app sign-in that lives longer than ten minutes.
  assert.equal(github.seen.length, 1, 'one sign-in must serve every repository, not one each');
  assert.equal(github.seen[0].path, 'POST /app/installations/77/access_tokens');
  assert.deepEqual(JSON.parse(github.seen[0].body), { permissions: { contents: 'read' } });
  const [header, payload, signature] = github.seen[0].authorization.replace(/^Bearer /, '').split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, signature, 'base64url'), 'signed with the app key');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, '12345');
  assert.ok(claims.exp - claims.iat <= 600 && claims.exp > Date.now() / 1000 && claims.iat <= Date.now() / 1000);

  const fetches = app.fetches();
  const fromGitHub = fetches.filter((call) => call.args.includes(ON_GITHUB));
  const fromElsewhere = fetches.filter((call) => call.args.includes(elsewhere));
  assert.equal(fromGitHub.length, 2);
  assert.equal(fromElsewhere.length, 1);
  for (const call of fromGitHub) {
    assert.ok(call.settings.includes('GIT_CONFIG_KEY_1=http.https://github.com/.extraheader\n'), 'the token must be tied to GitHub, not sent to any server git talks to');
    assert.ok(call.settings.includes(`GIT_CONFIG_VALUE_1=Authorization: Basic ${BASIC}\n`));
    assert.ok(call.settings.includes('GIT_CONFIG_COUNT=2\n'), 'git reads only as many settings as this says: fewer, and the token is never sent');
    assert.ok(call.settings.includes('GIT_CONFIG_KEY_0=credential.helper\n') && call.settings.includes('GIT_CONFIG_VALUE_0=\n'), 'no login stored on the machine may be used');
    assert.ok(call.settings.includes('GIT_CONFIG_GLOBAL=/dev/null\n') && call.settings.includes('GIT_CONFIG_NOSYSTEM=1\n'), 'the machine\'s own git settings must not be able to reroute the fetch');
  }
  assert.equal(fromElsewhere[0].settings.trim(), '', 'a repository that is not on GitHub must not be handed the token, or lose its own login');

  for (const secret of [TOKEN, BASIC]) {
    assert.ok(fetches.every((call) => !call.args.includes(secret)), 'not on a command line, which every user of the machine can list');
    assert.ok(!run.out.includes(secret) && !run.err.includes(secret), 'not in what the command prints');
    assert.equal(spawnSync('grep', ['-rlF', secret, box.data], { encoding: 'utf8' }).stdout, '', 'not in any file Trex writes');
  }
});

test('a sign-in that fails is said plainly, and GitHub is not then tried with some other login', async () => {
  const box = sandbox();
  const refused = await standInGitHub({ status: 401, body: JSON.stringify({ message: 'Bad credentials' }) });
  const app = withApp(box, refused.url);
  const onGitHub = repos({ name: 'repo', url: `${ON_GITHUB}repo.git` });

  const none = await trexBackground(box, ['run', 'hello'], { ...app.env, ...onGitHub }).done;
  assert.equal(none.code, 2);
  assert.match(none.err, /\[refused\] could not get repo from .*: could not sign in to GitHub as Trex's app: GitHub answered 401: Bad credentials/);

  assert.equal((await trexBackground(box, ['run', 'hello'], { PATH: app.env.PATH }).done).code, 0); // a copy now exists, from the sample repo
  assert.equal(app.fetches().length, 1, 'the wrapper does record fetches: this is the one that made the copy');
  const stale = await trexBackground(box, ['run', 'hello'], { ...app.env, ...onGitHub }).done;
  assert.equal(stale.code, 0, stale.err);
  assert.match(stale.out, /^Warning: Trex could not refresh repo /);
  assert.match(stale.err, /could not refresh repo: could not sign in to GitHub as Trex's app: GitHub answered 401/);

  // A key that other users of the machine can read is not used, and GitHub is not contacted with it.
  chmodSync(app.keyFile, 0o644);
  const before = refused.seen.length;
  const loose = await trexBackground(box, ['run', 'hello'], { ...app.env, ...onGitHub }).done;
  assert.match(loose.err, /key file is readable by other users/);
  assert.equal(refused.seen.length, before);

  assert.equal(app.fetches().length, 1, 'with no sign-in, git must not be run against GitHub at all');
});

test('an answer from GitHub that is not a token is reported as what it was', async () => {
  const key = join(dirname(sandbox().repo), 'app.pem');
  writeFileSync(key, privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  for (const [body, problem] of [
    ['null', /GitHub answered 201 without a token/],
    ['{"token":', /GitHub answered 201 without a token/],
    ['{"token":""}', /GitHub answered 201 without a token/],
  ] as const) {
    const github = await standInGitHub({ status: 201, body });
    const access = await gitAccess({ appId: '12345', installationId: '77', keyFile: key, apiUrl: github.url });
    const mine = access.for(`${ON_GITHUB}repo.git`);
    assert.match(mine.problem ?? '', problem);
    assert.deepEqual(mine.env, {});
  }
});

test('the token is taken out of any text that might be logged, in both forms git could repeat it', async () => {
  const key = join(dirname(sandbox().repo), 'app.pem');
  writeFileSync(key, privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  const github = await standInGitHub(issuesToken);
  const access = await gitAccess({ appId: '12345', installationId: '77', keyFile: key, apiUrl: github.url });
  assert.equal(access.redact(`fatal: bad header Authorization: Basic ${BASIC} for x-access-token:${TOKEN}`), 'fatal: bad header Authorization: Basic [redacted] for x-access-token:[redacted]');
});

test('with the app on, a GitHub address written any other way is refused, and so is an unsafe sign-in address', () => {
  const box = sandbox();
  const app = { TREX_GITHUB_APP_ID: '12345', TREX_GITHUB_INSTALLATION_ID: '77' };
  // Each reaches GitHub without Trex's token: over ssh with a personal key, or a spelling it isn't tied to.
  for (const url of [
    'git@github.com:trex-test/repo.git',
    'ssh://git@github.com/trex-test/repo.git',
    'ssh://git@ssh.github.com:443/trex-test/repo.git',
    'https://GitHub.com/trex-test/repo.git',
    'https://github.com./trex-test/repo.git', // the same host: it answers, and the token is not tied to this spelling
    'https://someone@github.com/trex-test/repo.git',
    'http://github.com/trex-test/repo.git',
  ]) {
    const run = trex(box, ['list'], { ...app, ...repos({ name: 'repo', url }) });
    assert.equal(run.code, 2, url);
    assert.match(run.err, /"repo" must be written as https:\/\/github\.com\//);
  }
  // Not GitHub despite the text: a look-alike host, a path naming it on another server, a local folder.
  for (const url of ['https://github.com.example.org/x/y.git', 'https://git.example.org/mirrors/github.com/x/y.git', '/srv/code/github.com/x/y', 'git@git.example.org:github.com/x/y.git']) {
    assert.equal(trex(box, ['list'], { ...app, ...repos({ name: 'repo', url }) }).code, 0, url);
  }

  const plain = trex(box, ['list'], { ...app, TREX_GITHUB_API_URL: 'http://api.github.com' });
  assert.equal(plain.code, 2);
  assert.match(plain.err, /github\.apiUrl must start with https:\/\//);
});

test('with the app on but no repository on GitHub, GitHub is not contacted at all', async () => {
  const box = sandbox();
  const github = await standInGitHub(issuesToken);
  const app = withApp(box, github.url);
  const run = await trexBackground(box, ['run', 'hello'], app.env).done; // the sandbox's one repository is a local folder
  assert.equal(run.code, 0, run.err);
  assert.equal(github.seen.length, 0);
});

test('a git too old to obey the sign-in settings is refused, not left to fetch with whatever login the machine has', async () => {
  const box = sandbox();
  const github = await standInGitHub(issuesToken);
  const app = withApp(box, github.url);
  // In front of the recording git: answers the version question as an old release would, passes the rest on.
  const old = join(dirname(box.repo), 'old-git');
  mkdirSync(old);
  writeFileSync(join(old, 'git'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.30.2"; exit 0; fi\nPATH="${app.env.PATH}" exec git "$@"\n`, { mode: 0o755 });
  const run = await trexBackground(box, ['run', 'hello'], { ...app.env, PATH: `${old}:${app.env.PATH}`, ...repos({ name: 'repo', url: `${ON_GITHUB}repo.git` }) }).done;
  assert.equal(run.code, 2);
  assert.match(run.err, /could not sign in to GitHub as Trex's app: git version 2\.30\.2 is too old for it; 2\.32 or newer is needed/);
  assert.equal(github.seen.length, 0, 'the key must not be used when the token could not be delivered safely');
  assert.equal(app.fetches().length, 0);
});
