// A product test from message to report, with stand-ins for the Claude CLI, docker, browser and Slack.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, test } from 'node:test';
import { patchRequest, requests, waitForRequests } from '../helpers/queue.mts';
import { trex, ROOT, sandbox, thread, threadIds, type Sandbox } from '../helpers/sandbox.mts';
import { startGateway, startSlackStub, type SlackStub } from '../helpers/slack-stub.mts';

const require = createRequire(import.meta.url);
const CREDENTIAL = 'the-real-credential-of-the-test-0123456789';
type DockerCall = { run?: string; detached?: boolean; network?: string; mounts?: Record<string, { source: string; readonly: boolean }>; given?: Record<string, string>; command?: string[]; asked?: string };
const docker = (box: Sandbox): DockerCall[] => {
  const log = join(box.env.HOME as string, 'docker.log');
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

// Everything a test run needs, standing in: docker, the credential file, the hosts it may open.
function ready(box: Sandbox, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, `CLAUDE_CODE_OAUTH_TOKEN=${CREDENTIAL}\n`);
  chmodSync(credentialFile, 0o600);
  return { TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, TREX_TEST_HOSTS: 'product.example,*.product.example', PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}`, ...extra };
}
const handedOver = (err: string): string[] => [...err.matchAll(/^\[file\] (.*)$/gm)].map((found) => found[1]);
const filesNamed = (err: string): string[] => handedOver(err).map((path) => basename(path));
// The one page a test hands over, and what was copied out beside it.
const page = (err: string): string => readFileSync(handedOver(err)[0], 'utf8');
const keptBeside = (err: string): string[] => readdirSync(join(handedOver(err)[0], '..')).filter((name) => name !== 'report.html').sort();

test('a request to test the product runs with a browser that can open the named hosts, reads the code without changing it, and hands back what it kept', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'test the sign-up flow STUB:sort-test STUB:rules STUB:artifact zebra.png STUB:artifact report.md STUB:artifact steps.webm STUB:artifact build-output.txt STUB:artifact device.log STUB:artifact page.yml STUB:artifact a-link'], ready(box));
  assert.equal(run.code, 0, run.err);
  const [id] = threadIds(box);
  const record = thread(box, id);
  assert.deepEqual([record.kind, record.runtime, record.runs.map((r: { status: string }) => r.status)], ['test', 'container', ['succeeded']]);

  const calls = docker(box);
  const gateway = calls.find((call) => call.detached);
  const container = calls.find((call) => call.run && !call.detached);
  assert.ok(gateway && container);
  // The one door is the gateway: the hosts set for testing, plus what OpenCode, npm and Playwright's downloads need.
  assert.equal(gateway.given?.TREX_GATEWAY_HOSTS, 'product.example,*.product.example,registry.npmjs.org,opencode.ai,*.opencode.ai,models.dev,cdn.playwright.dev,playwright.download.prss.microsoft.com');
  // A test's own programs (OpenCode, npm, npx playwright test) go out through that door too.
  assert.equal(container.given?.HTTPS_PROXY, `http://${container.run}-gw:8081`);
  assert.equal(gateway.given?.CLAUDE_CODE_OAUTH_TOKEN, CREDENTIAL);
  assert.doesNotMatch(JSON.stringify(container), new RegExp(CREDENTIAL));
  assert.equal(container.network, `${container.run}-net`);
  // The code is there to read and cannot be changed: a test ends in a report, never in a change.
  assert.deepEqual(container.mounts?.['/workspace'], { source: record.repo, readonly: true });
  const flag = (name: string): string | undefined => container.command?.[(container.command?.indexOf(name) ?? -1) + 1];
  assert.deepEqual([flag('--tools'), flag('--permission-mode'), container.command?.includes('--max-budget-usd')], ['Read,Grep,Glob,Bash,Write', 'bypassPermissions', false]);
  const browser = JSON.parse(flag('--mcp-config') ?? '{}').mcpServers.browser;
  const option = (name: string): string => browser.args[browser.args.indexOf(name) + 1];
  assert.deepEqual([browser.command, browser.args[0], option('--proxy-server'), option('--output-dir')], ['playwright', 'mcp', `http://${container.run}-gw:8081`, `/state/out/${id}-1`]);
  assert.match(run.out, /rules: You are Trex, testing your team's product.*The browser can open only these hosts, over https: product\.example, \*\.product\.example/);

  // The page comes back, and beside it the recording it cannot show; kept beside them are the run's files, not the browser's working files or a link.
  assert.deepEqual(filesNamed(run.err), ['report.html', 'steps.webm']);
  assert.deepEqual(keptBeside(run.err), ['build-output.txt', 'device.log', 'report.md', 'steps.webm', 'zebra.png']);
  // Said by what was kept: the report's own notes are not counted as something kept with it.
  assert.match(run.out, /The full report, with the 4 files it kept, is attached as report\.html: open it in a browser\. Its results files and recordings \(1\) are attached beside it\./);
  const html = page(run.err);
  assert.match(html, /<figure id="picture-zebra-png">/);
  // What the run kept as text is its evidence, in the page; a recording it cannot show is attached, not counted as missing.
  assert.match(html, /<h2>Evidence<\/h2>[\s\S]*<details id="file-build-output-txt"><summary><code>build-output\.txt<\/code>/);
  assert.match(html, /<details id="file-device-log"><summary><code>device\.log<\/code>/, 'a .log kept by the run reaches the page, through collection');
  assert.doesNotMatch(html, /more files? (was|were) kept by the run/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"/, 'a page that can show, and can do nothing');
  assert.doesNotMatch(html, /<script|https?:\/\/[^"<]*"|src="(?!data:)/i, 'nothing in it runs, and nothing in it is fetched');
});

test('a run that swaps its own folder for a link to another hands back nothing from there', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'Hey , can you test the sign-up flow? It changed, as my-report.md says. STUB:sort-test STUB:artifact report.md STUB:artifact swap-folder'], ready(box));
  assert.equal(run.code, 0, run.err);
  // Nothing was kept, so no screenshots are promised, and the run's report.md is named as report.html.
  assert.match(run.out, /The full report is attached as report\.html/);
  assert.doesNotMatch(run.out, /(^|[^\w-])report\.md|screenshots/m);
  assert.match(run.out, /my-report\.md/, 'another file the run names is left as it is');
  assert.match(page(run.err), /<title>Trex test report: Can you test the sign-up flow\?<\/title>/);
  // The run can write its folder, so nothing from where the swapped-in link leads is trusted.
  assert.deepEqual([filesNamed(run.err), keptBeside(run.err)], [['report.html'], []]);
  assert.doesNotMatch(page(run.err), /not this run's to hand over/);
});

test('what is handed back is a copy kept where no run can write, and what was left out is said', () => {
  const box = sandbox();
  const many = Array.from({ length: 24 }, (_, n) => `STUB:artifact step-${String(n).padStart(2, '0')}.png`).join(' ');
  const run = trex(box, ['run', `test the sign-up flow STUB:sort-test STUB:artifact report.md STUB:artifact in-a-folder ${many}`], ready(box));
  assert.equal(run.code, 0, run.err);
  const [id] = threadIds(box);
  const handed = handedOver(run.err);
  assert.equal(handed.length, 1);
  assert.ok(handed[0].startsWith(join(box.data, 'files', id, `${id}-1`)), 'not a path under the folder the run can write to');
  assert.equal(keptBeside(run.err).length, 20);
  assert.equal((page(run.err).match(/<figure /g) ?? []).length, 19, 'the report and nineteen pictures were kept; each picture is in the page');
  assert.match(run.out, /5 more files were kept by the run and are not in the report/);
  assert.match(page(run.err), /5 more files were kept by the run and are not in this page/);
});

test('a second test in the thread starts with an empty folder, whatever the first left for it', () => {
  const box = sandbox();
  const env = ready(box);
  const first = trex(box, ['run', 'test the sign-up flow STUB:sort-test STUB:artifact report.md'], env);
  assert.equal(first.code, 0, first.err);
  const [id] = threadIds(box);
  // What a first run could leave where the second will look: a report to be taken for the second's.
  const { mkdirSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(join(box.data, 'state', id, 'out', `${id}-2`), { recursive: true });
  writeFileSync(join(box.data, 'state', id, 'out', `${id}-2`, 'report.md'), 'planted\n');
  const second = trex(box, ['run', '--thread', id, 'and the sign-in flow STUB:artifact later.png'], env);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /asked 2 time\(s\)/, 'the same conversation');
  assert.deepEqual(keptBeside(second.err), ['later.png']);
  assert.doesNotMatch(page(second.err), /planted/);
});

test('a test that was not given its browser is stopped, not left to report on the code and call it a test', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'test the sign-up flow STUB:sort-test'], ready(box, { STUB_NO_BROWSER: '1' }));
  assert.notEqual(run.code, 0);
  assert.match(run.out + run.err, /the run was not given its browser/);
});

test('with no hosts set for testing, nothing is taken for a test: the same words are a question, and are answered', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'can you verify the sign-up flow? STUB:sort-test'], ready(box, { TREX_TEST_HOSTS: '' }));
  // Refusing would take away the answer this message used to get, in a setup that cannot test at all.
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /asked 1 time/);
  assert.equal(docker(box).some((call) => call.run), false);
});

test('with every public host open, the run is told a kept password belongs only on the product\'s sign-in page', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'test the sign-up flow STUB:sort-test STUB:rules'], ready(box, { TREX_TEST_HOSTS: '*' }));
  assert.equal(run.code, 0, run.err);
  assert.equal(docker(box).find((call) => call.detached)?.given?.TREX_GATEWAY_HOSTS, '*');
  assert.match(run.out, /rules: .*can open any public site over https.*only into the product's own sign-in page/);
  assert.doesNotMatch(run.out, /can open only these hosts/);
});

test('a host that is not a plain name, every host under one, or "*" is refused as a setting', () => {
  const box = sandbox();
  assert.doesNotMatch(trex(box, ['status'], ready(box, { TREX_TEST_HOSTS: '*' })).err, /tests\.hosts/);
  for (const host of ['**', '*.com/x', 'https://product.example', 'product.example:8443']) {
    const run = trex(box, ['status'], ready(box, { TREX_TEST_HOSTS: host }));
    assert.match(run.err, /tests\.hosts: ".*" is not a host name/, host);
  }
  // A registry a task may reach is one host by its exact name: never every host under a domain.
  for (const host of ['*', '*.npmjs.org', 'registry.npmjs.org/x', 'registry.npmjs.org:8443']) {
    const run = trex(box, ['status'], ready(box, { TREX_TASK_REGISTRIES: host }));
    assert.match(run.err, /tasks\.registries: ".*" is not a single host name/, host);
  }
});

const stubs: SlackStub[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

test('in Slack the files follow the words, and a failed upload is tried again without saying the words twice', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  stubs.push(slack);
  await startGateway(box, slack);
  const ts = slack.mention({ user: 'UASHA', text: 'which service owns billing?' });
  await slack.waitForPost(ts, /which service owns billing/);
  const [answered] = await waitForRequests(box, ([only]) => (only as unknown as { deliveredAt?: Date }).deliveredAt !== undefined, 'the answer to be delivered');

  // The same request, as it stands when a run has left files: answered, not yet delivered.
  const kept = join(box.data, 'files', answered.threadId, 'a-run');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'report.md'), '# report\n');
  writeFileSync(join(kept, 'home.png'), 'not really a picture');
  // The second file fails once: the first must not go up a second time when it is tried again.
  slack.failNext('files.completeUploadExternal', 1, 2);
  const wordsBefore = slack.calls.length;
  // Also recorded against it: paths that are not copies Trex made. None of those is ever sent.
  const inState = join(box.data, 'state', answered.threadId, 'notes.md');
  mkdirSync(join(box.data, 'state', answered.threadId), { recursive: true });
  writeFileSync(inState, 'where a run can write\n');
  await patchRequest(box, answered._id, { files: [join(kept, 'report.md'), join(kept, 'home.png'), '/etc/hosts', inState, join(kept, 'gone.png')], deliveredParts: 0 }, ['deliveredAt']);

  await waitForRequests(box, ([only]) => (only as unknown as { deliveredAt?: Date }).deliveredAt !== undefined, 'the files to be delivered', 30_000);
  // Only what is a real file inside Trex's own folders goes up: not a path elsewhere on the machine.
  assert.deepEqual(slack.uploads.map((upload) => [upload.name, upload.threadTs]), [['report.md', ts], ['home.png', ts]], 'each file once, in order');
  assert.equal(slack.calls.length - wordsBefore, 1, 'the words were posted once, however many times the files were tried');
  assert.equal((await requests(box))[0].state, 'succeeded');
});

test('a file Slack accepts and puts nowhere is not taken for delivered: the thread is told it could not be attached', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  stubs.push(slack);
  await startGateway(box, slack, { env: { TREX_SLACK_UPLOAD_CHECK_MS: '20' } });
  const ts = slack.mention({ user: 'UASHA', text: 'which service owns billing?' });
  await slack.waitForPost(ts, /which service owns billing/);
  const [answered] = await waitForRequests(box, ([only]) => (only as unknown as { deliveredAt?: Date }).deliveredAt !== undefined, 'the answer to be delivered');
  const kept = join(box.data, 'files', answered.threadId, 'a-run');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'report.html'), '<!doctype html>');
  // Slack answers "ok" yet shares nothing; believing it once told a person a missing report had arrived.
  slack.takeFilesAndShareNothing();
  await patchRequest(box, answered._id, { files: [join(kept, 'report.html')], deliveredParts: 0 }, ['deliveredAt']);
  await slack.waitForPost(ts, /The file that goes with this answer could not be attached/, 30_000);
  assert.equal(slack.uploads.length, 0);
});

test('a test whose answer says it lacked a login it never asked for is sent back, in the same run, to ask for it and finish', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const box = sandbox();
  const keyFile = join(box.env.HOME as string, 'app.pem');
  writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  // With Trex's own organisation set up, a test run can ask in its thread, so it is held to it.
  const withSandbox = { ...ready(box), TREX_GITHUB_APP_ID: '12345', TREX_GITHUB_INSTALLATION_ID: '77', TREX_GITHUB_KEY_FILE: keyFile, TREX_SANDBOX_ORG: 'acme-sandbox', TREX_SANDBOX_INSTALLATION_ID: '88' };
  const run = trex(box, ['run', 'check the dashboard counts STUB:sort-test (I could not compare them: there was no login for the dashboard.)'], withSandbox);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /\[gap\] the answer says it lacked access it never asked for; sent back to ask: .*no login for the dashboard/);
  // What the run was told after its answer, as the stand-in CLI noted it (its home is the run's /state).
  const log = join(box.data, 'state', threadIds(box)[0], 'checked.log');
  const sentBack = existsSync(log) ? readFileSync(log, 'utf8') : '';
  assert.match(sentBack, /Before you finish: your answer says you could not do part of what was asked .*Ask for exactly that now with ask_in_thread/);
  // Once only: the answer it gives then is the run's answer, whatever it says.
  assert.equal(sentBack.trim().split('\n').length, 1);
  // And an error on that second round does not undo the answer already given.
  const failing = sandbox();
  const failingKey = join(failing.env.HOME as string, 'app.pem');
  writeFileSync(failingKey, readFileSync(keyFile), { mode: 0o600 });
  const second = trex(failing, ['run', 'check the dashboard counts STUB:sort-test STUB:check-error (I could not compare them: there was no login for the dashboard.)'], { ...withSandbox, ...ready(failing), TREX_GITHUB_KEY_FILE: failingKey });
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /this question: check the dashboard counts/);
});

test('a test that asked for what it lacked is not sent back, though its answer still says it lacked it', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const box = sandbox();
  const keyFile = join(box.env.HOME as string, 'app.pem');
  writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  const withSandbox = { ...ready(box), TREX_GITHUB_APP_ID: '12345', TREX_GITHUB_INSTALLATION_ID: '77', TREX_GITHUB_KEY_FILE: keyFile, TREX_SANDBOX_ORG: 'acme-sandbox', TREX_SANDBOX_INSTALLATION_ID: '88' };
  const asking = `STUB:tool trex__ask_in_thread ${JSON.stringify({ question: 'May I have a dashboard login?' })}`;
  const run = trex(box, ['run', `check the dashboard counts (I asked; there was no login for the dashboard.) STUB:sort-test ${asking}`], withSandbox);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /mcp__trex__ask_in_thread/);
  assert.doesNotMatch(run.err, /\[gap\]/);
});

test('a test that asked in its thread and answered without waiting is sent back, once, to wait for the reply', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const box = sandbox();
  const keyFile = join(box.env.HOME as string, 'app.pem');
  writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
  const withSandbox = { ...ready(box), TREX_GITHUB_APP_ID: '12345', TREX_GITHUB_INSTALLATION_ID: '77', TREX_GITHUB_KEY_FILE: keyFile, TREX_SANDBOX_ORG: 'acme-sandbox', TREX_SANDBOX_INSTALLATION_ID: '88' };
  const asking = `STUB:tool trex__ask_in_thread ${JSON.stringify({ question: 'Which plan should I test?' })}`;
  const run = trex(box, ['run', `test the billing page STUB:sort-test ${asking}`], withSandbox);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /\[wait\] the run asked \(question 1\) and answered without waiting; sent back to wait for the reply/);
  const log = join(box.data, 'state', threadIds(box)[0], 'checked.log');
  const sentBack = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  assert.equal(sentBack.length, 1, 'once');
  assert.match(sentBack[0], /You asked in the thread \(question 1\) and finished without waiting for the reply\. Call wait_for_reply now/);
});

test('a test that lacked nothing is not sent back', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'test the sign-up flow STUB:sort-test (all checked)'], ready(box));
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.err, /\[gap\]/);
});

test("a run whose mounts Docker cannot see for a moment waits for them, and is not ended before it began", () => {
  const box = sandbox();
  const run = trex(box, ['run', 'test the sign-up flow STUB:sort-test'], { ...ready(box), STUB_DOCKER_MOUNT_LAG: '2' });
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /\[result\] succeeded/);
  assert.equal(readFileSync(join(box.env.HOME as string, 'mount-checks'), 'utf8'), '3', 'told twice the sources were not there, then seen');
});
