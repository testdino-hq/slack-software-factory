// Trex's device lab and sandbox workflows, against a stand-in GitHub API and a folder as the lab repository.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { ROOT, sandbox } from '../helpers/sandbox.mts';

const box = sandbox();
const dir = dirname(box.repo);
const org = join(dir, 'org');
mkdirSync(org);
const lab = join(org, 'device-lab.git');
// The lab as Trex installed it: its template on main.
spawnSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', lab]);
const seed = join(dir, 'seed');
spawnSync('git', ['clone', '--quiet', lab, seed]);
spawnSync('cp', ['-R', join(ROOT, 'lab', 'device-lab', '.'), seed]);
for (const args of [['add', '--all'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'lab'], ['push', '--quiet', 'origin', 'main']]) spawnSync('git', ['-C', seed, ...args]);

type Asked = { path: string; body: string; authorised: boolean };
const asked: Asked[] = [];
const stored: Asked[] = []; // what reached the host where GitHub keeps files
let status = 'in_progress';
// The commit the sample repository's main points at: a new one is a different attempt.
let sampleHead = 'a'.repeat(40);
let results: Buffer = Buffer.alloc(0);
let dispatchStatus = 204;
let buildStep = 'success';
let runConclusion = 'success';

const storage = createServer((request, response) => {
  stored.push({ path: request.url ?? '', body: '', authorised: Boolean(request.headers.authorization) });
  if (request.url === '/log') return void response.end('2026-11-30T10:00:00.0000000Z Build done\n2026-11-30T10:00:01.0000000Z Tests: 5 passed, 6 total\n');
  response.writeHead(200, { 'Content-Type': 'application/zip' });
  response.end(results);
});
await new Promise<void>((done) => storage.listen(0, '127.0.0.1', done));
const kept = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;

const github = createServer((request: IncomingMessage, response: ServerResponse) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const path = `${request.method} ${request.url}`;
    asked.push({ path, body, authorised: Boolean(request.headers.authorization) });
    const reply = (code: number, answer: object = {}): void => {
      response.writeHead(code, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answer));
    };
    if (path.includes('/access_tokens')) return reply(201, { token: 'ghs_devicelabtokenfortests0123456789', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    const branch = /^GET \/repos\/acme-sandbox\/device-lab\/branches\/(.+)$/.exec(path);
    if (branch) return reply(spawnSync('git', ['--git-dir', lab, 'rev-parse', '--verify', '--quiet', `refs/heads/${decodeURIComponent(branch[1])}`]).status === 0 ? 200 : 404);
    if (path === 'GET /repos/acme-sandbox/device-lab') return reply(200, { private: true, visibility: 'private' });
    if (path.endsWith('/dispatches')) return reply(dispatchStatus);
    // The sample repository's runs: one per dispatch so far, the newest first.
    if (/^GET \/repos\/acme-sandbox\/[^/]+\/actions\/workflows\/[^/]+\/runs\?branch=/.test(path)) return reply(200, { workflow_runs: Array.from({ length: asked.filter((a) => a.path.endsWith('/workflows/test.yml/dispatches')).length }, (_, n) => ({ id: 1000 + n })).reverse() });
    if (/^GET \/repos\/acme-sandbox\/sample-app$/.test(path)) return reply(200, { private: true, visibility: 'private' });
    // Each thread branch has two caches its attempts saved.
    if (/^GET \/repos\/acme-sandbox\/device-lab\/actions\/caches\?ref=refs%2Fheads%2Frun%2F[a-z0-9]+&/.test(path)) return reply(200, { actions_caches: [{ id: 301 }, { id: 302 }] });
    if (/^DELETE \/repos\/acme-sandbox\/device-lab\/actions\/caches\/\d+$/.test(path)) return reply(204);
    if (/^GET \/repos\/acme-sandbox\/sample-app\/commits\/main$/.test(path)) return reply(200, { sha: sampleHead });
    if (/^(GET|POST) \/repos\/acme-sandbox\/sample-app\/actions\/(runs\/\d+(\/(jobs|artifacts|cancel))?|workflows\/test\.yml\/dispatches)$/.test(path)) {
      const twin = path.replace('/sample-app/', '/device-lab/').replace('/workflows/test.yml/dispatches', '/workflows/device.yml/dispatches');
      if (twin.endsWith('/dispatches')) return reply(204);
      if (twin.endsWith('/jobs')) return reply(200, { jobs: [{ id: 7, name: 'test', conclusion: 'success', steps: [{ name: 'Run the suite', conclusion: 'success' }] }] });
      if (twin.endsWith('/artifacts')) return reply(200, { artifacts: [{ id: 5, name: 'whatever', expired: false }] });
      if (/\/runs\/\d+$/.test(twin)) return reply(200, { status, conclusion: status === 'completed' ? runConclusion : null });
      return reply(202);
    }
    if (path === 'GET /repos/acme-sandbox/sample-app/actions/jobs/7/logs') {
      response.writeHead(302, { Location: `${kept}/log` });
      return void response.end();
    }
    if (path === 'GET /repos/acme-sandbox/sample-app/actions/artifacts/5/zip') {
      response.writeHead(302, { Location: `${kept}/zip` });
      return void response.end();
    }
    const runs = /^GET \/repos\/acme-sandbox\/device-lab\/actions\/runs\?branch=([^&]+)/.exec(path);
    if (runs) return reply(200, { workflow_runs: [{ id: 99, display_title: (() => { const inputs = JSON.parse(asked.findLast((a) => a.path.endsWith('/dispatches'))?.body ?? '{}').inputs ?? {}; return `${decodeURIComponent(runs[1])} ${inputs.platform} ${inputs.attempt}`; })() }] });
    if (path === 'GET /repos/acme-sandbox/device-lab/actions/runs/99') return reply(200, { status, conclusion: status === 'completed' ? runConclusion : null });
    if (path === 'GET /repos/acme-sandbox/device-lab/actions/runs/99/jobs') return reply(200, { jobs: [{ id: 7, name: 'android', conclusion: 'success', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Build', conclusion: buildStep }, { name: 'Test', conclusion: buildStep === 'success' ? 'success' : 'skipped' }, { name: 'Run actions/upload-artifact@x', conclusion: 'success' }] }] });
    if (path === 'GET /repos/acme-sandbox/device-lab/actions/jobs/7/logs') {
      response.writeHead(302, { Location: `${kept}/log` });
      return void response.end();
    }
    if (path === 'GET /repos/acme-sandbox/device-lab/actions/runs/99/artifacts') return reply(200, { artifacts: [{ id: 5, name: 'results', expired: false }] });
    if (path === 'GET /repos/acme-sandbox/device-lab/actions/artifacts/5/zip') {
      response.writeHead(302, { Location: `${kept}/zip` });
      return void response.end();
    }
    if (path.startsWith('DELETE /repos/acme-sandbox/device-lab/git/refs/heads/')) {
      spawnSync('git', ['--git-dir', lab, 'update-ref', '-d', `refs/heads/${path.slice('DELETE /repos/acme-sandbox/device-lab/git/refs/heads/'.length)}`]);
      return reply(204);
    }
    return reply(204);
  });
});
await new Promise<void>((done) => github.listen(0, '127.0.0.1', done));
test.after(() => {
  github.close();
  storage.close();
});

// The sandbox organisation's addresses go to the folder above.
const bin = join(dir, 'bin');
mkdirSync(bin);
const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
writeFileSync(join(bin, 'git'), ['#!/bin/sh', `exec "${realGit}" -c "url.${org}/.insteadOf=https://github.com/acme-sandbox/" "$@"`, ''].join('\n'), { mode: 0o755 });
const labKeyFile = join(dir, 'lab.key');
const labKey = Buffer.alloc(32, 7);
writeFileSync(labKeyFile, `${labKey.toString('base64')}\n`, { mode: 0o600 });
const keyFile = join(dir, 'app.pem');
writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
Object.assign(process.env, box.env, {
  PATH: `${bin}:${box.env.PATH}`,
  TREX_GITHUB_APP_ID: '12345',
  TREX_GITHUB_INSTALLATION_ID: '77',
  TREX_GITHUB_KEY_FILE: keyFile,
  TREX_GITHUB_API_URL: `http://127.0.0.1:${(github.address() as AddressInfo).port}`,
  TREX_SANDBOX_ORG: 'acme-sandbox',
  TREX_SANDBOX_INSTALLATION_ID: '88',
  TREX_SANDBOX_LAB_KEY_FILE: labKeyFile,
});
const { loadConfig, PATHS } = await import('../../src/core/config.mts');
const { abandonDeviceRun, encryptRunSecrets, startDeviceRun, startWorkflowRun, waitDeviceRun } = await import('../../src/tasks/devicelab.mts');
const { claimRepo, onlyDispatched } = await import('../../src/tasks/sandbox.mts');
const { attemptLines, attemptsOf, refusalOf } = await import('../../src/tasks/attempts.mts');
const { answer, ask, asksOf } = await import('../../src/tasks/asks.mts');
const { keepLogins, loginsOf } = await import('../../src/tasks/logins.mts');
const { createCipheriv } = await import('node:crypto');
// Sealed as Trex would, without Trex's own refusals: what the lab must refuse by itself.
const sealRaw = (given: Record<string, string>): string => {
  const iv = Buffer.alloc(12, 1);
  const cipher = createCipheriv('aes-256-gcm', labKey, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(given), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
};
const { DATA } = await import('../../src/core/config.mts');
const config = loadConfig();

// Read-only like a bundle's copy, with a file over a megabyte and a link, as real repositories have.
const source = join(dir, 'app');
mkdirSync(join(source, 'assets'), { recursive: true });
writeFileSync(join(source, 'package.json'), '{"name":"app"}\n');
writeFileSync(join(source, 'assets', 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1));
symlinkSync('package.json', join(source, 'linked.json'));
spawnSync('chmod', ['-R', 'a-w', source]);
test.after(() => spawnSync('chmod', ['-R', 'u+w', source]));
const zipOf = (files: Record<string, string>): Buffer => {
  const at = join(dir, `zip-${asked.length}-${Math.random().toString(36).slice(2, 6)}`);
  const script = `import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n${Object.entries(files).map(([name, text]) => `    z.writestr(${JSON.stringify(name)}, ${JSON.stringify(text)})`).join('\n')}\n`;
  spawnSync('python3', ['-I', '-c', script, `${at}.zip`]);
  return readFileSync(`${at}.zip`);
};
// The lab's own tests start a thread's runs again on purpose: each says why, as every repeat must.
const SAID = { lastFailure: 'nothing: a test of the lab itself', thisChange: 'the same recipe, again, for the test' };
const start = (thread: string, platform: 'android' | 'ios' = 'android') => startDeviceRun(config, { thread, actor: 'tester', repo: 'app', source, platform, build: 'npm ci', test: 'npx detox test', reason: SAID });
// Files come back into a folder named under an anchor, as under a run's own /state.
const wait = (thread: string, id: string, outDir: string, budgetMs = 30_000) => {
  mkdirSync(outDir, { recursive: true });
  return waitDeviceRun(config, { thread, actor: 'tester', id, into: { anchor: dir, folder: relative(dir, outDir) }, budgetMs });
};
const finish = async (thread: string, id: string) => {
  status = 'completed';
  return wait(thread, id, join(dir, `out-${id}`));
};
const inLab = (...args: string[]): string => spawnSync('git', ['--git-dir', lab, ...args], { encoding: 'utf8' }).stdout.trim();
const held = join(DATA, 'devicelab', 'running.json');

test('a device run pushes the lab, the repository as git tracks it and the recipe, starts the lab on it, and brings back what it kept', async () => {
  status = 'in_progress';
  results = zipOf({ 'detox/✓ shows its title/test.mp4': 'video', 'detox/✗ fails/testFnFailure.png': 'png', 'detox/✓ shows its title/device.log': 'logcat', 'notes.json': '{}' });
  const before = new Set(readdirSync(tmpdir()));
  const id = await start('aaaa0001');
  assert.match(id, /^aaaa0001-1[0-9a-f]{4}$/);
  const files = inLab('ls-tree', '-r', '--name-only', 'run/aaaa0001').split('\n');
  for (const name of ['.github/workflows/device.yml', 'code/package.json', 'code/assets/big.bin', 'code/linked.json', 'recipe/build.sh', 'recipe/test.sh']) assert.ok(files.includes(name), name);
  assert.equal(inLab('show', 'run/aaaa0001:recipe/test.sh'), '#!/usr/bin/env bash\nset -euo pipefail\nnpx detox test');
  assert.deepEqual(JSON.parse(asked.findLast((a) => a.path.endsWith('/dispatches'))?.body ?? '{}'), { ref: 'run/aaaa0001', inputs: { platform: 'android', attempt: id } });
  assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith('trex-device-') && !before.has(name)), [], 'the read-only copy is cleared away');

  const outDir = join(dir, 'out-1');
  assert.match(await wait('aaaa0001', id, outDir, 0), /is still in_progress after \d+ min\. Call wait_device_test again/);
  status = 'completed';
  const said = await wait('aaaa0001', id, outDir);
  assert.match(said, /ended: success/);
  assert.match(said, /- passed: Build\n- passed: Test\n/, "the lab's own steps, not its set-up");
  assert.match(said, /\| Tests: 5 passed, 6 total/, 'what the run printed, marked as data');
  // Pictures and recordings first, a log kept as text, a kind a report cannot show left out.
  assert.deepEqual(readdirSync(outDir).sort(), ['android-detox-fails-testFnFailure.png', 'android-detox-shows-its-title-device.log.txt', 'android-detox-shows-its-title-test.mp4']);
  // The token goes to GitHub, never to where it keeps files.
  assert.ok(stored.length >= 2 && stored.every((s) => !s.authorised));
  await new Promise((done) => setTimeout(done, 300));
  // The branch stays so the thread's next attempt restores what this one built.
  assert.notEqual(inLab('rev-parse', '--verify', '--quiet', 'run/aaaa0001'), '', "the thread's branch stays between its attempts");
  assert.equal(existsSync(held), false, 'and the next run may start');
  await abandonDeviceRun(config, 'aaaa0001');
  assert.equal(inLab('rev-parse', '--verify', '--quiet', 'run/aaaa0001'), '', "the thread's branch is removed when its run ends");
});

test("what is brought back is only ever created in the test's folder: never through a link the run left there, and not into a folder that is no longer the real one", async () => {
  status = 'in_progress';
  results = zipOf({ 'shot.png': 'from the device' });
  const id = await start('aaaa0002');
  const outDir = join(dir, 'out-planted');
  mkdirSync(outDir);
  const target = join(dir, 'host-file.txt');
  writeFileSync(target, 'the host file\n');
  symlinkSync(target, join(outDir, 'android-shot.png'));
  status = 'completed';
  await wait('aaaa0002', id, outDir);
  assert.equal(readFileSync(target, 'utf8'), 'the host file\n', 'nothing was written through the link');
  assert.equal(readFileSync(join(outDir, 'android-shot-2.png'), 'utf8'), 'from the device', 'kept under a name of its own');

  status = 'in_progress';
  const second = await start('aaaa0003');
  const real = join(dir, 'elsewhere');
  mkdirSync(real);
  const linked = join(dir, 'out-linked');
  symlinkSync(real, linked);
  status = 'completed';
  await assert.rejects(waitDeviceRun(config, { thread: 'aaaa0003', actor: 'tester', id: second, into: { anchor: dir, folder: 'out-linked' }, budgetMs: 30_000 }), /not where it was made/);
  assert.deepEqual(readdirSync(real), []);
});

test('only one device run at a time, three for a thread, and a run that never started counts for nothing', async () => {
  status = 'in_progress';
  results = zipOf({ 'a.txt': 'a' });
  const first = await start('bbbb0001');
  await assert.rejects(start('cccc0001'), /another device run is in progress \(bbbb0001-1/);
  await finish('bbbb0001', first);
  dispatchStatus = 500;
  await assert.rejects(start('bbbb0001'), /did not start \(GitHub answered 500\)/);
  dispatchStatus = 204;
  assert.equal(existsSync(held), false, 'a run that never started gives the place back');
  for (const n of [2, 3]) {
    status = 'in_progress';
    const id = await start('bbbb0001');
    assert.match(id, new RegExp(`^bbbb0001-${n}[0-9a-f]{4}$`), 'the failed start did not use one of the three');
    await finish('bbbb0001', id);
  }
  await assert.rejects(start('bbbb0001'), /this thread has had its 3 device runs/);
  status = 'in_progress';
  const other = await start('dddd0001');
  await assert.rejects(wait('bbbb0001', other, join(dir, 'out-x')), /there is no run dddd0001-1[0-9a-f]{4} in progress for this thread/);
  await finish('dddd0001', other);
});

test('a test run that stops before its device run is done leaves nothing going: the run is cancelled, its branch removed, the place given back', async () => {
  status = 'in_progress';
  const id = await start('gggg0001');
  const before = asked.length;
  await abandonDeviceRun(config, 'gggg0001');
  assert.ok(asked.some((a) => a.path === 'POST /repos/acme-sandbox/device-lab/actions/runs/99/cancel'));
  assert.equal(inLab('rev-parse', '--verify', '--quiet', 'run/gggg0001'), '');
  assert.equal(existsSync(held), false);
  // Recorded as lost so the next attempt is held to the loop; the thread's build caches go with its run.
  assert.equal(attemptsOf('gggg0001').find((each) => each.id === id)?.conclusion, 'lost');
  assert.deepEqual(asked.slice(before).filter((a) => a.path.startsWith('DELETE /repos/acme-sandbox/device-lab/actions/caches/')).map((a) => a.path), ['DELETE /repos/acme-sandbox/device-lab/actions/caches/301', 'DELETE /repos/acme-sandbox/device-lab/actions/caches/302']);
});

test('a place taken and never written is let go after two minutes, and one held past the lab\'s limits is cleared away', async () => {
  mkdirSync(join(DATA, 'devicelab'), { recursive: true });
  writeFileSync(held, '');
  await assert.rejects(start('hhhh0001'), /another device run is just starting/);
  utimesSync(held, new Date(Date.now() - 3 * 60_000), new Date(Date.now() - 3 * 60_000));
  status = 'in_progress';
  const id = await start('hhhh0001');
  // As if its process had died long ago, with its run still on GitHub.
  writeFileSync(held, JSON.stringify({ id, thread: 'hhhh0001', platform: 'android', startedAt: new Date(Date.now() - 90 * 60_000).toISOString(), actionsRun: 99 }));
  asked.length = 0;
  const next = await start('iiii0001');
  assert.ok(asked.some((a) => a.path === 'POST /repos/acme-sandbox/device-lab/actions/runs/99/cancel'), 'the lost run is cancelled');
  assert.equal(inLab('rev-parse', '--verify', '--quiet', `run/${id}`), '', 'and its branch removed');
  await finish('iiii0001', next);
});

test('what a run kept is unpacked in a folder of its own: a name that climbs out of it is not written there', async () => {
  status = 'in_progress';
  results = zipOf({ '../../../escaped.txt': 'out', 'ok.txt': 'in' });
  const id = await start('eeee0001');
  status = 'completed';
  const outDir = join(dir, 'out-e');
  await wait('eeee0001', id, outDir);
  assert.equal(existsSync(join(dir, 'escaped.txt')), false);
  assert.ok(readdirSync(outDir).includes('android-ok.txt'));
});

// The lab's own scripts from device.yml, run as GitHub would, so Trex and the lab cannot drift apart.
const workflow = readFileSync(join(ROOT, 'lab', 'device-lab', '.github', 'workflows', 'device.yml'), 'utf8');
const opener = join(ROOT, 'lab', 'device-lab', '.github', 'open-secrets.mjs');
const scrubbers = [...workflow.matchAll(/- name: Keep the run's secrets out of what is kept\n[\s\S]*?run: \|\n([\s\S]*?)(?=\n {6}- uses: actions\/upload-artifact)/g)].map((m) => m[1].replace(/^ {10}/gm, ''));
const scrubber = scrubbers[0] ?? '';

test("a run's secrets travel to the lab encrypted with its key, and only the lab's own step opens them, hidden from its logs", async () => {
  status = 'in_progress';
  const id = await startDeviceRun(config, { thread: 'jjjj0001', actor: 'tester', repo: 'app', source, platform: 'android', build: 'npm ci', test: 'npm test', secrets: { API_TOKEN: 'tok-live-123456' } });
  const sent = JSON.parse(asked.findLast((a) => a.path.endsWith('/dispatches'))?.body ?? '{}').inputs;
  assert.equal(typeof sent.secrets, 'string');
  assert.doesNotMatch(JSON.stringify(asked) + inLab('log', '-p', `run/${id}`), /tok-live-123456/, 'never sent or pushed as it is');
  // Opened right after checkout, before any of the run's code could be waiting to catch the lab's key.
  for (const job of workflow.split(/\n {2}(?=android:|ios:)/).slice(1)) {
    const steps = [...job.matchAll(/^ {6}- (?:name: (.+)|uses: ([^@\s]+))/gm)].map((m) => m[1] ?? m[2]);
    assert.equal(steps[steps.indexOf('actions/checkout') + 1], "Open the run's secrets", job.slice(0, 20));
    assert.ok(steps.indexOf("Open the run's secrets") < steps.indexOf('Build'));
  }
  const githubEnv = join(dir, 'github-env');
  writeFileSync(githubEnv, '');
  const open = (secrets: string, key = labKey, extra: Record<string, string> = {}) => spawnSync(process.execPath, [opener], { encoding: 'utf8', env: { PATH: process.env.PATH, LAB_KEY: key.toString('base64'), RUN_SECRETS: secrets, GITHUB_ENV: githubEnv, ...extra } });
  const opened = open(sent.secrets);
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, /^::add-mask::tok-live-123456$/m, 'hidden from the logs before it is used');
  assert.match(readFileSync(githubEnv, 'utf8'), /^API_TOKEN<<END_[0-9a-f]+\ntok-live-123456\nEND_[0-9a-f]+\nRUN_SECRET_NAMES=API_TOKEN\n$/);
  const wrongKey = open(sent.secrets, Buffer.alloc(32, 9));
  assert.notEqual(wrongKey.status, 0, 'without the lab key nothing opens');
  // Escape-looking values are masked as written; runner or loader names are refused by the lab itself.
  writeFileSync(githubEnv, '');
  assert.match(open(encryptRunSecrets(labKey, { API_KEY: 'a%0Ab-123456' })).stdout, /^::add-mask::a%250Ab-123456$/m);
  for (const name of ['PATH', 'LD_PRELOAD', 'JAVA_HOME']) assert.notEqual(open(sealRaw({ [name]: 'x-123456' })).status, 0, name);
  assert.notEqual(open(sealRaw({ MINE: 'x-123456' }), labKey, { MINE: 'already set' }).status, 0, 'a name the runner already has');
  await finish('jjjj0001', id);

  // And a kept file that holds one of them is removed before the results are kept.
  const at = join(dir, 'scrub');
  mkdirSync(join(at, 'results'), { recursive: true });
  writeFileSync(join(at, 'results', 'report.txt'), 'all passed\n');
  writeFileSync(join(at, 'results', 'env.txt'), 'API_TOKEN=tok-live-123456\n');
  const scrubbed = spawnSync('bash', ['-c', scrubber], { cwd: at, encoding: 'utf8', env: { PATH: process.env.PATH, RUN_SECRET_NAMES: 'API_TOKEN', API_TOKEN: 'tok-live-123456' } });
  assert.equal(scrubbed.status, 0, scrubbed.stderr);
  // Text keeps everything but the secret, so an output stays readable; anything else goes whole.
  assert.equal(scrubbers.length, 2);
  assert.equal(scrubbers[0], scrubbers[1], 'the Android and iOS jobs scrub the same way');
  const scrub = (secrets: Record<string, string>) => spawnSync('bash', ['-c', scrubber], { cwd: at, encoding: 'utf8', env: { PATH: process.env.PATH, RUN_SECRET_NAMES: Object.keys(secrets).join(' '), ...secrets } });
  writeFileSync(join(at, 'results', 'shot.png'), Buffer.concat([Buffer.from([0x89, 0, 0, 0]), Buffer.from('tok-live-123456')]));
  assert.equal(scrub({ API_TOKEN: 'tok-live-123456' }).status, 0);
  assert.deepEqual(readdirSync(join(at, 'results')).sort(), ['env.txt', 'report.txt']);
  assert.equal(readFileSync(join(at, 'results', 'env.txt'), 'utf8'), 'API_TOKEN=[secret removed]\n');
  // One secret inside another leaves nothing of either behind.
  writeFileSync(join(at, 'results', 'out.txt'), 'a=tok-abcdefgh b=tok-abcdefgh-123456\n');
  assert.equal(scrub({ SHORT: 'tok-abcdefgh', LONG: 'tok-abcdefgh-123456' }).status, 0);
  assert.equal(readFileSync(join(at, 'results', 'out.txt'), 'utf8'), 'a=[secret removed] b=[secret removed]\n');
  // A file the scrub cannot change is removed; one it cannot remove either stops the results being kept.
  mkdirSync(join(at, 'results', 'locked'));
  writeFileSync(join(at, 'results', 'locked', 'log.txt'), 'tok-live-123456\n');
  chmodSync(join(at, 'results', 'locked'), 0o555);
  const stuck = scrub({ API_TOKEN: 'tok-live-123456' });
  chmodSync(join(at, 'results', 'locked'), 0o755);
  assert.notEqual(stuck.status, 0, stuck.stdout);
  assert.match(stuck.stdout, /a secret could not be taken out of the results, so none are kept/);
  assert.match(workflow, /if: always\(\) && steps\.scrub\.outcome == 'success'/, 'and then the results are not uploaded');
});

test("a secret under a name the lab or GitHub uses, or with no lab key to pass it, stops the run before anything is pushed", async () => {
  assert.throws(() => encryptRunSecrets(labKey, { TOKEN: 'short' }), /must be one line of 8 to/);
  for (const name of ['GITHUB_TOKEN', 'lower', 'LD_PRELOAD', 'JAVA_HOME', 'GRADLE_OPTS', 'SHELLOPTS', 'TMPDIR', 'XCODE_VERSION']) assert.throws(() => encryptRunSecrets(labKey, { [name]: 'value-123' }), /cannot be the name of a run's secret/, name);
  assert.throws(() => encryptRunSecrets(labKey, { TOKEN: 'two-lines\nof-secret' }), /must be one line/);
  assert.throws(() => encryptRunSecrets(labKey, Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`K${n}`, 'value-123']))), /at most 10 secrets/);
  assert.throws(() => encryptRunSecrets(labKey, Object.fromEntries(Array.from({ length: 4 }, (_, n) => [`K${n}`, 'v'.repeat(4000)]))), /too large/);
  const pushes = inLab('for-each-ref', '--format=%(refname)', 'refs/heads/run/');
  process.env.TREX_SANDBOX_LAB_KEY_FILE = join(dir, 'no-lab.key');
  await assert.rejects(startDeviceRun(loadConfig(), { thread: 'kkkk0001', actor: 'tester', repo: 'app', source, platform: 'android', build: 'b', test: 't', secrets: { TOKEN: 'x-12345678' } }), /the device lab has no key yet/);
  process.env.TREX_SANDBOX_LAB_KEY_FILE = labKeyFile;
  chmodSync(labKeyFile, 0o644);
  await assert.rejects(startDeviceRun(loadConfig(), { thread: 'kkkk0001', actor: 'tester', repo: 'app', source, platform: 'android', build: 'b', test: 't', secrets: { TOKEN: 'x-12345678' } }), /lab\.key is readable by other users/);
  chmodSync(labKeyFile, 0o600);
  assert.equal(inLab('for-each-ref', '--format=%(refname)', 'refs/heads/run/'), pushes);
  assert.equal(existsSync(held), false);
});

test('a token given in a message is taken out of it like a password, kept apart from passwords, and not taken from a setting', () => {
  const kept = keepLogins('a1b2c3d4', 'run the suite, token: `tok-from-slack-99`, password: `pass-for-login-1`');
  assert.equal(kept.text, 'run the suite, token: [token kept by Trex; to pass it to a device run, give TREX_TOKEN], password: [password kept by Trex; to enter it, type TREX_PASSWORD_2]');
  const logins = loginsOf('a1b2c3d4');
  assert.deepEqual([logins.names, logins.tokens], [['TREX_PASSWORD_2'], { TREX_TOKEN: 'tok-from-slack-99' }], 'the browser types passwords, a device run is given tokens');
  assert.doesNotMatch(readFileSync(logins.file as string, 'utf8'), /tok-from-slack-99/, 'a token never reaches the browser');
  // A key in an issued shape is taken even unmarked, and the address given with it is the only one it goes to.
  const bare = keepLogins('a1b2c3d4', `which runs failed? Our dashboard: https://mcp.staging.example.com token: glpat-${'b4'.repeat(12)}`);
  assert.doesNotMatch(bare.text, /glpat-/);
  assert.match(bare.text, /\[token kept by Trex; to pass it to a device run, give TREX_TOKEN_3\]/);
  assert.equal(loginsOf('a1b2c3d4').origins.TREX_TOKEN_3, 'https://mcp.staging.example.com');
  assert.doesNotMatch(keepLogins('a1b2c3d4', `try mine sk_live_${'Q7'.repeat(14)}`).text, /sk_live_/, "GitLab's personal tokens too");
  for (const setting of ['github-token: "abc-1234567"', 'cache.token: "xyz-7654321"', 'github-token: "${{ secrets.GITHUB_TOKEN }}"', 'access_token = \'placeholder-x1\'', 'token: "<your token here>"']) assert.equal(keepLogins('a1b2c3d4', setting).text, setting, setting);
});

test("each script's output comes back first, however many pictures a run keeps, and a long one keeps its end", async () => {
  status = 'in_progress';
  // Built by Python itself: an output this long does not fit on a command line.
  const at = join(dir, 'long-output.zip');
  spawnSync('python3', ['-I', '-c', "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n    z.writestr('build-output.txt', 'built\\n')\n    z.writestr('test-output.txt', 'x' * (6 * 1024 * 1024) + '\\nTests: 5 passed\\n')\n    for n in range(20): z.writestr(f'shots/s{n}.png', 'png')\n", at]);
  results = readFileSync(at);
  const id = await start('nnnn0001');
  status = 'completed';
  const outDir = join(dir, 'out-n');
  await wait('nnnn0001', id, outDir);
  const files = readdirSync(outDir);
  assert.ok(files.includes('android-build-output.txt') && files.includes('android-test-output.txt'), files.join());
  const output = readFileSync(join(outDir, 'android-test-output.txt'), 'utf8');
  assert.match(output, /^\[the start of this output is left out\]\n/);
  assert.match(output, /Tests: 5 passed\n$/);
});

test("what the run is told it printed is the deciding script's own output, not the lab's plumbing after it", async () => {
  status = 'in_progress';
  results = zipOf({ 'build-output.txt': 'compiled fine\nbuild error: libreactnative.so for x86_64 missing\n', 'test-output.txt': 'FAIL launches the app\nTests: 1 failed, 4 passed\n' });
  const id = await start('pppp0001');
  status = 'completed';
  // The run's container can write this folder, so the output is read from the unpacked copy, not a planted link.
  const outDir = join(dir, 'out-p1');
  mkdirSync(outDir, { recursive: true });
  symlinkSync(labKeyFile, join(outDir, 'android-test-output.txt'));
  const said = await wait('pppp0001', id, outDir);
  assert.match(said, /\| Tests: 1 failed, 4 passed/);
  assert.doesNotMatch(said, new RegExp(labKey.toString('base64').slice(0, 20).replace(/[+/]/g, '\\$&')), 'nothing behind the link reaches the run');
  assert.doesNotMatch(said, /Tests: 5 passed, 6 total/, "the job's log, which ends in the lab's own steps, is not what it is told");
  buildStep = 'failure';
  status = 'in_progress';
  const second = await start('pppp0001');
  status = 'completed';
  const built = await wait('pppp0001', second, join(dir, 'out-p2'));
  buildStep = 'success';
  assert.match(built, /\| build error: libreactnative\.so for x86_64 missing/, 'when the build failed, its own output');
});

test('a run chooses its device, and one the lab could not give is refused before anything is pushed', async () => {
  status = 'in_progress';
  const id = await startDeviceRun(config, { thread: 'mmmm0001', actor: 'tester', repo: 'app', source, platform: 'ios', build: 'b', test: 't', device: { xcode: '26.2', iosDevice: 'iPhone 17' } });
  const chosen = JSON.parse(asked.findLast((a) => a.path.endsWith('/dispatches'))?.body ?? '{}').inputs;
  assert.deepEqual({ ...chosen, attempt: undefined }, { platform: 'ios', attempt: undefined, xcode: '26.2', ios_device: 'iPhone 17' });
  await finish('mmmm0001', id);
  const pushes = inLab('for-each-ref', '--format=%(refname)', 'refs/heads/run/');
  const refused: Array<[{ androidApi?: unknown; xcode?: unknown; iosDevice?: unknown }, 'android' | 'ios', RegExp]> = [
    [{ androidApi: 28 }, 'android', /android_api must be 29 to 35/],
    [{ xcode: '26.2' }, 'android', /are for an iOS run/],
    [{ androidApi: 34 }, 'ios', /is for an Android run/],
    [{ xcode: '26; rm -rf /' }, 'ios', /xcode must be a version/],
    [{ iosDevice: 'iPhone"$(id)"' }, 'ios', /ios_device must be a simulator model/],
    [{ xcode: 26.2 }, 'ios', /xcode must be a version/],
    [{ androidApi: '34' }, 'android', /android_api must be 29 to 35/],
  ];
  for (const [device, platform, why] of refused) await assert.rejects(startDeviceRun(config, { thread: 'mmmm0002', actor: 'tester', repo: 'app', source, platform, build: 'b', test: 't', device }), why);
  assert.equal(inLab('for-each-ref', '--format=%(refname)', 'refs/heads/run/'), pushes);
  assert.equal(existsSync(held), false);
});

test('a workflow in a sandbox repository a run built is started, waited on and brought back like a device run, sharing its one place', async () => {
  status = 'in_progress';
  results = zipOf({ 'report.txt': 'all 12 passed\n', 'shot.png': 'png' });
  // A device run going first holds the one place: a workflow waits its turn and does not take it over.
  const device = await start('qqqq0009');
  await assert.rejects(startWorkflowRun(config, { thread: 'qqqq0001', actor: 'tester', repo: 'sample-app', workflow: 'test.yml', ref: 'main' }), /another device run is in progress \(qqqq0009-1/);
  assert.match(readFileSync(held, 'utf8'), /qqqq0009-1/, "the device run's place is still its own");
  await finish('qqqq0009', device);
  status = 'in_progress';
  asked.length = 0;
  const id = await startWorkflowRun(config, { thread: 'qqqq0001', actor: 'tester', repo: 'sample-app', workflow: 'test.yml', ref: 'main', inputs: { suite: 'smoke' } });
  assert.match(id, /^qqqq0001-w1[0-9a-f]{4}$/);
  assert.deepEqual(JSON.parse(asked.find((a) => a.path.endsWith('/workflows/test.yml/dispatches'))?.body ?? '{}'), { ref: 'main', inputs: { suite: 'smoke' } });
  // While it runs, nothing else does, a device run included.
  await assert.rejects(start('qqqq0002'), /another device run is in progress \(qqqq0001-w1/);
  status = 'completed';
  const said = await wait('qqqq0001', id, join(dir, 'out-w'));
  assert.match(said, /^Workflow run qqqq0001-w1[0-9a-f]{4} \(test\.yml\) ended: success/);
  assert.deepEqual(readdirSync(join(dir, 'out-w')).sort(), ['test-report.txt', 'test-shot.png']);
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(asked.filter((a) => a.path.includes('/git/refs/') && (a.path.includes('/sample-app/') || a.path.includes(id))).map((a) => a.path), [], "the repository's branch is its own: nothing is removed");
  for (const [workflow, ref, inputs, why] of [['device.yml', 'main', {}, /device lab is run with start_device_test/], ['run.sh', 'main', {}, /must be the file name of a workflow/], ['test.yml', '../main', {}, /must be a branch name/], ['test.yml', 'main', { n: 3 }, /text values/]] as const) {
    await assert.rejects(startWorkflowRun(config, { thread: 'qqqq0003', actor: 'tester', repo: workflow === 'device.yml' ? 'device-lab' : 'sample-app', workflow, ref, inputs }), why);
  }
});

test('after a failed attempt the next must say what failed and what it changes, and the same attempt again is refused, before any machine time is spent', async () => {
  const thread = 'kkkk0001';
  results = zipOf({ 'report.txt': 'ran\n' });
  const dispatches = (): number => asked.filter((a) => a.path.endsWith('/dispatches')).length;
  status = 'in_progress';
  runConclusion = 'failure';
  const first = await startDeviceRun(config, { thread, actor: 'tester', repo: 'app', source, platform: 'android', build: 'npm ci', test: 'npx detox test' });
  await finish(thread, first);
  runConclusion = 'success';
  const before = dispatches();
  await assert.rejects(start(thread), /same as attempt kkkk0001-1[0-9a-f]{4} \(android, device lab\), which ended in failure/);
  const spaced = startDeviceRun(config, { thread, actor: 'tester', repo: 'app', source, platform: 'android', build: 'npm ci ', test: 'npx  detox test', reason: { lastFailure: 'the same failure as before', thisChange: 'only spacing, which is no change' } });
  await assert.rejects(spaced, /same as attempt/, 'a space added is not a change');
  // A new request in the thread is a run of its own, with a loop of its own.
  assert.equal(refusalOf(thread, 'something-new', {}, new Date(Date.now() + 1000).toISOString()), undefined);
  const changed = (reason?: { lastFailure?: string; thisChange?: string }) => startDeviceRun(config, { thread, actor: 'tester', repo: 'app', source, platform: 'android', build: 'npm ci', test: 'npx detox test --retries 1', reason });
  await assert.rejects(changed(), /give last_failure \(what it showed that needs another attempt, quoting the line\) and this_change/);
  await assert.rejects(changed({ lastFailure: 'it failed', thisChange: 'retry' }), /give last_failure/, 'a word or two is not a reason');
  assert.equal(dispatches(), before, 'nothing refused reached GitHub');
  status = 'in_progress';
  const second = await changed({ lastFailure: "couldn't find DSO to load: libreactnative.so", thisChange: 'builds for x86_64 so the emulator finds the library' });
  assert.deepEqual(attemptLines(thread), ['Attempt 1 (android, device lab): first try → failure', 'Attempt 2 (android, device lab): builds for x86_64 so the emulator finds the library → running']);
  await finish(thread, second);
  assert.match(attemptLines(thread)[1], /→ passed$/);
  // After a pass a repeat still needs a reason: GitHub's "success" is only what the run's script decided.
  assert.match(refusalOf(thread, 'another', {}) ?? '', /ended in success\. Before another, read its output/);
  assert.equal(refusalOf(thread, 'another', { lastFailure: 'Tests: 7 failed, 1 skipped, 8 total', thisChange: 'builds for x86_64 this time' }), undefined);
  assert.equal(refusalOf(thread, attemptsOf(thread)[0].fingerprint, { lastFailure: 'Tests: 7 failed, 1 skipped, 8 total', thisChange: 'builds for x86_64 this time' }), undefined, 'a failure before a success is not held against an attempt');
  // Both attempts are commits on the thread's one branch, the second on top of the first: never forced.
  assert.equal(inLab('rev-list', '--count', `main..run/${thread}`), '2');

  // A workflow is the same attempt on the same commit with the same inputs; a new commit is not.
  const flow = (reason?: { lastFailure?: string; thisChange?: string }) => startWorkflowRun(config, { thread: 'kkkk0002', actor: 'tester', repo: 'sample-app', workflow: 'test.yml', ref: 'main', reason });
  status = 'in_progress';
  runConclusion = 'failure';
  const tried = await flow();
  await finish('kkkk0002', tried);
  runConclusion = 'success';
  await assert.rejects(flow({ lastFailure: 'the suite failed at the first test', thisChange: 'nothing really, trying again' }), /same as attempt kkkk0002-w1/);
  sampleHead = 'b'.repeat(40);
  await assert.rejects(flow(), /give last_failure/);
  status = 'in_progress';
  const again = await flow({ lastFailure: 'Run the suite: failure (the app never started)', thisChange: 'waits for Metro before the suite starts' });
  await finish('kkkk0002', again);
  sampleHead = 'a'.repeat(40);
});

test('a workflow in a repository a run built may only start when Trex starts it', () => {
  assert.equal(onlyDispatched('on: workflow_dispatch\njobs: {}\n'), true);
  assert.equal(onlyDispatched('on: [workflow_dispatch]\n'), true);
  assert.equal(onlyDispatched('on:\n  workflow_dispatch:\n    inputs: {}\n'), true);
  assert.equal(onlyDispatched('on: workflow_dispatch\npermissions:\n  actions: read\n  contents: read\n'), true);
  for (const text of ['on: push\n', 'on: [workflow_dispatch, push]\n', 'on:\n  workflow_dispatch:\n  schedule:\n    - cron: "*/5 * * * *"\n', 'on:\n  workflow_run:\n', 'jobs: {}\n', ': not yaml [', 'true: workflow_dispatch\n', 'on: workflow_dispatch\npermissions: write-all\n', 'on: workflow_dispatch\npermissions:\n  actions: write\n', 'on: workflow_dispatch\njobs:\n  a:\n    permissions:\n      actions: write\n']) {
    assert.equal(onlyDispatched(text), false, text);
  }
});

test('the device tools are offered only to a run given a folder for what a device run keeps', () => {
  const first = spawnSync(process.execPath, [join(ROOT, 'src', 'cli', 'trex.mts'), 'run', 'a first question'], { encoding: 'utf8', env: { ...process.env }, timeout: 30_000 });
  const bundle = first.stderr.match(/bundle=([0-9a-f]+)/)?.[1] as string;
  assert.ok(bundle, first.stderr);
  const list = (extra: string[]): string[] => {
    const answered = spawnSync(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, ...extra], { input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`, encoding: 'utf8', env: { ...process.env }, timeout: 20_000 });
    return (JSON.parse(answered.stdout.split('\n')[0]).result?.tools ?? []).map((tool: { name: string }) => tool.name);
  };
  assert.equal(list([]).filter((name) => name.includes('device')).length, 0, 'a question or a task: none');
  // Connecting to a tool server is offered to any run that knows its thread, and to none that does not.
  assert.deepEqual(list(['--thread', 'ffff0001']).filter((name) => /connect/.test(name)), ['connect_tool_server', 'call_connected_tool']);
  assert.equal(list([]).filter((name) => /connect/.test(name)).length, 0);
  const connecting = (args: Record<string, unknown>): string => {
    const asked = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'connect_tool_server', arguments: args } };
    const answered = spawnSync(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, '--thread', 'ffff0001'], { input: `${JSON.stringify(asked)}\n`, encoding: 'utf8', env: { ...process.env }, timeout: 20_000 });
    return JSON.parse(answered.stdout.split('\n')[0]).result.content[0].text;
  };
  const unknownToken = connecting({ address: 'https://mcp.example.com/', token: 'tok_live_rawvalue_99' });
  assert.match(unknownToken, /no token is kept in this thread under the name given/);
  assert.doesNotMatch(unknownToken, /tok_live_rawvalue_99/);
  assert.match(connecting({ address: 'http://mcp.example.com/' }), /only an https address/);
  assert.match(connecting({ address: 'https://169.254.169.254/' }), /not on the public internet/);
  // Sandbox tools need the run's own /state, and take no path that climbs out or passes through a link.
  const stateRoot = join(dir, 'state-ffff0001');
  const sandbox = join(stateRoot, 'sandbox');
  mkdirSync(join(sandbox, 'app'), { recursive: true });
  writeFileSync(join(sandbox, 'app', 'a.txt'), 'x');
  symlinkSync(dir, join(sandbox, 'outside'));
  mkdirSync(join(dir, 'elsewhere', 'inner'), { recursive: true });
  symlinkSync(join(dir, 'elsewhere'), join(sandbox, 'via'));
  assert.deepEqual(list(['--thread', 'ffff0001', '--state-root', stateRoot]).filter((name) => /sandbox|trex_change/.test(name)), ['make_sandbox_repo', 'update_sandbox_repo', 'run_sandbox_workflow', 'wait_sandbox_workflow', 'propose_trex_change']);
  assert.equal(list(['--thread', 'ffff0001']).filter((name) => /sandbox/.test(name)).length, 0);
  const building = (tool: string, args: Record<string, unknown>, thread = 'ffff0001', root = stateRoot): string => {
    const asked = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: tool, arguments: args } };
    const answered = spawnSync(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, '--thread', thread, '--state-root', root], { input: `${JSON.stringify(asked)}\n`, encoding: 'utf8', env: { ...process.env }, timeout: 20_000 });
    if (!answered.stdout) throw new Error(`no answer: ${answered.stderr}`);
    return JSON.parse(answered.stdout.split('\n')[0]).result.content[0].text;
  };
  assert.match(building('make_sandbox_repo', { name: 'my-app-1', folder: '../app' }), /not a plain path inside the run's folder/);
  assert.match(building('make_sandbox_repo', { name: 'my-app-2', folder: 'outside' }), /a link is not taken/);
  assert.match(building('make_sandbox_repo', { name: 'my-app-3', folder: 'via/inner' }), /'via' is not a folder there \(a link is not taken\)/, 'nor a link part of the way');
  const swapped = join(dir, 'state-ffff0002');
  mkdirSync(swapped);
  symlinkSync(join(dir, 'elsewhere'), join(swapped, 'sandbox'));
  assert.match(building('make_sandbox_repo', { name: 'my-app-4', folder: 'inner' }, 'ffff0002', swapped), /'sandbox' is not a folder there \(a link is not taken\)/, 'nor the sandbox folder itself');
  assert.match(building('update_sandbox_repo', { name: 'device-lab', folder: 'app' }), /the device lab is kept by Trex itself/);
  // A repository is the thread's that made it: another thread can neither change it nor run it.
  claimRepo('theirs', 'ffff0001');
  assert.match(building('run_sandbox_workflow', { repo: 'theirs', workflow: 'test.yml', ref: 'main' }, 'ffff0003'), /theirs is not a repository this thread made/);
  assert.match(building('update_sandbox_repo', { name: 'theirs', folder: 'app' }, 'ffff0003'), /theirs is not a repository this thread made/);
  assert.match(building('make_sandbox_repo', { name: 'theirs', folder: 'app' }, 'ffff0003'), /theirs belongs to another thread/);
  // A refused attempt uses up nothing: the name is free again for another thread.
  assert.doesNotMatch(building('make_sandbox_repo', { name: 'my-app-2', folder: '../no' }, 'ffff0005'), /belongs to another thread/);
  for (const n of [1, 2, 3, 4, 5]) claimRepo(`own-${n}`, 'ffff0004');
  assert.match(building('make_sandbox_repo', { name: 'own-6', folder: 'app' }, 'ffff0004'), /this thread has made its 5 repositories/);
  assert.deepEqual(list(['--device-out', join(dir, 'out-t'), '--thread', 'ffff0001']).filter((name) => name.includes('device')), ['start_device_test', 'wait_device_test']);
  // A branch is tested as the thread has it pinned: one it does not have is refused before GitHub is asked.
  asked.length = 0;
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'start_device_test', arguments: { repo: 'repo', branch: 'no-such-branch', platform: 'android', build: 'true', test: 'true' } } };
  const answered = spawnSync(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, '--device-out', join(dir, 'out-t'), '--thread', 'ffff0001'], { input: `${JSON.stringify(call)}\n`, encoding: 'utf8', env: { ...process.env }, timeout: 20_000 });
  assert.match(JSON.parse(answered.stdout.split('\n')[0]).result.content[0].text, /repo has no branch "no-such-branch"/);
  assert.equal(asked.length, 0);
  const unknown = { ...call, params: { ...call.params, arguments: { repo: 'repo', platform: 'android', build: 'true', test: 'true', secrets: { API_TOKEN: 'tok_live_rawvalue_99' } } } };
  const refused = spawnSync(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, '--device-out', join(dir, 'out-t'), '--thread', 'ffff0001'], { input: `${JSON.stringify(unknown)}\n`, encoding: 'utf8', env: { ...process.env }, timeout: 20_000 });
  const refusal = JSON.parse(refused.stdout.split('\n')[0]).result.content[0].text;
  assert.match(refusal, /no token is kept in this thread under the name given for API_TOKEN/);
  assert.doesNotMatch(refusal, /tok_live_rawvalue_99/, 'what the run passed is not repeated: it may be a key that reached it unkept');
  assert.equal(asked.length, 0);
});

const list = (bundle: string, extra: string[]): string[] => {
  const answered = spawnSync(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, ...extra], { input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`, encoding: 'utf8', env: { ...process.env }, timeout: 20_000 });
  return (JSON.parse(answered.stdout.split('\n')[0]).result?.tools ?? []).map((tool: { name: string }) => tool.name);
};

// One tool program kept open across calls, as a run has it: answers are read by id.
function toolProgram(bundle: string, extra: string[]) {
  const child = spawn(process.execPath, [join(ROOT, 'src', 'mcp', 'branches.mts'), '--bundle', bundle, ...extra], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const answers = new Map<number, string>();
  const waiting = new Map<number, (text: string) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const got = JSON.parse(line) as { id: number; result: { content?: Array<{ text: string }>; tools?: Array<{ name: string }> } };
    const text = got.result.tools ? got.result.tools.map((tool) => tool.name).join(',') : (got.result.content?.[0]?.text ?? '');
    const done = waiting.get(got.id);
    if (done) done(text);
    else answers.set(got.id, text);
  });
  let next = 100;
  return {
    call: (method: string, params: Record<string, unknown> = {}): Promise<string> => {
      next += 1;
      const id = next;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return new Promise((done) => (answers.has(id) ? done(answers.get(id) as string) : waiting.set(id, done)));
    },
    end: (): Promise<void> => new Promise((done) => { child.on('exit', () => done()); child.stdin.end(); }),
  };
}

test('every run that works gets the device lab and its branches, and a question asked in the thread is read back by the run while it works', async () => {
  const first = spawnSync(process.execPath, [join(ROOT, 'src', 'cli', 'trex.mts'), 'run', 'a first question'], { encoding: 'utf8', env: { ...process.env }, timeout: 30_000 });
  const bundle = first.stderr.match(/bundle=([0-9a-f]+)/)?.[1] as string;
  assert.ok(bundle, first.stderr);
  const thread = 'abab0001';
  const stateRoot = join(dir, `state-${thread}`);
  mkdirSync(join(stateRoot, 'sandbox'), { recursive: true });
  // A question an earlier run asked and never closed (it was killed) is not this run's to wait for.
  ask(thread, 'From an earlier run?');
  // A task's run, with no test folder: the device lab all the same, and branches copied to its sandbox.
  const task = toolProgram(bundle, ['--thread', thread, '--state-root', stateRoot, '--branches-in-sandbox']);
  try {
    const tools = (await task.call('tools/list')).split(',');
    assert.equal(asksOf(thread)[0].closed, true, "the earlier run's question is closed when this one starts");
    for (const name of ['start_device_test', 'wait_device_test', 'open_branch', 'ask_in_thread', 'wait_for_reply']) assert.ok(tools.includes(name), name);
    // A question run, on this machine with a fixed list of tools, is never offered them: it would stop.
    assert.equal(list(bundle, ['--thread', thread]).filter((name) => /ask_in_thread|wait_for_reply|device/.test(name)).length, 0);
    // A question file that cannot be read never stops the thread.
    mkdirSync(join(PATHS.bridge, thread, 'asks'), { recursive: true });
    writeFileSync(join(PATHS.bridge, thread, 'asks', '9.json'), '');
    const opened = await task.call('tools/call', { name: 'open_branch', arguments: { repo: 'repo', branch: 'main' } });
    const copy = /in \/state\/sandbox\/branches\/(repo@main-[0-9a-f]{12})\//.exec(opened)?.[1];
    assert.ok(copy, opened);
    assert.equal(readFileSync(join(stateRoot, 'sandbox', 'branches', copy, 'README.md'), 'utf8'), 'sample repo\n');
    assert.deepEqual(readdirSync(join(stateRoot, 'sandbox', 'branches')), [copy], 'nothing half-built is left beside it');

    // A question goes to the thread without a kept token's value; three a run; the answer is read back.
    keepLogins(thread, 'token: `tok-kept-in-thread-1`');
    assert.match(await task.call('tools/call', { name: 'ask_in_thread', arguments: { question: 'Is tok-kept-in-thread-1 the staging key?' } }), /Asked in the thread \(question 2\)/);
    assert.doesNotMatch(asksOf(thread)[1].question, /tok-kept-in-thread-1/);
    await task.call('tools/call', { name: 'ask_in_thread', arguments: { question: 'Which project?' } });
    await task.call('tools/call', { name: 'ask_in_thread', arguments: { question: 'Android or iOS?' } });
    assert.match(await task.call('tools/call', { name: 'ask_in_thread', arguments: { question: 'One more?' } }), /asked its 3 questions/);
    answer(thread, 3, 'slack:UASHA', 'the staging one');
    assert.equal(await task.call('tools/call', { name: 'wait_for_reply', arguments: { id: 3 } }), 'Your teammate replied to question 3:\nthe staging one');
  } finally {
    await task.end();
  }
  // Once the run has ended its questions are closed: a reply after that is a request of its own.
  assert.ok(asksOf(thread).every((each) => each.closed));

  // The copy is never written through a link the run put where the branches go.
  const other = join(dir, 'state-abab0002');
  mkdirSync(join(other, 'sandbox'), { recursive: true });
  mkdirSync(join(dir, 'elsewhere'), { recursive: true });
  symlinkSync(join(dir, 'elsewhere'), join(other, 'sandbox', 'branches'));
  const linked = toolProgram(bundle, ['--thread', 'abab0002', '--state-root', other, '--branches-in-sandbox']);
  try {
    assert.match(await linked.call('tools/call', { name: 'open_branch', arguments: { repo: 'repo', branch: 'main' } }), /could not be put in \/state\/sandbox\/branches\/: 'branches' is not a folder there/);
  } finally {
    await linked.end();
  }
  assert.deepEqual(readdirSync(join(dir, 'elsewhere')).filter((name) => name.includes('repo@')), []);
});

test("a run is never let ask for what Trex already holds for it, and is told plainly when a password given now cannot reach its browser", async () => {
  const first = spawnSync(process.execPath, [join(ROOT, 'src', 'cli', 'trex.mts'), 'run', 'a first question'], { encoding: 'utf8', env: { ...process.env }, timeout: 30_000 });
  const bundle = first.stderr.match(/bundle=([0-9a-f]+)/)?.[1] as string;
  assert.ok(bundle, first.stderr);
  const thread = 'acac0001';
  const stateRoot = join(dir, `state-${thread}`);
  mkdirSync(join(stateRoot, 'sandbox'), { recursive: true });
  mkdirSync(join(stateRoot, 'out', 'run-1'), { recursive: true });
  keepLogins(thread, 'password: `Pw-at-start-123`');
  keepLogins(thread, 'Dashboard: https://stg.example.com token: `tok-held-1234567`');
  // A test run: its browser was given the thread's passwords as it started.
  const run = toolProgram(bundle, ['--thread', thread, '--state-root', stateRoot, '--device-out', join(stateRoot, 'out', 'run-1')]);
  const asking = (args: Record<string, unknown>) => run.call('tools/call', { name: 'ask_in_thread', arguments: args });
  try {
    assert.match(await asking({ question: 'What is the staging login password?' }), /^Not asked: your browser already has TREX_PASSWORD\. Type that name in the password field/);
    assert.match(await asking({ question: 'Please send the token for stg.example.com again' }), /^Not asked: Trex already keeps TREX_TOKEN_2 \(for https:\/\/stg\.example\.com\) for this thread/);
    // A token kept with no address covers any question naming no server; a file name is not a server.
    keepLogins(thread, 'token: `tok-no-origin-1234`');
    assert.match(await asking({ question: 'Could you resend the token that goes in config.json?' }), /^Not asked: Trex already keeps TREX_TOKEN_\d+ for this thread/);
    assert.equal(asksOf(thread).length, 0, 'nothing was posted');
    // Once it has used it and been refused, it may ask, saying what it was told.
    assert.match(await asking({ question: 'The password was refused; is there another?', tried: 'staging said "Invalid credentials" for TREX_PASSWORD' }), /^Asked in the thread \(question 1\)/);
    // A password given after the run began reaches the thread, not this run's browser: the run is told so.
    keepLogins(thread, 'password: `Second-pass-456`');
    answer(thread, 1, 'slack:UASHA', 'try this one, password: [kept under a name]');
    assert.match(await run.call('tools/call', { name: 'wait_for_reply', arguments: { id: 1 } }), /Note from Trex: TREX_PASSWORD_\d+ is kept now, but this run's browser was started without it and cannot type it\. Do not ask again\./);
    // A token for another server is not one Trex holds: a test project's API key is no tool server's token.
    assert.match(await asking({ question: 'May I have a token for mcp.other.example to read the results?' }), /^Asked in the thread \(question 2\)/);
  } finally {
    await run.end();
  }
});
