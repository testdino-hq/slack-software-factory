// The tools bridge, with both ends and the tool program real and only the container a stand-in.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { knowledge, track } from '../helpers/queue.mts';
import { commitFile, trex, ROOT, sandbox, threadIds, type Sandbox } from '../helpers/sandbox.mts';

const CREDENTIAL = 'the-real-credential-of-the-test-0123456789';
type DockerCall = { run?: string; detached?: boolean; mounts?: Record<string, { source: string; readonly: boolean }>; command?: string[] };
const docker = (box: Sandbox): DockerCall[] => readFileSync(join(box.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

function ready(box: Sandbox, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, `CLAUDE_CODE_OAUTH_TOKEN=${CREDENTIAL}\n`);
  chmodSync(credentialFile, 0o600);
  return { TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, TREX_TEST_HOSTS: 'product.example', PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}`, ...extra };
}

test('a run that changes code calls a tool on Trex\'s side, and gets its answer, with nothing but messages crossing', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'look at the branches STUB:sort-task STUB:rules STUB:tool list_branches {"repo":"repo"}'], ready(box));
  assert.equal(run.code, 0, run.err);
  // Only the real tool program, reading Trex's store of the repository, can answer "main".
  assert.match(run.out, /tool: [^;]*main/);
  const [id] = threadIds(box);
  const container = docker(box).find((call) => call.run && !call.detached);
  assert.ok(container);
  // The container gets the relay, a folder to write calls to and a read-only one of answers; no credential.
  const bridge = join(box.data, 'bridge', id, `${id}-1`, 'trex');
  assert.deepEqual(container.mounts?.['/trex/tools/trex/in'], { source: join(bridge, 'in'), readonly: false });
  assert.deepEqual(container.mounts?.['/trex/tools/trex/out'], { source: join(bridge, 'out'), readonly: true });
  assert.deepEqual(container.mounts?.['/trex/relay'], { source: join(ROOT, 'images', 'relay'), readonly: true });
  const servers = JSON.parse(container.command?.[(container.command?.indexOf('--mcp-config') ?? -1) + 1] ?? '{}').mcpServers;
  assert.deepEqual(servers.trex, { command: 'node', args: ['/trex/relay/relay.mjs', '/trex/tools/trex'] });
  assert.doesNotMatch(JSON.stringify(container), new RegExp(CREDENTIAL));
  // Taken down with the run: nothing is left for a later run to find.
  assert.equal(existsSync(join(box.data, 'bridge', id, `${id}-1`)), false);
});

test('a run that changes code is not offered a tool it could make no use of', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'open another branch STUB:sort-task STUB:tool open_branch {"repo":"repo","branch":"main"}'], ready(box));
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /tool: ERROR there is no tool named open_branch here/);
});

test('what a run in a container proposes is written where it cannot reach, and filed for a person like any other', async () => {
  const box = sandbox();
  track(box);
  const proposal = { kind: 'fact', repos: ['repo'], text: 'The sample repository holds one README and a legacy file, nothing more.', evidence: [{ repo: 'repo', path: 'README.md' }] };
  const run = trex(box, ['run', `test the page STUB:sort-test STUB:tool propose_knowledge STUB64:${Buffer.from(JSON.stringify(proposal)).toString('base64')}`], ready(box));
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /Proposed for review \(knowledge or findings\): k1\./);
  const [filed] = await knowledge(box).find({}).toArray();
  assert.equal(filed.state, 'proposed');
  // Not where the run can write, or a planted link could make the tool program append to any file.
  const [id] = threadIds(box);
  assert.equal(readdirSync(join(box.data, 'state', id)).some((name) => name.includes('proposals')), false);
  assert.equal(existsSync(join(box.data, 'bridge', id, `${id}-1.proposals.jsonl`)), true);
});

test('a run told it has Trex\'s tools and not given them is stopped', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'look at the branches STUB:sort-task'], ready(box, { STUB_NO_BRIDGE: '1' }));
  assert.notEqual(run.code, 0);
  assert.match(run.out + run.err, /the run was not given its tools from Trex/);
});

test('a call whose text holds a mark some readers take for a line break is answered by the real tool program, not lost in it', () => {
  const box = sandbox();
  // The tool program once split a message at U+2028, answered neither half and left the call hanging.
  const proposal = { kind: 'fact', repos: ['repo'], text: 'The sample repository holds one README\u2028and nothing else of note at all.', evidence: [{ repo: 'repo', path: 'README.md' }] };
  const run = trex(box, ['run', `look STUB:sort-task STUB:tool propose_knowledge STUB64:${Buffer.from(JSON.stringify(proposal)).toString('base64')}`], ready(box));
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /tool: ERROR [^;]*cannot be seen/);
});

// Echoes each call with how many it had in hand; "hold" delays the answer by that many ms, "die" exits.
async function bridged(id: string, callMs?: number) {
  const box = sandbox();
  Object.assign(process.env, box.env);
  const { openToolBridge } = await import('../../src/runtime/toolbridge.mts');
  const echo = join(box.env.HOME as string, 'echo.mjs');
  writeFileSync(echo, `let buf = ''; let active = 0; process.stdin.setEncoding('utf8').on('data', (c) => { buf += c; for (let e = buf.indexOf('\\n'); e >= 0; e = buf.indexOf('\\n')) { const m = JSON.parse(buf.slice(0, e)); buf = buf.slice(e + 1); if (m.die) process.exit(7); active += 1; const had = active; setTimeout(() => { active -= 1; process.stdout.write(JSON.stringify({ id: m.id, got: m, had }) + '\\n'); }, m.hold ?? 0); } });`);
  const bridge = openToolBridge(id, `${id}-1`, [{ name: 'echo', command: process.execPath, args: [echo], env: { PATH: process.env.PATH ?? '' } }], callMs);
  const into = bridge.mounts.find((mount) => mount.target.endsWith('/echo/in'))?.source as string;
  const out = bridge.mounts.find((mount) => mount.target.endsWith('/echo/out'))?.source as string;
  const answers = (): Array<{ id?: number | string; got?: Record<string, unknown>; had?: number; error?: { message: string } }> =>
    readdirSync(out).filter((name) => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).map((name) => JSON.parse(readFileSync(join(out, name), 'utf8')));
  const until = async (ready: () => boolean, ms = 6000): Promise<void> => {
    for (let waited = 0; !ready() && waited < ms; waited += 25) await new Promise((later) => setTimeout(later, 25));
  };
  // Where the bridge really is: the folder above the two it gave out.
  return { box, bridge, into, out, answers, until, root: join(into, '..', '..') };
}

test('only a real, single message of a sensible size is passed to a tool program; one that is not is answered as refused, and the next still goes through', async () => {
  const { box, bridge, into, answers, until, root } = await bridged('abcdef01');
  try {
    const elsewhere = join(box.env.HOME as string, 'not-the-runs.json');
    writeFileSync(elsewhere, '{"id":2,"stolen":true}');
    writeFileSync(join(into, '1.json'), '{"id":1,"n":1}');
    symlinkSync(elsewhere, join(into, '2.json')); // a link to a file somewhere else on the machine
    // Too large, with a decoy "id" before its own: the refusal must reach id 3 or the run waits for ever.
    writeFileSync(join(into, '3.json'), `{"method":"tools/call","params":{"arguments":{"id":"decoy","pad":"${'x'.repeat(2 * 1024 * 1024)}"}},"jsonrpc":"2.0","id":3}`);
    writeFileSync(join(into, '4.json'), '{"id":4, not json at all');
    writeFileSync(join(into, '5.json'), '{"id":5,"a":1}\n{"b":2}'); // two messages passed off as one
    mkdirSync(join(into, '6.json')); // not a file
    spawnSync('mkfifo', [join(into, '7.json')]); // something that would wait for ever to be read
    writeFileSync(join(into, '8.json'), '{"id":null,"method":"tools/call"}'); // a call that could be neither counted nor answered
    writeFileSync(join(into, '9.json'), '{"id":9,"n":9}');
    await until(() => answers().some((answer) => answer.id === 9));
    const got = answers();
    assert.deepEqual(got.filter((answer) => answer.got).map((answer) => answer.id), [1, 9], 'only the two real messages reached the tool program');
    // Each refused call that named its id is answered, so the run is not left waiting.
    const refused = Object.fromEntries(got.filter((answer) => answer.error).map((answer) => [answer.id, answer.error?.message]));
    assert.match(String(refused[3]), /larger than a message may be/);
    assert.match(String(refused[4]), /could not be read as a message/);
    assert.match(String(refused[5]), /more than one line/);
    assert.equal(refused.decoy, undefined);
    assert.equal(JSON.stringify(got).includes('stolen'), false);
  } finally {
    bridge.close();
  }
  assert.equal(existsSync(root), false, 'and the folder is gone when the bridge is closed');
});

test('only a few calls are with a tool program at once, whatever numbers a run gives them, and the rest are not read until there is room', async () => {
  const { bridge, into, answers, until } = await bridged('abcdef02');
  try {
    // A run picks the ids, so half share one: the limit must count calls, not distinct ids.
    for (let n = 1; n <= 40; n += 1) writeFileSync(join(into, `${n}.json`), JSON.stringify({ id: n % 2 ? 1 : n, hold: 250 }));
    await new Promise((later) => setTimeout(later, 150));
    assert.equal(existsSync(join(into, '40.json')), true);
    await until(() => answers().length === 40, 20_000);
    assert.equal(answers().length, 40);
    assert.ok(Math.max(...answers().map((answer) => answer.had ?? 0)) <= 4, `the tool program had ${Math.max(...answers().map((answer) => answer.had ?? 0))} calls in hand at once`);
  } finally {
    bridge.close();
  }
});

test('a call that is not answered in time is given up on, its place is freed, and its late answer is not passed back', async () => {
  const { bridge, into, answers, until } = await bridged('abcdef06', 300);
  try {
    for (let n = 1; n <= 4; n += 1) writeFileSync(join(into, `${n}.json`), JSON.stringify({ id: n, hold: 1200 }));
    writeFileSync(join(into, '5.json'), '{"id":5}');
    // A tool that hangs would otherwise hold all four places for the rest of the run.
    await until(() => answers().some((answer) => answer.id === 5 && answer.got) && answers().filter((answer) => answer.error).length === 4);
    const first = answers().filter((answer) => answer.id !== 5);
    assert.equal(first.length, 4);
    for (const answer of first) assert.match(String(answer.error?.message), /the tool did not answer within/);
    await new Promise((later) => setTimeout(later, 1400));
    assert.equal(answers().filter((answer) => answer.got && answer.id !== 5).length, 0, 'what came late is dropped: the run was already told it would not come');
  } finally {
    bridge.close();
  }
});

test('an answer that could not be written leaves no gap for the answers after it to wait behind', async () => {
  const { bridge, into, out, answers, until } = await bridged('abcdef07');
  try {
    chmodSync(out, 0o555);
    writeFileSync(join(into, '1.json'), '{"id":1}');
    await new Promise((later) => setTimeout(later, 400));
    chmodSync(out, 0o755);
    writeFileSync(join(into, '2.json'), '{"id":2}');
    await until(() => answers().length >= 1);
    // The relay reads answers strictly in order, so a missing 1.json would block 2 and all after it.
    assert.deepEqual([readdirSync(out).filter((name) => name.endsWith('.json')), answers()[0]?.id], [['1.json'], 2]);
  } finally {
    chmodSync(out, 0o755);
    bridge.close();
  }
});

test('a tool program that stops leaves nobody waiting, and an answer that comes after the bridge is closed harms nothing', async () => {
  const dying = await bridged('abcdef03');
  try {
    writeFileSync(join(dying.into, '1.json'), '{"id":1,"hold":5000}');
    writeFileSync(join(dying.into, '2.json'), '{"id":2,"die":true}');
    writeFileSync(join(dying.into, '3.json'), '{"id":3}');
    await dying.until(() => dying.answers().length >= 3);
    const said = Object.fromEntries(dying.answers().map((answer) => [answer.id, answer.error?.message]));
    assert.match(String(said[1]), /the tool program stopped before answering \(exit 7\)/);
    assert.match(String(said[3]), /the tool program is not running \(exit 7\)/);
  } finally {
    dying.bridge.close();
  }
  // A late answer written into the removed folder once crashed the run process before the run was recorded.
  const late = await bridged('abcdef04');
  writeFileSync(join(late.into, '1.json'), '{"id":1,"hold":300}');
  await new Promise((later) => setTimeout(later, 150));
  assert.equal(existsSync(late.root), true);
  late.bridge.close();
  late.bridge.close();
  await new Promise((later) => setTimeout(later, 500));
  assert.equal(existsSync(late.root), false);
});

test('a message is carried whole through the relay, whatever marks its text holds, and a relay started again carries on where the last stopped', async () => {
  const { bridge, into, out, until } = await bridged('abcdef05');
  const dir = join(into, '..');
  const through = (lines: string[]): Promise<string[]> =>
    new Promise((done) => {
      const relay = spawn(process.execPath, [join(ROOT, 'images', 'relay', 'relay.mjs'), dir], { stdio: ['pipe', 'pipe', 'inherit'] });
      const got: string[] = [];
      let buf = '';
      relay.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        buf += chunk;
        for (let end = buf.indexOf('\n'); end >= 0; end = buf.indexOf('\n')) {
          got.push(buf.slice(0, end));
          buf = buf.slice(end + 1);
        }
        if (got.length === lines.length) {
          relay.kill();
          done(got);
        }
      });
      for (const line of lines) relay.stdin.write(`${line}\n`);
    });
  try {
    const first = await through([JSON.stringify({ id: 1, text: 'one line\u2028still the same line\u2029and still' })]);
    assert.deepEqual(JSON.parse(first[0]).got.text, 'one line\u2028still the same line\u2029and still');
    await until(() => existsSync(join(out, '1.json')));
    const second = await through([JSON.stringify({ id: 2, text: 'from a second relay' })]);
    assert.equal(JSON.parse(second[0]).id, 2, 'not the answer to the first relay\'s message again');
  } finally {
    bridge.close();
  }
});

test('a run that changes code is told only the findings a person confirmed, not ones only reported', () => {
  const box = sandbox();
  const proposing = (text: string): string => `STUB:tool propose_knowledge STUB64:${Buffer.from(JSON.stringify({ kind: 'finding', repos: ['repo'], text, evidence: [{ repo: 'repo', path: 'README.md' }] })).toString('base64')}`;
  assert.equal(trex(box, ['run', proposing('The sample repository README is said to promise a missing guide.')]).code, 0);
  assert.equal(trex(box, ['run', proposing('The sample repository is said to have no licence file at all.')]).code, 0);
  assert.equal(trex(box, ['knowledge', 'approve', 'k2']).code, 0);
  const task = trex(box, ['run', 'change a thing STUB:sort-task STUB:rules'], ready(box));
  assert.equal(task.code, 0, task.err);
  assert.match(task.out, /\[k2\] repo \(confirmed\): The sample repository is said to have no licence file/);
  assert.doesNotMatch(task.out, /promise a missing guide/, 'nobody has checked it, and a task acts on what it is told');
  // A question is told both.
  assert.match(trex(box, ['run', 'STUB:rules']).out, /\[k1\] repo \(reported\): The sample repository README/);
});

test('a run in a container sees the files attached in its thread, read-only, at /attachments', () => {
  const box = sandbox();
  const first = trex(box, ['run', 'change a first thing STUB:sort-task'], ready(box));
  const id = first.err.match(/thread=([0-9a-f]{8})/)?.[1] as string;
  mkdirSync(join(box.data, 'attachments', id), { recursive: true });
  writeFileSync(join(box.data, 'attachments', id, 'F01LOG-app.log'), 'ERROR db timeout\n');
  const task = trex(box, ['run', '--thread', id, 'change a thing STUB:sort-task STUB:rules'], ready(box));
  assert.equal(task.code, 0, task.err);
  assert.match(task.out, /Files your teammate attached in this conversation are in \/attachments\/ \(read them with Read\): F01LOG-app\.log/);
  const run = readFileSync(join(box.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((call) => call.run && !call.detached).at(-1);
  assert.deepEqual(run.mounts['/attachments'], { source: join(box.data, 'attachments', id), readonly: true });
});

test('a task\'s Go modules are fetched before it runs, from what go.sum lists, and given to it read-only with Go offline', () => {
  const box = sandbox();
  mkdirSync(join(box.repo, 'svc'), { recursive: true });
  writeFileSync(join(box.repo, 'svc', 'go.sum'), 'example.com/x v1.0.0 h1:abc=\n');
  spawnSync('git', ['-C', box.repo, 'add', 'svc/go.sum']);
  commitFile(box.repo, 'svc/go.mod', 'module github.com/example/svc\n\ngo 1.26.11\n');
  const task = trex(box, ['run', 'change the service STUB:sort-task STUB:rules'], ready(box, { TREX_REPOS: JSON.stringify([{ name: 'repo', url: box.repo, branch: 'main' }]) }));
  assert.equal(task.code, 0, task.err);
  const calls = readFileSync(join(box.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const fetch = calls.find((call) => call.goFetch);
  assert.ok(fetch, 'fetched before the run');
  // Outside the run: repository read-only, shared store writable, Go asked only to download.
  assert.equal(fetch.mounts['/src'].readonly, true);
  assert.deepEqual(fetch.mounts['/gomod'], { source: join(box.data, 'gomod'), readonly: false });
  assert.deepEqual([fetch.workdir, fetch.command], ['/src/svc', ['mod', 'download']]);
  assert.equal(fetch.given.GOTOOLCHAIN, 'local');
  const run = calls.filter((call) => call.run && !call.detached).at(-1);
  // Go's module store in the run is the shared store, mounted read-only where Go is told to look.
  assert.deepEqual(run.mounts[run.given.GOMODCACHE], { source: join(box.data, 'gomod'), readonly: true });
  assert.match(task.out, /Go: what each go\.sum lists is already downloaded, read-only, and Go is offline \(ready: repo\/svc\)/);
  const failing = sandbox();
  mkdirSync(join(failing.repo, 'svc'), { recursive: true });
  writeFileSync(join(failing.repo, 'svc', 'go.sum'), 'x\n');
  spawnSync('git', ['-C', failing.repo, 'add', 'svc/go.sum']);
  commitFile(failing.repo, 'svc/go.mod', 'module example.com/svc\n');
  const failed = trex(failing, ['run', 'change the service STUB:sort-task STUB:rules'], ready(failing, { STUB_GO_FAIL: '1' }));
  assert.equal(failed.code, 0, failed.err);
  assert.match(failed.err, /\[go\] modules of repo\/svc could not be fetched: go: github\.com\/example\/gone@v1\.0\.0/);
  assert.match(failed.out, /These could not be fetched, so cannot be built here: repo\/svc\./);
});

test('a task is given exactly the registries set, and with none set has no way out but the model', () => {
  const chosen = sandbox();
  const given = trex(chosen, ['run', 'change a thing STUB:sort-task STUB:rules'], ready(chosen, { TREX_TASK_REGISTRIES: 'registry.example.org' }));
  assert.equal(given.code, 0, given.err);
  const gateways = readFileSync(join(chosen.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((call) => call.detached);
  assert.equal(gateways.at(-1)?.given?.TREX_GATEWAY_HOSTS, 'registry.example.org');
  assert.match(given.out, /reaches the package registries only \(registry\.example\.org\)/);

  const box = sandbox();
  const task = trex(box, ['run', 'change a thing STUB:sort-task STUB:rules'], ready(box, { TREX_TASK_REGISTRIES: '' }));
  assert.equal(task.code, 0, task.err);
  assert.match(task.out, /There is no network here\. Do not try to install packages/);
  const calls = readFileSync(join(box.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(calls.find((call) => call.detached)?.given?.TREX_GATEWAY_HOSTS, undefined);
  assert.equal(calls.filter((call) => call.run && !call.detached).at(-1)?.given?.HTTPS_PROXY, undefined);
});

test('a Go fetch that cannot even be tried does not hold the thread: the task goes ahead and is told', () => {
  const box = sandbox();
  mkdirSync(join(box.repo, 'svc'), { recursive: true });
  writeFileSync(join(box.repo, 'svc', 'go.sum'), 'x\n');
  spawnSync('git', ['-C', box.repo, 'add', 'svc/go.sum']);
  commitFile(box.repo, 'svc/go.mod', 'module example.com/svc\n');
  mkdirSync(box.data, { recursive: true });
  writeFileSync(join(box.data, 'gomod'), 'not a folder'); // where the store would go, so it cannot be made
  const task = trex(box, ['run', 'change the service STUB:sort-task STUB:rules'], ready(box));
  assert.equal(task.code, 0, task.err);
  assert.match(task.err, /\[go\] modules of every module could not be fetched/);
  assert.match(task.out, /These could not be fetched, so cannot be built here: every module\./);
  assert.equal(existsSync(join(box.data, 'threads', `${task.err.match(/thread=([0-9a-f]{8})/)?.[1]}.lock`)), false, 'the thread is let go');
});

test('a task in a container hands back a file across the bridge, and it comes out with its answer', () => {
  const box = sandbox();
  const asked = `STUB:tool hand_back_file STUB64:${Buffer.from(JSON.stringify({ name: 'plan.md', content: '# Plan\n' })).toString('base64')}`;
  const task = trex(box, ['run', `write up the plan STUB:sort-task ${asked}`], ready(box));
  assert.equal(task.code, 0, task.err);
  const file = [...task.err.matchAll(/^\[file\] (.+)$/gm)].map((m) => m[1]).find((path) => path.endsWith('/plan.md'));
  assert.ok(file, task.err);
  assert.equal(readFileSync(file, 'utf8'), '# Plan\n');
});
