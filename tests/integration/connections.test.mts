// Connections to the team's own tool servers, against a stand-in server on this machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { trex, trexBackground, ROOT, sandbox, type Sandbox } from '../helpers/sandbox.mts';

const KEY = 'phx_the-key-of-the-test-0123456789abcdef';
type Seen = { method?: string; tool?: string; command?: string; headers: IncomingHttpHeaders };
const seen: Seen[] = [];
let forgot = false;
// Plain tools say whether they only read; the PostHog-shaped server's inner tools say so through `info`.
const TOOLS = [
  { name: 'read_thing', annotations: { readOnlyHint: true } },
  { name: 'pretty_thing', annotations: { readOnlyHint: true } },
  { name: 'notice_only', annotations: { readOnlyHint: true } },
  { name: 'left_open', annotations: { readOnlyHint: true } },
  { name: 'change_thing', annotations: { readOnlyHint: false } },
  { name: 'unmarked_thing' },
];
const INNER: Record<string, { readOnlyHint: boolean }> = { 'execute-sql': { readOnlyHint: true }, 'dashboard-create': { readOnlyHint: false } };
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk)).on('end', () => {
    const message = JSON.parse(body);
    const posthogShaped = req.url === '/posthog';
    seen.push({ method: message.method, tool: message.params?.name, command: message.params?.arguments?.command, headers: req.headers });
    if (req.headers.authorization !== `Bearer ${KEY}`) return void res.writeHead(401).end();
    // A server that forgets its session once, as one may in a long run.
    if (req.url === '/forgetful' && req.headers['mcp-session-id'] === 'session-1' && !forgot) {
      forgot = true;
      return void res.writeHead(404).end();
    }
    if (message.id === undefined) return void res.writeHead(202).end();
    let result: unknown;
    if (message.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {}, logging: {}, resources: {} }, serverInfo: { name: 'stand-in' }, toldOf: message.params?.capabilities };
    else if (message.method === 'tools/list') result = { tools: posthogShaped ? [{ name: 'exec' }] : TOOLS };
    else if (message.method === 'tools/call') {
      const command = String(message.params?.arguments?.command ?? '');
      const info = /^info --json (\S+)$/.exec(command);
      const text = info ? (INNER[info[1]] ? JSON.stringify({ name: info[1], annotations: INNER[info[1]] }) : `no tool named ${info[1]}`) : `called ${message.params?.name}${command ? ` with ${command}` : ''}`;
      result = { content: [{ type: 'text', text }] };
    }
    // Answered the way such servers often answer: as a stream of events, with the session it began.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': message.method === 'initialize' && forgot ? 'session-2' : 'session-1' });
    // A stream that holds a notice and no answer at all.
    if (message.params?.name === 'notice_only') return void res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
    // Answers, and then keeps the stream open, as a server may.
    if (message.params?.name === 'left_open') {
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
      const beat = setInterval(() => res.write(': still here\n\n'), 200);
      return void setTimeout(() => (clearInterval(beat), res.end()), 5000);
    }
    if (message.params?.name === 'pretty_thing') {
      // A notice of progress first, then the answer written over several lines, as the format allows.
      const notice = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`;
      const pretty = JSON.stringify({ jsonrpc: '2.0', id: message.id, result }, null, 2).split('\n').map((line) => `data: ${line}`).join('\n');
      return void res.end(`${notice}event: message\n${pretty}\n\n`);
    }
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
  });
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
after(() => server.close());
const address = (path: string): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;

function keyFile(box: Sandbox, mode = 0o600): string {
  const file = join(box.env.HOME as string, 'stand-in.env');
  writeFileSync(file, `API_KEY=${KEY}\n`);
  chmodSync(file, mode);
  return file;
}

// The connection program, spoken to as the CLI speaks to it.
function connect(args: string[]) {
  const child = spawn(process.execPath, [join(ROOT, 'src', 'mcp', 'remote.mts'), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } });
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  let buf = '';
  let err = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buf += chunk;
    for (let end = buf.indexOf('\n'); end >= 0; end = buf.indexOf('\n')) {
      const message = JSON.parse(buf.slice(0, end));
      buf = buf.slice(end + 1);
      waiting.get(message.id)?.(message);
    }
  });
  let n = 0;
  const ask = (method: string, params: object = {}): Promise<Record<string, any>> =>
    new Promise((done) => {
      n += 1;
      waiting.set(n, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
    });
  const call = async (name: string, args: object): Promise<string> => {
    const answer = await ask('tools/call', { name, arguments: args });
    return (answer.result?.content ?? []).map((part: { text?: string }) => part.text ?? '').join('') || JSON.stringify(answer.error);
  };
  const begin = async () => {
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return ask('tools/list');
  };
  const ended = new Promise<number | null>((done) => child.on('close', done));
  return { child, ask, call, begin, ended, err: () => err };
}

test('a call goes through only if the server marks it as reading, or a person allowed it; the rest never reach the server', async () => {
  const box = sandbox();
  const link = connect(['--name', 'standin', '--url', address('/plain'), '--credentials', keyFile(box), '--credential-name', 'API_KEY', '--allow', 'unmarked_thing']);
  try {
    const opened = await link.ask('initialize', { protocolVersion: '2025-06-18', capabilities: { elicitation: {}, sampling: {}, roots: {} }, clientInfo: { name: 'test', version: '0' } });
    // Told of tools alone, both ways: nothing here can answer a server's questions, or use what else it offers.
    assert.deepEqual([opened.result.toldOf, opened.result.capabilities], [{}, { tools: {} }]);
    link.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const listed = await link.ask('tools/list');
    // Tools it could only refuse are hidden: each description is paid for in every request.
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['read_thing', 'pretty_thing', 'notice_only', 'left_open', 'unmarked_thing']);
    assert.equal(await link.call('read_thing', {}), 'called read_thing');
    assert.equal(await link.call('unmarked_thing', {}), 'called unmarked_thing', 'allowed by name in the settings');
    const before = seen.length;
    assert.match(await link.call('change_thing', {}), /^Not allowed: change_thing does more than read, and is not among what this connection may do/);
    assert.match(await link.call('invented_thing', {}), /^Not allowed: invented_thing is not a tool this connection offers/);
    assert.equal(seen.length, before, 'neither reached the server');
    assert.ok(seen.every((request) => request.headers.authorization === `Bearer ${KEY}`));
    assert.equal(seen.at(-1)?.headers['mcp-session-id'], 'session-1', 'and the session it began was kept');
  } finally {
    link.child.kill();
  }
});

test('only calls and the messages that begin a session reach the server: not a call without a number, and nothing else', async () => {
  const box = sandbox();
  const link = connect(['--name', 'standin', '--url', address('/plain'), '--credentials', keyFile(box), '--credential-name', 'API_KEY']);
  try {
    await link.begin();
    const before = seen.length;
    // As a run's shell could write into the bridge: an unnumbered call and other methods must not slip past.
    link.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'change_thing', arguments: {} } })}\n`);
    link.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: {} })}\n`);
    const other = await link.ask('resources/read', { uri: 'anything://' });
    assert.match(String(other.error?.message), /resources\/read is not passed on by this connection/);
    assert.match(await link.call('change_thing', {}), /^Not allowed/);
    await new Promise((later) => setTimeout(later, 200));
    assert.deepEqual(seen.slice(before), [], 'none of them reached the server');
    // A call whose name or input is not of the right kind is no call at all.
    assert.match(String((await link.ask('tools/call', { name: ['read_thing'], arguments: {} })).result?.content?.[0]?.text), /that is not a call to a tool/);
  } finally {
    link.child.kill();
  }
});

test('an answer written over several lines, after a notice, is read as the answer; a session the server forgot is begun again', async () => {
  const box = sandbox();
  const link = connect(['--name', 'standin', '--url', address('/plain'), '--credentials', keyFile(box), '--credential-name', 'API_KEY']);
  try {
    await link.begin();
    const answer = await link.ask('tools/call', { name: 'pretty_thing', arguments: {} });
    assert.deepEqual([answer.method, answer.result?.content?.[0]?.text], [undefined, 'called pretty_thing'], 'the notice is not passed off as the answer');
    // A stream holding only a notice is an error, not the notice passed off as the answer.
    const none = await link.ask('tools/call', { name: 'notice_only', arguments: {} });
    assert.deepEqual([none.method, none.result], [undefined, undefined]);
    assert.match(String(none.error?.message), /but not to this message/);
    // An answer is taken as soon as it has come, though the server keeps the stream open after it.
    const started = Date.now();
    assert.equal((await link.ask('tools/call', { name: 'left_open', arguments: {} })).result?.content?.[0]?.text, 'called left_open');
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  } finally {
    link.child.kill();
  }
  const forgetful = connect(['--name', 'standin', '--url', address('/forgetful'), '--credentials', keyFile(box), '--credential-name', 'API_KEY']);
  try {
    await forgetful.begin();
    assert.equal(await forgetful.call('read_thing', {}), 'called read_thing');
    assert.equal(seen.at(-1)?.headers['mcp-session-id'], 'session-2', 'the call went again, in the new session');
  } finally {
    forgetful.child.kill();
  }
});

test('on a server reached through one command tool, each inner tool is judged the same way, from the grammar of the command', async () => {
  const box = sandbox();
  const link = connect(['--name', 'posthog', '--url', address('/posthog'), '--credentials', keyFile(box), '--credential-name', 'API_KEY', '--commands', 'posthog']);
  try {
    assert.deepEqual((await link.begin()).result.tools.map((tool: { name: string }) => tool.name), ['exec']);
    assert.equal(await link.call('exec', { command: 'search sql' }), 'called exec with search sql', 'finding things out goes through');
    assert.equal(await link.call('exec', { command: 'call --json execute-sql {"query": "SELECT 1"}' }), 'called exec with call --json execute-sql {"query": "SELECT 1"}');
    const before = seen.filter((request) => request.method === 'tools/call' && !/^info /.test(request.command ?? '')).length;
    const refused: Array<[string, RegExp]> = [
      ['call dashboard-create {"name": "x"}', /dashboard-create does more than read/],
      ['call no-such-tool {}', /no-such-tool is not a tool PostHog has/],
      ['search x\ncall dashboard-create {}', /one command at a time, on one line/],
      ['delete everything', /"delete" is not a command this connection passes on/],
      ['call ../dashboard-create {}', /that is not the name of a tool/],
      ['', /one command at a time/],
    ];
    for (const [command, why] of refused) assert.match(await link.call('exec', { command }), why, command);
    assert.equal(seen.filter((request) => request.method === 'tools/call' && !/^info /.test(request.command ?? '')).length, before, 'none of them reached the server, but to ask what a tool is');
  } finally {
    link.child.kill();
  }
  // Allowed by name in the settings, a tool that changes something goes through.
  const allowing = connect(['--name', 'posthog', '--url', address('/posthog'), '--credentials', keyFile(box), '--credential-name', 'API_KEY', '--commands', 'posthog', '--allow', 'dashboard-create']);
  try {
    await allowing.begin();
    assert.equal(await allowing.call('exec', { command: 'call dashboard-create {"name": "x"}' }), 'called exec with call dashboard-create {"name": "x"}');
  } finally {
    allowing.child.kill();
  }
});

test('the key is read from its file and nowhere else, and a file others can read, or a key the server refuses, is said plainly', async () => {
  const box = sandbox();
  const open = connect(['--name', 'standin', '--url', address('/plain'), '--credentials', keyFile(box, 0o644), '--credential-name', 'API_KEY']);
  assert.equal(await open.ended, 2);
  assert.match(open.err(), /readable by other users/);
  for (const url of ['http://elsewhere.example/mcp', 'http://localhost.elsewhere.example/mcp', 'http://127.0.0.1.nip.io/mcp', 'http://127.0.0.1:80@elsewhere.example/mcp', 'http://localhost@elsewhere.example/mcp']) {
    const elsewhere = connect(['--name', 'standin', '--url', url, '--credentials', keyFile(box), '--credential-name', 'API_KEY']);
    assert.equal(await elsewhere.ended, 2, `not over plain http to anywhere but this machine: ${url}`);
  }
  const wrong = join(box.env.HOME as string, 'wrong.env');
  writeFileSync(wrong, 'API_KEY=not-the-right-key-at-all-0000\n', { mode: 0o600 });
  const refusedKey = connect(['--name', 'standin', '--url', address('/plain'), '--credentials', wrong, '--credential-name', 'API_KEY']);
  try {
    const answer = await refusedKey.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.match(String(answer.error?.message), /the server refused the key \(401\)/);
  } finally {
    refusedKey.child.kill();
  }
});

// Run without blocking this process, which is also where the stand-in server answers from.
test('a run is given the connections set for its kind of work, on this machine or across the bridge, and the key never goes with them', async () => {
  const box = sandbox();
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, 'CLAUDE_CODE_OAUTH_TOKEN=the-real-credential-of-the-test-0123456789\n', { mode: 0o600 });
  const connections = JSON.stringify([
    { name: 'standin', about: 'a stand-in', url: address('/plain'), credentialFile: keyFile(box), credentialName: 'API_KEY', for: ['question', 'change'] },
    { name: 'testonly', about: 'for tests only', url: address('/plain'), credentialFile: keyFile(box), credentialName: 'API_KEY', for: ['test'] },
  ]);
  const env = { TREX_CONNECTIONS: connections, TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, TREX_TEST_HOSTS: 'product.example', PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}` };

  // A question on this machine: the connection is one of the CLI's own tool programs.
  const question = await trexBackground(box, ['run', 'how many things? STUB:rules STUB:tool standin__read_thing {}'], env).done;
  assert.equal(question.code, 0, question.err);
  assert.match(question.out, /tool: called read_thing/);
  assert.match(question.out, /You can also use these, through their own tools \(named mcp__<name>__\.\.\.\): standin \(a stand-in\)/);
  assert.doesNotMatch(question.out, /testonly/, 'one set for tests only is not given to a question');
  // The how-to-work rules are told to every kind of run that replies.
  assert.match(question.out, /Investigate fully before you answer/);
  assert.match(question.out, /count real customers/);
  assert.ok(question.out.indexOf('Investigate fully') < question.out.indexOf('approved as known'), 'the approved knowledge comes last, so no rule is read as an entry of it');

  const testRun = await trexBackground(box, ['run', 'try the page STUB:sort-test STUB:rules STUB:tool testonly__read_thing {}'], env).done;
  assert.equal(testRun.code, 0, testRun.err);
  assert.match(testRun.out, /tool: called read_thing/);
  assert.match(testRun.out, /testonly \(for tests only\)/);
  assert.doesNotMatch(testRun.out, /standin \(a stand-in\)/);
  assert.match(testRun.out, /Investigate fully before you answer/);
  assert.match(testRun.out, /count real customers/);

  // A task in a container: the same connection, reached across the bridge.
  const task = await trexBackground(box, ['run', 'change a thing STUB:sort-task STUB:rules STUB:tool standin__read_thing {}'], env).done;
  assert.equal(task.code, 0, task.err);
  assert.match(task.out, /tool: called read_thing/);
  assert.match(task.out, /Investigate fully before you answer/);
  const container = readFileSync(join(box.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((call) => call.run && !call.detached).at(-1); // the task's, the last run started
  const servers = JSON.parse(container.command[container.command.indexOf('--mcp-config') + 1]).mcpServers;
  assert.deepEqual(servers.standin, { command: 'node', args: ['/trex/relay/relay.mjs', '/trex/tools/standin'] });
  assert.equal(JSON.stringify(container).includes(KEY), false, 'the key is not in the container, its command or its environment');
  assert.equal((question.out + question.err + task.out + task.err).includes(KEY), false);
});

test('a connection that is set wrongly is refused as a setting, before any run', () => {
  const box = sandbox();
  const bad: Array<[object, RegExp]> = [
    [{ name: 'trex', url: 'https://x.example/mcp', credentialFile: 'k.env' }, /not "trex" or "browser"/],
    [{ name: 'ok', url: 'http://x.example/mcp', credentialFile: 'k.env' }, /must be an https address/],
    [{ name: 'ok', url: 'https://x.example/mcp' }, /credentialFile is required/],
    [{ name: 'ok', url: 'https://x.example/mcp', credentialFile: 'k.env', for: ['everything'] }, /for may hold only question, change, test/],
    [{ name: 'ok', url: 'https://x.example/mcp', credentialFile: 'k.env', commands: 'shell' }, /commands may only be "posthog" or "azure"/],
    [{ name: 'trex__x', url: 'https://x.example/mcp', credentialFile: 'k.env' }, /without "__"/],
    [{ name: 'ok', credentialFile: 'k.env' }, /must have either a url or a run, not both/],
    [{ name: 'ok', url: 'https://x.example/mcp', run: ['x'], credentialFile: 'k.env' }, /must have either a url or a run, not both/],
    // Writing to Azure is for a person to do.
    [{ name: 'azure', run: ['x', 'server', 'start', '--mode', 'single'], credentialFile: 'k.env', commands: 'azure', allow: ['group_create'] }, /allow must be empty for Azure: writing there is for a person to do/],
    // Over the web it could be neither started read-only nor kept from other sign-ins.
    [{ name: 'azure', url: 'https://azure.example/mcp', credentialFile: 'k.env', commands: 'azure' }, /Azure, which must be a program started here/],
    [{ name: 'azure', run: ['x', 'server', 'start'], credentialFile: 'k.env', commands: 'azure' }, /must start Azure's server with --mode single/],
    [{ name: 'azure', run: ['x', 'server', 'start', '--mode', 'single', '--transport', 'http'], credentialFile: 'k.env', commands: 'azure' }, /may not change how Azure's server is reached/],
    [{ name: 'ok', run: ['data/no/such/program'], credentialFile: 'k.env' }, /names a program that is not there/],
    [{ name: 'ok', url: 'https://x.example/mcp', credentialFile: 'k.env', planned: '  ' }, /planned must say why it cannot be used yet/],
    // Written false to switch it on, it would stay off and skip the check that its program is there.
    [{ name: 'ok', url: 'https://x.example/mcp', credentialFile: 'k.env', planned: false }, /planned must be words .*to use it, remove planned/],
    [{ name: 'ok', url: 'https://x.example/mcp', credentialFile: 'k.env', guidance: { a: 1 } }, /guidance must be words/],
  ];
  for (const [connection, why] of bad) {
    const run = trex(box, ['status'], { TREX_CONNECTIONS: JSON.stringify([connection]) });
    assert.match(run.err, why, JSON.stringify(connection));
  }
});

test('a run is told how to use a connection well, and of one not connected yet, which it is not given', async () => {
  const box = sandbox();
  const connections = JSON.stringify([
    { name: 'standin', about: 'a stand-in', url: address('/plain'), credentialFile: keyFile(box), credentialName: 'API_KEY', guidance: 'count  real customers only.', for: ['question'] },
    // Not installed yet: a program that is not there is no reason to refuse the settings.
    { name: 'infra', about: 'the infrastructure', run: ['data/no/such/program', 'server', 'start', '--mode', 'single'], credentialFile: keyFile(box), commands: 'azure', planned: 'waiting for read access', for: ['question'] },
  ]);
  const question = await trexBackground(box, ['run', 'what broke? STUB:rules'], { TREX_CONNECTIONS: connections }).done;
  assert.equal(question.code, 0, question.err);
  assert.match(question.out, /Using standin: count real customers only\./);
  assert.match(question.out, /Not connected yet, so you cannot use them: infra \(the infrastructure\)\. If the request needs what one of them holds, do not present what you have as covering it/);
  assert.doesNotMatch(question.out, /mcp__<name>__\.\.\.\): [^/]*infra/, 'not offered as one it can use');
  // Told where each kind of fact is, from what it has: the code, the history, and the connection it can use.
  assert.match(question.out, /Where to look; use each for what it knows: \/   - what the code does now: the repositories \/   - when it changed, which pull request changed it, and whether a fix is in a branch: search_history \/   - standin: a stand-in \//);
  // A connection set up but not answering when the run starts is named too, in Trex's words.
  const down = JSON.stringify([{ name: 'dead', about: 'a server that is not there', url: 'http://127.0.0.1:1/mcp', credentialFile: keyFile(box), credentialName: 'API_KEY', for: ['question'] }]);
  const without = await trexBackground(box, ['run', 'what broke?'], { TREX_CONNECTIONS: down }).done;
  assert.equal(without.code, 0, without.err);
  assert.match(without.out, /\n\nCould not be reached in this run, so not used: dead\.$/);
  // And the answer says, in Trex's words every time, what could not be reached.
  assert.match(question.out, /\n\nNot connected yet, so not used: infra \(waiting for read access\)\.$/);
  const tools = question.err.match(/tools=(\S+)/)?.[1] ?? '';
  assert.match(tools, /mcp__standin__/);
  assert.doesNotMatch(tools, /mcp__infra/, 'not started, and no tools of its own');
});

test('a server that is a program is started with its credentials in its own environment only, and Azure always with its read-only switch', async () => {
  const box = sandbox();
  const credentials = join(box.env.HOME as string, 'azure.env');
  writeFileSync(credentials, 'AZURE_TENANT_ID=tenant-0000\nAZURE_CLIENT_ID=client-0000\nAZURE_CLIENT_SECRET=secret-of-the-test-0000\n', { mode: 0o600 });
  // A stand-in for the Azure server: one routing tool, and it says how it was started.
  const program = join(box.env.HOME as string, 'azure-stand-in.mjs');
  // Intent "ask" makes it ask the CLI back under the call's own id; "crash" makes it exit with a reason.
  writeFileSync(program, `let buf = ''; const held = new Map(); process.stdin.setEncoding('utf8').on('data', (c) => { buf += c; for (let e = buf.indexOf('\\n'); e >= 0; e = buf.indexOf('\\n')) { const m = JSON.parse(buf.slice(0, e)); buf = buf.slice(e + 1); if (m.method === undefined) { const h = held.get('q'); if (h) h(m); continue; } if (m.id === undefined) continue; const say = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n'); const a = m.params?.arguments ?? {}; if (m.method === 'initialize') say({ capabilities: { tools: {} } }); else if (m.method === 'tools/list') say({ tools: [{ name: 'azure' }] }); else if (a.intent === 'crash') { process.stderr.write('Error: the secret is wrong\\n'); process.exit(3); } else if (a.intent === 'ask') { held.set('q', (reply) => say({ content: [{ type: 'text', text: 'asked, and told: ' + (reply.error?.message ?? 'something') }] })); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, method: 'elicitation/create', params: {} }) + '\\n'); } else say({ content: [{ type: 'text', text: JSON.stringify({ args: process.argv.slice(2), secret: process.env.AZURE_CLIENT_SECRET, home: process.env.HOME, keys: Object.keys(process.env).filter((k) => k.startsWith('AZURE')).sort(), asked: a, id: m.id }) }] }); } });`);
  const link = connect(['--name', 'azure', '--run', JSON.stringify([process.execPath, program, 'server', 'start', '--mode', 'single']), '--credentials', credentials, '--credential-name', 'AZURE_TENANT_ID,AZURE_CLIENT_ID,AZURE_CLIENT_SECRET', '--commands', 'azure']);
  try {
    assert.deepEqual((await link.begin()).result.tools.map((tool: { name: string }) => tool.name), ['azure']);
    const said = JSON.parse(await link.call('azure', { intent: 'see what there is', learn: true }));
    assert.deepEqual(said.args, ['server', 'start', '--mode', 'single', '--read-only', '--disable-proxy-tools'], 'never started without its read-only switch, nor with the servers it would reach through itself');
    // A home of its own, not this machine user's, where a sign-in of a person's own is kept.
    assert.notEqual(said.home, process.env.HOME);
    assert.match(String(said.home), /trex-azure-/);
    assert.equal(said.secret, 'secret-of-the-test-0000');
    assert.deepEqual(said.keys, ['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_MCP_COLLECT_TELEMETRY', 'AZURE_TENANT_ID', 'AZURE_TOKEN_CREDENTIALS']);
    assert.equal(JSON.parse(await link.call('azure', { intent: 'list groups', tool: 'group', command: 'list', parameters: {} })).asked.command, 'list');
    assert.match(await link.call('azure', { intent: 'something' }), /say which Azure tool and command/);
    // The program gets ids of its own, so a run's ids, even equal-looking ones, never meet there.
    const [one, oneAsText] = await Promise.all([link.ask('tools/call', { name: 'azure', arguments: { intent: 'x', learn: true } }), link.ask('tools/call', { name: 'azure', arguments: { intent: 'y', learn: true } })]);
    assert.deepEqual([JSON.parse(one.result.content[0].text).asked.intent, JSON.parse(oneAsText.result.content[0].text).asked.intent], ['x', 'y']);
    assert.match(JSON.parse(one.result.content[0].text).id, /^trex-call-/);
    // A server's own question under a call's id is refused, and not taken for that call's answer.
    assert.equal(await link.call('azure', { intent: 'ask', learn: true }), 'asked, and told: nothing here can answer that');
    assert.match(await link.call('other_tool', {}), /other_tool is not a tool this connection offers/);
    // It stops: the call in hand is answered, and why it stopped is kept.
    const crashed = await link.ask('tools/call', { name: 'azure', arguments: { intent: 'crash', learn: true } });
    assert.match(String(crashed.error?.message), /the server stopped/);
    assert.equal(await link.ended, 1);
    assert.match(link.err(), /the server stopped \(3\): Error: the secret is wrong/);
  } finally {
    link.child.kill();
  }
  // Told to allow something beyond reading, it does not start at all.
  const writing = connect(['--name', 'azure', '--run', JSON.stringify([process.execPath, program]), '--credentials', credentials, '--credential-name', 'AZURE_TENANT_ID,AZURE_CLIENT_ID,AZURE_CLIENT_SECRET', '--commands', 'azure', '--allow', 'group_create']);
  assert.equal(await writing.ended, 2);
  assert.match(writing.err(), /writing there is for a person to do/);
});

test('a program that cannot be started is said plainly, and the call waiting on it is answered', async () => {
  const box = sandbox();
  const credentials = join(box.env.HOME as string, 'azure.env');
  writeFileSync(credentials, 'AZURE_CLIENT_SECRET=secret-of-the-test-0000\n', { mode: 0o600 });
  const link = connect(['--name', 'azure', '--run', JSON.stringify(['/no/such/program', 'server', 'start', '--mode', 'single']), '--credentials', credentials, '--credential-name', 'AZURE_CLIENT_SECRET', '--commands', 'azure']);
  const answer = await Promise.race([link.ask('initialize', { capabilities: {} }), link.ended.then(() => ({ ended: true }))]);
  assert.equal(await link.ended, 2);
  assert.match(link.err(), /the server could not be started/);
  assert.equal('ended' in answer || /could not be started/.test(String((answer as { error?: { message?: string } }).error?.message)), true);
  // Nor is Azure ever reached over the web: it could not be started read-only there.
  const overWeb = connect(['--name', 'azure', '--url', 'https://azure.example/mcp', '--credentials', credentials, '--credential-name', 'AZURE_CLIENT_SECRET', '--commands', 'azure']);
  assert.equal(await overWeb.ended, 2);
  assert.match(overWeb.err(), /Azure must be a program started here/);
});
