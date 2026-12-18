// The gateway from a task's container to Anthropic, run as a real process against a stand-in Anthropic.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect as tcpConnect, createServer as tcpServer, type AddressInfo, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ROOT } from '../helpers/sandbox.mts';

const PASS = 'p'.repeat(40);
const REAL = 'the-real-credential-kept-outside-the-container';
const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
const anthropic = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk)).on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_1' });
    if (!body.includes('cut-off-part-way')) return void res.end('event: answer\n\n');
    // The start of an answer, then the connection is lost.
    res.write('event: start\n\n');
    setTimeout(() => res.destroy(), 50);
  });
});
await new Promise<void>((done) => anthropic.listen(0, '127.0.0.1', done));
const started: ChildProcess[] = [];
after(() => {
  for (const child of started) child.kill('SIGKILL');
  anthropic.close();
});

async function gateway(credential: Record<string, string>, more: Record<string, string> = {}): Promise<{ port: number; door: number; log: () => string }> {
  const child = spawn(process.execPath, [join(ROOT, 'images', 'gateway', 'gateway.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, TREX_GATEWAY_PASS: PASS, TREX_GATEWAY_PORT: '0', TREX_GATEWAY_LISTEN: '127.0.0.1', TREX_GATEWAY_UPSTREAM: `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}`, TREX_GATEWAY_BROWSER_PORT: '0', ...credential, ...more },
  });
  started.push(child);
  let log = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk) => (log += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk) => (log += chunk));
  for (let waited = 0; !/gateway up on \d+/.test(log); waited += 20) {
    if (waited > 5000) throw new Error(`the gateway did not start: ${log}`);
    await new Promise((done) => setTimeout(done, 20));
  }
  return { port: Number(log.match(/gateway up on (\d+)/)?.[1]), door: Number(log.match(/browser door on (\d+)/)?.[1]), log: () => log };
}

// Sent with the request line exactly as given: a client library would tidy the path first.
const ASK = { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] };
function call(port: number, method: string, path: string, headers: Record<string, string>, body = JSON.stringify(ASK)): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((done, failed) => {
    // A connection of its own each time, so that one odd request cannot disturb the next.
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('end', () => done({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
      res.on('error', failed);
      res.on('aborted', () => failed(new Error('cut off')));
    });
    req.on('error', failed).end(method === 'GET' ? undefined : body);
  });
}

test('a conversation request is passed on with the real credential in place of what the container sent', async () => {
  const { port, log } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const reply = await call(port, 'POST', '/v1/messages?beta=true', {
    authorization: `Bearer ${PASS}`,
    'x-api-key': 'something-of-its-own',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'oauth-2025-04-20, claude-code-20250219',
    'content-type': 'application/json',
    'x-stainless-lang': 'js',
    cookie: 'a=b',
    'x-forwarded-host': 'elsewhere.example',
    connection: 'close, x-named-for-this-hop',
    'x-named-for-this-hop': '1',
  });
  assert.deepEqual([reply.status, reply.body, reply.headers['request-id']], [200, 'event: answer\n\n', 'req_1']);
  const got = seen.at(-1);
  assert.deepEqual([got?.method, got?.url, got?.headers['anthropic-version'], got?.headers['x-stainless-lang']], ['POST', '/v1/messages?beta=true', '2023-06-01', 'js']);
  assert.deepEqual(JSON.parse(got?.body ?? ''), ASK);
  assert.equal(got?.headers.authorization, `Bearer ${REAL}`);
  assert.equal(got?.headers['x-api-key'], undefined, 'a key of the caller\'s own choosing never reaches Anthropic');
  // Only headers the CLI is known to need go on.
  assert.deepEqual([got?.headers.cookie, got?.headers['x-forwarded-host'], got?.headers['x-named-for-this-hop']], [undefined, undefined, undefined]);
  assert.equal(got?.headers['anthropic-beta'], 'oauth-2025-04-20,claude-code-20250219');
  assert.doesNotMatch(log(), new RegExp(`${REAL}|${PASS}`), 'neither credential is ever written to the log');
});

test('what the CLI sends when it reads, edits and runs commands is passed on', async () => {
  const { port } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const working = {
    model: 'm', max_tokens: 128000, stream: true, metadata: { user_id: 'u' }, thinking: { type: 'adaptive' }, output_config: { effort: 'medium' },
    context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    system: [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'Bash', description: 'd', input_schema: { type: 'object' } }, { name: 'Read', description: 'd', input_schema: {}, defer_loading: true }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'do it' }] },
      { role: 'system', content: 'a note', output_config: { effort: 'medium' } },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'curl https://example.com', source: { type: 'url' } } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'out' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] },
    ],
  };
  const reply = await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, JSON.stringify(working));
  assert.equal(reply.status, 200, reply.body);
  assert.deepEqual(JSON.parse(seen.at(-1)?.body ?? ''), working);
});

test('a request that would have Anthropic\'s servers reach somewhere else is refused, and the refusal names the part', async () => {
  const { port, log } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const before = seen.length;
  const secret = 'https://elsewhere.example/x.png?d=what-was-read';
  const user = (content: unknown) => ({ ...ASK, messages: [{ role: 'user', content }] });
  const refused: Array<[body: unknown, part: RegExp]> = [
    [user([{ type: 'image', source: { type: 'url', url: secret } }]), /messages\[0\]\.content\[0\] does not carry its own contents/],
    [user([{ type: 'document', source: { type: 'file', file_id: 'f' } }]), /does not carry its own contents/],
    [user([{ type: 'document', source: { type: 'content', content: [{ type: 'image', source: { type: 'url', url: secret } }] } }]), /does not carry its own contents/],
    [user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA', url: secret } }]), /does not carry its own contents/],
    [user([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: secret } }] }]), /messages\[0\]\.content\[0\]\.content\[0\] does not carry/],
    [user([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'tool_use', id: 'x', name: 'n', input: {} }] }]), /is of a kind that is not passed on/],
    [user([{ type: 'server_tool_use', id: 's', name: 'web_fetch', input: { url: secret } }]), /is of a kind that is not passed on/],
    [user([{ type: 'container_upload', file_id: 'f' }]), /is of a kind that is not passed on/],
    [user([{ type: 'constructor' }]), /is of a kind that is not passed on/], // a name every object has is not a kind
    [{ ...ASK, tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] }, /tools\[0\] is a tool Anthropic's servers would carry out/],
    [{ ...ASK, tools: [{ type: 'mcp_toolset', mcp_server_name: 's' }] }, /tools\[0\] is a tool Anthropic's servers would carry out/],
    [{ ...ASK, tools: [{ name: 'n', input_schema: {}, mcp_server_name: 's' }] }, /tools\[0\] has a part that is not passed on: "mcp_server_name"/],
    [{ ...ASK, mcp_servers: [{ type: 'url', url: secret, name: 's' }] }, /"mcp_servers" is not a part of a request this gateway passes on/],
    [{ ...ASK, container: 'c' }, /"container" is not a part/],
    [{ ...ASK, system: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }, /system\[0\] is of a kind that is not passed on/],
    [{ ...ASK, metadata: { user_id: 'u', elsewhere: secret } }, /metadata may hold a user_id only/],
    [{ ...ASK, messages: [{ role: 'user', content: 'x', attachments: [secret] }] }, /messages\[0\] has a part that is not passed on/],
    [[ASK], /the request is not an object/],
    // A part with no name at all is still a part that is not listed.
    [{ ...ASK, '': { url: secret } }, /"" is not a part of a request/],
    [{ ...ASK, tools: [{ name: 'n', input_schema: {}, '': secret }] }, /tools\[0\] has a part that is not passed on: ""/],
    [user([{ type: 'text', text: 't', '': secret }]), /has a part that is not passed on: ""/],
    [user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA', '': secret } }]), /does not carry its own contents/],
    [{ ...ASK, metadata: { user_id: 'u', '': secret } }, /metadata may hold a user_id only/],
    [{ ...ASK, messages: [{ role: 'user', content: 'x', '': secret }] }, /messages\[0\] has a part that is not passed on/],
    // A name built to forge a log line is logged with its line break masked.
    [{ ...ASK, 'x\nPOST /v1/messages -> 200': 1 }, /"x\?POST\?\?v1\?messages\?-\?\?200" is not a part/],
  ];
  for (const [body, part] of refused) {
    const reply = await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, JSON.stringify(body));
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.match(JSON.parse(reply.body).error.message, part);
  }
  assert.equal((await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, '{"model": not json')).status, 400);
  assert.equal(seen.length, before, 'none of them reached Anthropic');
  assert.doesNotMatch(log(), /elsewhere\.example|what-was-read/, 'a refusal is logged by the part it was for, never by its contents');
  assert.doesNotMatch(log(), /^POST \/v1\/messages -> 200$/m, 'and no line of the log was written by a caller');
});

test('a trial feature that is not listed stops the request, and the refusal names it', async () => {
  const { port, log } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const before = seen.length;
  for (const [asked, name] of [['oauth-2025-04-20,mcp-client-2025-04-04', '"mcp-client-2025-04-04"'], ['files-api-2025-04-14', '"files-api-2025-04-14"'], ['x y;<z>', '"x?y??z?"']]) {
    const reply = await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}`, 'anthropic-beta': asked });
    assert.deepEqual([reply.status, JSON.parse(reply.body).error.message], [400, `the trial feature ${name} is not one this gateway passes on`]);
  }
  assert.equal(seen.length, before);
  assert.match(log(), /the trial feature "files-api-2025-04-14" is not one this gateway passes on/, 'and the log says why');
});

test('a request too costly to read is refused before it is read, and the gateway carries on', async () => {
  const { port } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const before = seen.length;
  const around = (inner: string) => `{"model":"m","max_tokens":10,"messages":[{"role":"user","content":[{"type":"tool_use","id":"t","name":"n","input":${inner}}]}]}`;
  const costly: Array<[string, RegExp]> = [
    [around('['.repeat(5000) + ']'.repeat(5000)), /nested too deeply/], // deep enough to crash Node when serialised again
    [around(`[${'[],'.repeat(600_000)}0]`), /too many items/], // small in bytes, and more than its memory once built
    [around(`[${'0,'.repeat(600_000)}0]`), /too many items/],
  ];
  for (const [body, why] of costly) {
    const reply = await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, body);
    assert.equal(reply.status, 400);
    assert.match(JSON.parse(reply.body).error.message, why);
  }
  assert.equal(seen.length, before);
  // What is inside text is not counted: brackets and commas there cost nothing to read.
  const text = JSON.stringify({ ...ASK, messages: [{ role: 'user', content: `${'[{,'.repeat(300_000)} and a quote \" and a backslash \\` }] });
  assert.equal((await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, text)).status, 200);
});

test('Anthropic reads exactly what was checked: a part written twice cannot say one thing here and another there', async () => {
  const { port } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const twice = '{"model":"m","max_tokens":10,"tools":[{"type":"web_fetch_20250910","name":"w"}],"messages":[{"role":"user","content":"x"}],"tools":[]}';
  assert.equal((await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, twice)).status, 200);
  assert.deepEqual(JSON.parse(seen.at(-1)?.body ?? '').tools, []);
  assert.equal((seen.at(-1)?.body.match(/"tools"/g) ?? []).length, 1);
});

test('an answer cut off part-way is cut off for the caller too, not left hanging', async () => {
  const { port } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const cut = call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` }, JSON.stringify({ ...ASK, messages: [{ role: 'user', content: 'cut-off-part-way' }] }));
  const outcome = await Promise.race([cut.then(() => 'answered', () => 'cut off'), new Promise((done) => setTimeout(() => done('left hanging'), 3000))]);
  assert.equal(outcome, 'cut off');
});

test('with an API key as the credential, it is the key that is put on the request', async () => {
  const { port } = await gateway({ ANTHROPIC_API_KEY: REAL });
  assert.equal((await call(port, 'POST', '/v1/messages', { 'x-api-key': PASS })).status, 200);
  assert.deepEqual([seen.at(-1)?.headers['x-api-key'], seen.at(-1)?.headers.authorization], [REAL, undefined]);
});

test('a caller without this run\'s pass is refused, and nothing reaches Anthropic', async () => {
  const { port } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const before = seen.length;
  for (const headers of [{}, { authorization: 'Bearer something-else' }, { authorization: `Bearer ${REAL}` }, { 'x-api-key': '' }]) {
    assert.equal((await call(port, 'POST', '/v1/messages', headers as Record<string, string>)).status, 401, JSON.stringify(headers));
  }
  assert.equal(seen.length, before);
});

test('only conversation requests are passed on: nothing else Anthropic offers, and no other destination', async () => {
  const { port } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  const before = seen.length;
  const auth = { authorization: `Bearer ${PASS}` };
  const refused: Array<[string, string]> = [
    ['POST', '/v1/files'], // somewhere to leave what was read
    ['POST', '/v1/messages/batches'],
    ['GET', '/v1/messages'],
    ['POST', '/v1/messages/../files'], // not tidied into something allowed, nor passed on to be tidied there
    ['POST', '/v1/messages%2F..%2Ffiles'],
    ['POST', '//v1/messages'],
    ['POST', 'http://elsewhere.example/v1/messages'], // a full address, as a request to a proxy would carry
    ['POST', '/v1/messages?x=/../y'],
    ['POST', '/v1/messages?beta=true&container=c'],
  ];
  for (const [method, path] of refused) assert.equal((await call(port, method, path, auth)).status, 403, `${method} ${path}`);
  assert.equal(seen.length, before);
  assert.equal((await call(port, 'POST', '/v1/messages/count_tokens', auth)).status, 200);
});

test('it does not start without a pass of real length and a credential to use', async () => {
  for (const env of [{ TREX_GATEWAY_PASS: 'short', CLAUDE_CODE_OAUTH_TOKEN: REAL }, { TREX_GATEWAY_PASS: PASS }]) {
    const child = spawn(process.execPath, [join(ROOT, 'images', 'gateway', 'gateway.mjs')], { stdio: 'ignore', env: { PATH: process.env.PATH, ...env } });
    assert.equal(await new Promise((done) => child.once('close', done)), 2);
  }
});

// What stands in for a site: it takes whatever arrives and keeps count of it.
const site = tcpServer((socket) => {
  socket.on('data', (chunk) => (siteGot += chunk.length));
  socket.on('error', () => undefined);
});
let siteGot = 0;
await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
after(() => site.close());
const sitePort = (): number => (site.address() as AddressInfo).port;
const HOSTS = { TREX_GATEWAY_HOSTS: 'product.example,*.product.example' };

function ask(door: number, target: string): Promise<{ status: string; socket: Socket }> {
  return new Promise((done, failed) => {
    const socket = tcpConnect(door, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.once('data', (chunk) => done({ status: chunk.toString('latin1').split('\r\n')[0], socket }));
    socket.once('error', failed);
  });
}

test('the browser\'s door opens to the hosts named and to nothing that only looks like one', async () => {
  const { door, log } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL }, { ...HOSTS, TREX_GATEWAY_RESOLVE: `product.example=127.0.0.1:${sitePort()},app.product.example=127.0.0.1:${sitePort()}` });
  for (const target of ['evilproduct.example:443', 'product.example.evil.test:443', '.product.example:443', 'product.example.:443', 'product.example:8443', 'product.example:443:443', 'user@product.example:443', '127.0.0.1:443', '[::1]:443', 'product.example', 'example.com:443', "x\nbrowser: product.example opened:443"]) {
    const { status, socket } = await ask(door, target);
    socket.destroy();
    // Refused by the door, or, for a request line that is not one, before it reaches the door.
    assert.match(status, /^HTTP\/1\.1 40[03]/, target);
  }
  for (const target of ['product.example:443', 'APP.Product.Example:443']) {
    const { status, socket } = await ask(door, target);
    socket.destroy();
    assert.match(status, /^HTTP\/1\.1 200/, target);
  }
  assert.doesNotMatch(log(), /^browser: product\.example opened:443/m, 'no line of the log is written by a caller');
  // A plain request, with no encryption, is not passed on to anywhere.
  const plain = await new Promise<number>((done) => httpRequest({ host: '127.0.0.1', port: door, method: 'GET', path: 'http://product.example/', agent: false }, (res) => done(res.statusCode ?? 0)).end());
  assert.equal(plain, 403);
});

test('a connection through the door must say it is for the host it was opened to, before anything is passed on', async () => {
  const { door, log } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL }, { ...HOSTS, TREX_GATEWAY_RESOLVE: `product.example=127.0.0.1:${sitePort()}` });
  const through = async (said: string | undefined): Promise<number> => {
    const before = siteGot;
    const { socket } = await ask(door, 'product.example:443');
    // A real opening message, as a browser's would be; nothing answers it, which is not the point.
    if (said) tlsConnect({ socket, servername: said, rejectUnauthorized: false }).on('error', () => undefined);
    else socket.write('GET / HTTP/1.1\r\nHost: product.example\r\n\r\n');
    await new Promise((done) => setTimeout(done, 400));
    socket.destroy();
    return siteGot - before;
  };
  assert.ok((await through('product.example')) > 100, 'the right host: its opening message reached the site');
  // Naming another host in the handshake behind a listed CONNECT would reach any site sharing the address.
  assert.equal(await through('elsewhere.example'), 0);
  assert.equal(await through(undefined), 0, 'and something that is not an encrypted connection at all goes nowhere');
  assert.match(log(), /browser: product\.example closed: the connection was for another host/);
});

test('bytes that are not an opening message close that one connection, and the gateway carries on', async () => {
  const { port, door } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL }, { ...HOSTS, TREX_GATEWAY_RESOLVE: `product.example=127.0.0.1:${sitePort()}` });
  // Each of these once made the parser read past its own end.
  for (const bytes of [[0x16, 0x03, 0x01, 0x00, 0x01, 0x01], [0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00], [0x16, 0x03, 0x03, 0x00, 0x00]]) {
    const { socket } = await ask(door, 'product.example:443');
    const closed = new Promise((done) => socket.once('close', done));
    socket.write(Buffer.from(bytes));
    await Promise.race([closed, new Promise((done) => setTimeout(done, 1500))]);
    socket.destroy();
  }
  // Both doors are one process, so a crash here would also cut the run off from Claude.
  assert.equal((await call(port, 'POST', '/v1/messages', { authorization: `Bearer ${PASS}` })).status, 200);
});

test('a listed name that points at this machine or a private network is not opened', async () => {
  // "localhost" is the one name certain to resolve here, and to an address that is not public.
  const { door, log } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL }, { TREX_GATEWAY_HOSTS: 'localhost' });
  const { status, socket } = await ask(door, 'localhost:443');
  socket.destroy();
  assert.match(status, /^HTTP\/1\.1 403/);
  assert.match(log(), /refused: it is not an address out on the internet/);
});

test('with "*" any public name opens, but never a bare address or a name without a dot', async () => {
  const { door } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL }, { TREX_GATEWAY_HOSTS: '*', TREX_GATEWAY_RESOLVE: `checkout.payments.example=127.0.0.1:${sitePort()}` });
  for (const target of ['127.0.0.1:443', '8.8.8.8:443', '[::1]:443', 'localhost:443', 'gateway:443', 'checkout.payments.example:8443', '.payments.example:443']) {
    const { status, socket } = await ask(door, target);
    socket.destroy();
    assert.match(status, /^HTTP\/1\.1 40[03]/, target);
  }
  const { status, socket } = await ask(door, 'checkout.payments.example:443');
  socket.destroy();
  assert.match(status, /^HTTP\/1\.1 200/);
});

test('without hosts named there is no second door at all', async () => {
  const { door } = await gateway({ CLAUDE_CODE_OAUTH_TOKEN: REAL });
  assert.ok(Number.isNaN(door));
});
