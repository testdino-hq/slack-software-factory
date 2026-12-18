// A task from the message to what is said back, with stand-ins for the Claude CLI and docker.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { orchestratorPid, patchRequest, requests, send, startOrchestrator, waitForRequests } from '../helpers/queue.mts';
import { gitIn, lockPath, trex, ROOT, sandbox, thread, threadIds, type Sandbox } from '../helpers/sandbox.mts';

const CREDENTIAL = 'the-real-credential-of-the-test-0123456789';
type DockerCall = { run?: string; detached?: boolean; network?: string; mounts?: Record<string, { source: string; readonly: boolean }>; given?: Record<string, string>; command?: string[]; asked?: string };
const docker = (box: Sandbox): DockerCall[] => {
  const log = join(box.env.HOME as string, 'docker.log');
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

// A service with tasks switched on, docker and the credential file standing in.
async function service(extra: NodeJS.ProcessEnv = {}): Promise<Sandbox> {
  const box = sandbox();
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, `CLAUDE_CODE_OAUTH_TOKEN=${CREDENTIAL}\n`);
  chmodSync(credentialFile, 0o600);
  await startOrchestrator(box, { TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}`, ...extra });
  return box;
}
const ask = async (box: Sandbox, args: string[]) => (await send(box, args)).done;

test('a task changes files in its own checkout, in a container given a pass and never the credential', async () => {
  const box = await service();
  const done = await ask(box, ['set the retry count STUB:sort-task STUB:rules STUB:write repo/settings.txt retries=3']);
  assert.equal(done.code, 0, done.err);
  const [request] = await requests(box);
  const record = thread(box, request.threadId);
  assert.deepEqual([record.kind, record.runtime, record.runs.length, record.runs[0].status], ['task', 'container', 1, 'succeeded']);
  assert.match(record.taskRequest, /^set the retry count/);

  // The change is in the task's checkout and nowhere else: not in what questions read, not in the source.
  const files = join(box.data, 'tasks', request.threadId, 'files');
  assert.equal(readFileSync(join(files, 'repo', 'settings.txt'), 'utf8'), 'retries=3\n');
  assert.equal(existsSync(join(record.repo, 'repo', 'settings.txt')), false);
  assert.equal(gitIn(box.repo, 'status', '--porcelain'), '');

  const calls = docker(box);
  const gateway = calls.find((call) => call.detached);
  const run = calls.find((call) => call.run && !call.detached);
  assert.ok(gateway && run);
  // Each repository is mounted by itself: the folder holding them all is not the run's to rearrange.
  assert.deepEqual(run.mounts?.['/workspace/repo'], { source: join(files, 'repo'), readonly: false });
  assert.equal(run.mounts?.['/workspace'], undefined);
  // What makes it a task: the tools to change things, nobody to ask, and the rules for changing.
  const flag = (name: string): string | undefined => run.command?.[(run.command?.indexOf(name) ?? -1) + 1];
  assert.deepEqual([flag('--tools'), flag('--permission-mode'), run.command?.includes('--max-budget-usd')], ['Read,Grep,Glob,Edit,Write,Bash', 'bypassPermissions', false]);
  assert.match(done.out, /rules: You are Trex, carrying out a change a teammate asked for.* \/ +- repo\/ \(from branch main at commit [0-9a-f]{12}\)/);
  assert.equal(run.network, `${run.run}-net`);
  assert.match(run.given?.CLAUDE_CODE_OAUTH_TOKEN ?? '', /^[0-9a-f]{64}$/);
  assert.equal(run.given?.ANTHROPIC_BASE_URL, `http://${run.run}-gw:8080`);
  // Go's proxy is not a default registry: it fetches from whatever host a module's name points at.
  assert.doesNotMatch(gateway.given?.TREX_GATEWAY_HOSTS ?? '', /golang/);
  assert.deepEqual([run.given?.HTTPS_PROXY, run.given?.https_proxy, run.given?.NO_PROXY], [`http://${run.run}-gw:8081`, `http://${run.run}-gw:8081`, `${run.run}-gw`]);
  // The run is told the same hosts the gateway lets through.
  assert.match(done.out, new RegExp(`The network here reaches the package registries only \\(${(gateway.given?.TREX_GATEWAY_HOSTS ?? '').split(',').join(', ').replace(/\./g, '\\.')}\\)`));
  // Go fetches nothing itself, and never builds where nothing may run.
  assert.deepEqual([run.given?.GOPROXY, run.given?.GOSUMDB], ['off', 'off']);
  assert.doesNotMatch(run.given?.GOTMPDIR ?? '/tmp', /^\/tmp\b/);
  assert.doesNotMatch(JSON.stringify(run), new RegExp(CREDENTIAL));
  // The credential goes to the gateway, which accepts that same pass.
  assert.deepEqual([gateway.given?.CLAUDE_CODE_OAUTH_TOKEN, gateway.given?.TREX_GATEWAY_PASS], [CREDENTIAL, run.given?.CLAUDE_CODE_OAUTH_TOKEN]);
  // And both are cleared away when the run ends, the container before its network.
  const asked = calls.flatMap((call) => (call.asked ? [call.asked] : []));
  assert.ok(asked.indexOf(`rm --force ${run.run}-gw`) >= 0 && asked.indexOf(`network rm ${run.run}-net`) > asked.indexOf(`rm -f ${run.run}`), asked.join(' | '));

  // Trex's account of the change comes first, marked off from the run's summary, which could claim anything.
  assert.match(done.out, /^What happened to the change:\n- repo: 1 file changed, not published\. repo is not a GitHub repository Trex signs in to[^\n]*\n\nThe run's own summary of its work follows\. It is the run's account, not a check of it:\n\nasked 1 time/);
  assert.doesNotMatch(done.out, new RegExp(CREDENTIAL));
});

test('whatever is said next in a task\'s thread continues the task, in the same files and conversation', async () => {
  const box = await service();
  await ask(box, ['set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  const [first] = await requests(box);
  // Not sorted again: nothing in this message says "task", and it is one all the same.
  const next = await ask(box, ['--thread', first.threadId, 'and the timeout too STUB:write repo/more.txt timeout=9 STUB:cat repo/settings.txt']);
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /asked 2 time\(s\)/, 'the same conversation');
  assert.match(next.out, /contents: retries=3/, 'the earlier change is still there to build on');
  assert.match(next.out, /- repo: 2 files changed/);
  assert.equal(readFileSync(join(box.env.HOME as string, 'sorted.log'), 'utf8').trim().split('\n').length, 1);
});

test('a repository in which the task touched what it may not is reported and not published', async () => {
  const box = await service();
  const done = await ask(box, ['add a check STUB:sort-task STUB:write repo/.github/workflows/ci.yml on:push']);
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /- repo: 1 file changed, not published\. \.github\/workflows\/ci\.yml may not be changed by a task: it is a CI workflow/);
});

test('a task that changed nothing says so', async () => {
  const box = await service();
  const done = await ask(box, ['look into the retry count STUB:sort-task']);
  assert.match(done.out, /Nothing was changed in any repository, so there is nothing to publish\./);
});

test('a task that cannot be started says so, and is not answered as a question', async () => {
  const box = await service({ STUB_DOCKER_NO_IMAGE: '1' });
  const done = await ask(box, ['set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  assert.notEqual(done.code, 0);
  assert.match(done.err + done.out, /this is a request to change code, and it could not be started: image stub-image not found/);
  assert.equal(docker(box).some((call) => call.run), false, 'nothing was started');
});

test('a thread in which a task could not be started is still a conversation', async () => {
  // Everything is in place but the closed network, which this Docker is too old to make.
  const box = await service({ STUB_DOCKER_VERSION: '27.5.1' });
  const question = await ask(box, ['how does the retry count work?']);
  assert.equal(question.code, 0, question.err);
  const [first] = await requests(box);
  const before = thread(box, first.threadId);
  const task = await ask(box, ['--thread', first.threadId, 'set it to three STUB:sort-task STUB:write repo/settings.txt retries=3']);
  assert.match(task.err + task.out, /could not be started: Docker 27\.5\.1 is too old/);
  const after = thread(box, first.threadId);
  assert.deepEqual([after.kind, after.runtime, after.sessionId], [undefined, before.runtime, before.sessionId], 'a failed start must not leave a thread that can only fail');
  const again = await ask(box, ['--thread', first.threadId, 'and what is it now?']);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /asked 2 time\(s\)/, 'the earlier conversation is still there');
});

test('a task that goes quiet is taken for stuck and stopped; what it had changed is kept', async () => {
  const box = await service({ TREX_TASK_STUCK_MINUTES: '0.02' });
  const done = await ask(box, ['set the retry count STUB:sort-task STUB:hang']);
  assert.match(done.out, /Produced nothing for 0\.02 minutes, was taken for stuck and stopped\.[\s\S]*Nothing was published\. What was changed so far is kept/);
  assert.equal((await requests(box))[0].state, 'timed_out');
});

test('a task that keeps saying something is not taken for stuck, however long it works', async () => {
  const box = await service({ TREX_TASK_STUCK_MINUTES: '0.02' }); // 1.2 seconds of silence
  const done = await ask(box, ['set the retry count STUB:sort-task STUB:busy 2600 STUB:write repo/settings.txt retries=3']);
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /- repo: 1 file changed/);
});

test('with tasks switched off, a thread that is a task neither starts a run nor is answered as a question', async () => {
  const box = sandbox();
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, `CLAUDE_CODE_OAUTH_TOKEN=${CREDENTIAL}\n`);
  chmodSync(credentialFile, 0o600);
  const env = { TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}` };
  const on = await startOrchestrator(box, { ...env, TREX_TASKS: 'true' });
  await ask(box, ['set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  const [first] = await requests(box);
  on.child.kill('SIGTERM');
  await on.done;
  await startOrchestrator(box, { ...env, TREX_TASKS: 'false' });
  const runsBefore = docker(box).filter((call) => call.run && !call.detached).length;
  const next = await ask(box, ['--thread', first.threadId, 'and the timeout too STUB:write repo/more.txt timeout=9']);
  assert.match(next.err + next.out, /this thread is a task, and tasks are switched off for now\. Nothing was changed/);
  assert.equal(docker(box).filter((call) => call.run && !call.detached).length, runsBefore, 'the brake stops tasks already under way too');
  assert.equal(existsSync(join(box.data, 'tasks', first.threadId, 'files', 'repo', 'more.txt')), false);
});

test('a repository whose folder is no longer a folder of its own is not read, and the others are still accounted for', async () => {
  const box = await service();
  await ask(box, ['set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  const [first] = await requests(box);
  // What a run given the parent folder could do: move a repository aside and leave a link in its place.
  const files = join(box.data, 'tasks', first.threadId, 'files');
  renameSync(join(files, 'repo'), join(files, 'repo.aside'));
  symlinkSync(join(box.data, 'audit'), join(files, 'repo'));
  const next = await ask(box, ['--thread', first.threadId, 'carry on']);
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /- repo: its change, not published\. the files of repo are no longer a folder of their own, which a task may not arrange\./);
});

test('a change that cannot be read is said of that repository, and the reply is not lost', async () => {
  const box = await service();
  await ask(box, ['set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  const [first] = await requests(box);
  chmodSync(join(box.data, 'tasks', first.threadId, 'files', 'repo', 'settings.txt'), 0o000);
  const next = await ask(box, ['--thread', first.threadId, 'carry on']);
  chmodSync(join(box.data, 'tasks', first.threadId, 'files', 'repo', 'settings.txt'), 0o644);
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /- repo: its change, not published\. could not read what changed in repo/);
  assert.equal((await requests(box)).at(-1)?.state, 'succeeded');
});

// A stop sent to the run process itself at an exact moment, with no orchestrator in between.
function stoppedAt(moment: string) {
  const box = sandbox();
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, `CLAUDE_CODE_OAUTH_TOKEN=${CREDENTIAL}\n`);
  chmodSync(credentialFile, 0o600);
  const run = trex(box, ['run', 'set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3'], {
    TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, STUB_DOCKER_STOP_AT: moment,
    PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}`,
  });
  assert.equal(existsSync(join(box.env.HOME as string, 'stop-sent')), true, 'the stop was sent');
  const calls = docker(box);
  const [id] = threadIds(box);
  return { box, run, id, record: id ? thread(box, id) : undefined, asked: calls.flatMap((call) => (call.asked ? [call.asked] : [])), started: calls.filter((call) => call.run && !call.detached).length, gateways: calls.filter((call) => call.detached).length };
}

test('a stop while a task is being prepared is not lost: nothing is started and the thread is left as it was', () => {
  const { box, run, id, record, started, gateways } = stoppedAt('image');
  assert.equal(run.code, 130, run.err);
  assert.match(run.out, /Stopped on request before the work had started\. Nothing was changed\./);
  assert.deepEqual([started, gateways], [0, 0], 'a stop that is swallowed lets the task run, and publish');
  assert.deepEqual([record?.kind, record?.runs.length], [undefined, 0]);
  assert.equal(existsSync(lockPath(box, id)), false);
  assert.equal(existsSync(join(box.data, 'tasks', id)), false, 'the checkouts made for a task that never began are not kept');
});

test('a stop while the closed network is being made takes it down again and starts nothing', () => {
  const { box, run, id, record, asked, started, gateways } = stoppedAt('gateway');
  assert.equal(run.code, 130, run.err);
  assert.deepEqual([started, gateways], [0, 1]);
  assert.ok(asked.some((call) => /^rm --force trex-.*-gw$/.test(call)) && asked.some((call) => /^network rm trex-.*-net$/.test(call)), asked.join(' | '));
  assert.equal(record?.kind, undefined, 'not a task: none was started');
  assert.equal(existsSync(lockPath(box, id)), false);
});

test('a stop as a task\'s run ends does not cut short the clearing up, the publishing or the record', () => {
  const { box, run, id, record, asked } = stoppedAt('cleanup');
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^What happened to the change:\n- repo: 1 file changed/);
  // The gateway holds the real credential: it must never be left running because a stop came just then.
  assert.ok(asked.some((call) => /^rm --force trex-.*-gw$/.test(call)) && asked.some((call) => /^network rm trex-.*-net$/.test(call)), asked.join(' | '));
  assert.deepEqual([record?.kind, record?.runs.map((r: { status: string }) => r.status)], ['task', ['succeeded']]);
  assert.equal(existsSync(lockPath(box, id)), false);
});

test('a task that could not be started keeps its run number from being used twice, and leaves no checkouts', async () => {
  const box = await service({ STUB_DOCKER_VERSION: '27.5.1' });
  await ask(box, ['set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  const [first] = await requests(box);
  await ask(box, ['--thread', first.threadId, 'set the retry count STUB:sort-task STUB:write repo/settings.txt retries=3']);
  const record = thread(box, first.threadId);
  assert.deepEqual([record.kind, record.runs.map((r: { run: string; status: string }) => `${r.run.split('-')[1]} ${r.status}`)], [undefined, ['1 failed', '2 failed']]);
  assert.equal(existsSync(join(box.data, 'tasks', first.threadId)), false);
});

test('an orchestrator that restarts while a task\'s change is being published waits for it', async () => {
  const box = sandbox();
  await startOrchestrator(box);
  await ask(box, ['how does the retry count work?']);
  const [request] = await requests(box);
  process.kill((await orchestratorPid(box)) as number, 'SIGKILL');
  // Mid-publish state: request running, lock held; the runner ignores a stop and reports past the grace.
  const result = join(box.data, 'requests', `${request._id}.result.json`);
  const lock = lockPath(box, request.threadId);
  rmSync(result, { force: true }); // the first run's own result: this one has not reported yet
  const runner = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => undefined); setTimeout(() => { const fs = require('fs'); fs.writeFileSync(${JSON.stringify(result)}, JSON.stringify({ kind: 'ran', status: 'succeeded', answer: 'published in the end', thread: { id: ${JSON.stringify(request.threadId)}, runs: [] } })); fs.rmSync(${JSON.stringify(lock)}); }, 7000);`], { stdio: 'ignore' });
  try {
    const { processStartTime } = await import('../../src/core/process.mts');
    writeFileSync(lock, JSON.stringify({ pid: runner.pid, pidStartedAt: processStartTime(runner.pid as number), run: `${request.threadId}-2`, runtime: 'host', runName: 'none', sessionId: 'none', startedAt: new Date().toISOString(), question: 'q', publishing: true }));
    await patchRequest(box, request._id, { state: 'running' }, ['answer', 'endedAt']);
    await startOrchestrator(box);
    const [after] = await waitForRequests(box, ([only]) => only.state !== 'running', 'the restarted orchestrator to settle the request', 20_000);
    // Written off as failed, the person would be told so while the pull request was being opened.
    assert.deepEqual([after.state, after.answer], ['succeeded', 'published in the end']);
  } finally {
    runner.kill('SIGKILL');
  }
});
