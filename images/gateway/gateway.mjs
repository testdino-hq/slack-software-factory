// The only way out of a task's container. The container sits on a network with no route to anything
// else and holds no credential; this program, in a container of its own on that network and on one
// that does reach the internet, passes the Claude CLI's requests on to Anthropic and puts the real
// credential on them as it does.
//
// A conversation request can itself ask Anthropic's servers to fetch an address, or to call a server
// somewhere else, and so carry out what the container cannot send. So a request is not passed on as
// it came. It is read, and passed on only if every part of it is of a kind listed here: the kinds
// the CLI sends when it reads, edits and runs commands. Anything else is refused, and the refusal
// names the part. A feature Anthropic adds later is refused until it is listed.
//
// Plain JavaScript with no dependencies: it runs under whatever Node the runner image has.
//   TREX_GATEWAY_PASS       what a caller must present, as the CLI presents its own credential. Made
//                           for one run and worth nothing outside its network.
//   CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY   the real credential, put on what is passed on.
//   TREX_GATEWAY_HOSTS      the hosts a browser in the container may open, if any: names, "*.name"
//                           for every host under one, or "*" for any public name. Reached through a second port. For a
//                           change task, the package registries its package managers may reach.
//   TREX_GATEWAY_TUNNELS    how many connections through that port may be open at once (64).
//   TREX_GATEWAY_UPSTREAM, TREX_GATEWAY_LISTEN, TREX_GATEWAY_PORT, TREX_GATEWAY_BROWSER_PORT,
//   TREX_GATEWAY_RESOLVE    only ever set by a test.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';

const pass = process.env.TREX_GATEWAY_PASS ?? '';
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '';
const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
const upstream = new URL(process.env.TREX_GATEWAY_UPSTREAM ?? 'https://api.anthropic.com');
if (pass.length < 32 || (!token && !apiKey)) {
  console.error('gateway: needs TREX_GATEWAY_PASS (32 characters or more) and a credential to put on requests');
  process.exit(2);
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
// A small request can still be costly to read: nested thousands deep, or made of millions of tiny
// items. Both are counted in the bytes as they came, before anything is built from them.
const MAX_DEPTH = 100;
const MAX_ITEMS = 500_000;
// The address is compared as it was sent, never tidied first.
const ALLOWED_ADDRESS = /^\/v1\/messages(\/count_tokens)?(\?beta=true)?$/;
// Request headers passed on. Everything else is dropped: the caller's credential, anything naming a
// destination, anything belonging to its own connection.
const HEADERS = new Set(['accept', 'accept-encoding', 'anthropic-version', 'anthropic-dangerous-direct-browser-access', 'content-type', 'user-agent', 'x-app', 'x-claude-code-session-id']);
// Switches for features still in trial. A request carrying one that is not listed is refused, and
// the refusal names it. Listed: the ones the CLI was seen to send, and others it knows whose names
// say they concern how a conversation is held (thinking, caching, context, pacing). Not listed, of
// the ones it knows: anything about files, servers elsewhere, stored threads or memory, other
// environments or accounts, or tools Anthropic's servers carry out.
const TRIAL_FEATURES = new Set([
  'claude-code-20250219', 'oauth-2025-04-20', 'interleaved-thinking-2025-05-14', 'context-management-2025-06-27', 'per-turn-control-2026-07-01',
  'mid-conversation-tool-changes-2026-07-01', 'thinking-token-count-2026-05-13', 'effort-2025-11-24', 'extended-cache-ttl-2025-04-11',
  'fine-grained-tool-streaming-2025-05-14', 'prompt-caching-2024-07-31', 'token-counting-2024-11-01',
  'context-1m-2025-08-07', 'context-hint-2026-04-09', 'mid-conversation-system-2026-04-07', 'mid-conversation-system-clear-at-2026-08-21',
  'prompt-caching-scope-2026-01-05', 'prompt-caching-evict-2026-05-12', 'cache-diagnosis-2026-04-07', 'cache-keepalive-2026-09-03',
  'redact-thinking-2026-02-12', 'thinking-binding-controls-2026-08-01', 'thinking-display-updates-2026-08-18', 'thinking-resumption-2026-07-17',
  'structured-outputs-2025-12-15', 'task-budgets-2026-03-13', 'timing-2026-09-09', 'fast-mode-2026-02-01',
]);

const TOP = new Set(['model', 'messages', 'system', 'tools', 'tool_choice', 'max_tokens', 'stream', 'metadata', 'thinking', 'temperature', 'stop_sequences', 'output_config', 'context_management']);
// A tool the CLI itself carries out. Never one Anthropic's servers carry out (fetching an address,
// searching, running code, calling a server elsewhere): those have a type of their own.
const TOOL = new Set(['name', 'description', 'input_schema', 'defer_loading', 'cache_control', 'type', 'strict', 'eager_input_streaming']);
const MESSAGE = new Set(['role', 'content', 'output_config']);
const BLOCKS = {
  text: new Set(['type', 'text', 'cache_control', 'citations']),
  thinking: new Set(['type', 'thinking', 'signature']),
  redacted_thinking: new Set(['type', 'data']),
  tool_use: new Set(['type', 'id', 'name', 'input', 'cache_control', 'caller']),
  tool_result: new Set(['type', 'tool_use_id', 'content', 'is_error', 'cache_control']),
  tool_reference: new Set(['type', 'tool_name']),
  image: new Set(['type', 'source', 'cache_control']),
  document: new Set(['type', 'source', 'cache_control', 'title', 'context', 'citations']),
};
// A picture or document must be in the request itself. Never an address for Anthropic to fetch, nor
// a file kept on Anthropic's side.
const SOURCE = { base64: new Set(['type', 'media_type', 'data']), text: new Set(['type', 'media_type', 'data']) };
const INSIDE_A_RESULT = new Set(['text', 'image', 'document', 'tool_reference']);

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// The first key of an object that is not in the list; undefined when every key is.
const extra = (object, allowed) => Object.keys(object).find((key) => !allowed.has(key));
// A name the caller chose, made safe to put in a message or a log line: it cannot start a new line there.
const named = (name) => `"${String(name).replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 40)}"`;

// Why these bytes are too costly to read, without reading them into anything; undefined when they are not.
function costProblem(bytes) {
  let depth = 0;
  let items = 0;
  let inText = false;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (inText) {
      if (byte === 0x5c) i += 1; // a backslash: whatever follows is part of the text
      else if (byte === 0x22) inText = false;
    } else if (byte === 0x22) inText = true;
    else if (byte === 0x5b || byte === 0x7b) {
      depth += 1;
      items += 1;
      if (depth > MAX_DEPTH) return 'the request is nested too deeply';
    } else if (byte === 0x5d || byte === 0x7d) depth -= 1;
    else if (byte === 0x2c) items += 1;
    if (items > MAX_ITEMS) return 'the request is made of too many items';
  }
  return undefined;
}

// Why this request may not be passed on, naming the part and never its contents; undefined when it may.
function problemIn(body) {
  if (!isObject(body)) return 'the request is not an object';
  const unknown = extra(body, TOP);
  if (unknown !== undefined) return `${named(unknown)} is not a part of a request this gateway passes on`;
  if (body.metadata !== undefined && (!isObject(body.metadata) || extra(body.metadata, new Set(['user_id'])) !== undefined)) return 'metadata may hold a user_id only';
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return 'tools is not a list';
    for (const [i, tool] of body.tools.entries()) {
      if (!isObject(tool)) return `tools[${i}] is not an object`;
      if (tool.type !== undefined && tool.type !== 'custom') return `tools[${i}] is a tool Anthropic's servers would carry out, which is not passed on`;
      const part = extra(tool, TOOL);
      if (part !== undefined) return `tools[${i}] has a part that is not passed on: ${named(part)}`;
    }
  }
  if (body.system !== undefined && typeof body.system !== 'string') {
    const problem = blocksProblem(body.system, 'system', new Set(['text']));
    if (problem) return problem;
  }
  if (!Array.isArray(body.messages)) return 'messages is not a list';
  for (const [i, message] of body.messages.entries()) {
    if (!isObject(message) || extra(message, MESSAGE) !== undefined) return `messages[${i}] has a part that is not passed on`;
    if (!['user', 'assistant', 'system'].includes(message.role)) return `messages[${i}] has a role that is not passed on`;
    if (typeof message.content === 'string') continue;
    const problem = blocksProblem(message.content, `messages[${i}].content`, undefined);
    if (problem) return problem;
  }
  return undefined;
}

function blocksProblem(blocks, where, only) {
  if (!Array.isArray(blocks)) return `${where} is neither text nor a list`;
  for (const [i, block] of blocks.entries()) {
    const at = `${where}[${i}]`;
    const allowed = isObject(block) && typeof block.type === 'string' && Object.hasOwn(BLOCKS, block.type) ? BLOCKS[block.type] : undefined;
    if (!allowed || (only && !only.has(block.type))) return `${at} is of a kind that is not passed on`;
    const part = extra(block, allowed);
    if (part !== undefined) return `${at} has a part that is not passed on: ${named(part)}`;
    if (block.type === 'image' || block.type === 'document') {
      const source = block.source;
      const kind = isObject(source) && typeof source.type === 'string' && Object.hasOwn(SOURCE, source.type) ? SOURCE[source.type] : undefined;
      if (!kind || extra(source, kind) !== undefined) return `${at} does not carry its own contents: only what is in the request itself is passed on`;
    }
    if (block.type === 'tool_result' && block.content !== undefined && typeof block.content !== 'string') {
      const problem = blocksProblem(block.content, `${at}.content`, INSIDE_A_RESULT);
      if (problem) return problem;
    }
  }
  return undefined;
}

const said = (request, status, note = '') => console.log(`${request.method} ${String(request.url).split('?')[0].slice(0, 80)} -> ${status}${note ? ` (${note})` : ''}`);
const refuse = (request, response, status, why) => {
  said(request, status, status === 400 ? why : '');
  request.resume();
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'trex_gateway', message: why } }));
};

const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/healthz') return void response.writeHead(200).end('ok');
  const presented = request.headers.authorization === `Bearer ${pass}` || request.headers['x-api-key'] === pass;
  if (!presented) return refuse(request, response, 401, 'not a caller this gateway serves');
  if (request.method !== 'POST' || !ALLOWED_ADDRESS.test(request.url ?? '')) return refuse(request, response, 403, 'this gateway passes on conversation requests only');

  const chunks = [];
  let size = 0;
  let tooLarge = false;
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) tooLarge = true;
    else chunks.push(chunk);
  });
  request.on('end', () => {
    if (tooLarge) return refuse(request, response, 413, 'the request is too large');
    const asked = String(request.headers['anthropic-beta'] ?? '').split(',').map((feature) => feature.trim()).filter(Boolean);
    const unlisted = asked.find((feature) => !TRIAL_FEATURES.has(feature));
    if (unlisted !== undefined) return refuse(request, response, 400, `the trial feature ${named(unlisted)} is not one this gateway passes on`);
    const received = Buffer.concat(chunks);
    const costly = costProblem(received);
    if (costly) return refuse(request, response, 400, costly);
    let checked;
    try {
      const body = JSON.parse(received.toString('utf8'));
      const problem = problemIn(body);
      if (problem) return refuse(request, response, 400, problem);
      // Written out again from what was read, so that Anthropic reads exactly what was checked here.
      checked = Buffer.from(JSON.stringify(body));
    } catch {
      return refuse(request, response, 400, 'the request could not be read');
    }

    const headers = { host: upstream.host, 'content-length': String(checked.length) };
    for (const [name, value] of Object.entries(request.headers)) if (HEADERS.has(name) || name.startsWith('x-stainless-')) headers[name] = value;
    if (asked.length > 0) headers['anthropic-beta'] = asked.join(',');
    if (token) headers.authorization = `Bearer ${token}`;
    else headers['x-api-key'] = apiKey;

    const send = upstream.protocol === 'https:' ? https.request : http.request;
    const onward = send({ host: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), method: 'POST', path: request.url, headers }, (reply) => {
      said(request, reply.statusCode);
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
      // An answer cut off part-way is cut off for the caller too, at once: it must not wait on a dead stream.
      reply.on('aborted', () => response.destroy());
      reply.on('error', () => response.destroy());
    });
    onward.on('error', (err) => {
      if (response.headersSent) return void response.destroy();
      said(request, `failed (${err.code ?? 'error'})`);
      response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'trex_gateway', message: 'Anthropic could not be reached' } }));
    });
    response.on('close', () => onward.destroy()); // the caller has gone: stop paying for an answer nobody will read
    onward.end(checked);
  });
});

// Listens on the one address it has when it starts, which is on the closed network: it is joined to
// the outward network only afterwards, and nothing there can reach it.
const own = Object.values(os.networkInterfaces()).flat().find((address) => address && address.family === 'IPv4' && !address.internal);
const listenOn = process.env.TREX_GATEWAY_LISTEN ?? own?.address;
if (!listenOn) {
  console.error('gateway: found no network address to listen on');
  process.exit(2);
}
// The browser door: TLS tunnels to port 443 of the named hosts only, never read, so what the run sends there is sent.
const browserHosts = (process.env.TREX_GATEWAY_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
// "*" still needs a dotted name ending in a letter, so a bare address or "localhost" is never opened.
const PUBLIC_NAME = /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/;
const mayOpen = (host) => /^[a-z0-9.-]+$/.test(host) && browserHosts.some((allowed) => (allowed === '*' ? PUBLIC_NAME.test(host) : allowed.startsWith('*.') ? host.endsWith(allowed.slice(1)) && host.length > allowed.length - 1 : host === allowed));
const browserDoor = http.createServer((request, response) => {
  console.log(`browser: ${request.method} not passed on (only encrypted connections are)`);
  request.resume();
  response.writeHead(403, { 'content-type': 'text/plain' }).end('Only https addresses can be opened from here.\n');
});

const MAX_TUNNELS = Number(process.env.TREX_GATEWAY_TUNNELS) > 0 ? Number(process.env.TREX_GATEWAY_TUNNELS) : 64; // a browser's needs; a task's package installs are given more
const CONNECT_MS = 30_000;
const HELLO_MS = 10_000;
const IDLE_MS = 5 * 60_000;
let tunnels = 0;
// Where a test says a name is to be found, in place of looking it up: "name=address:port,...".
const told = new Map((process.env.TREX_GATEWAY_RESOLVE ?? '').split(',').filter(Boolean).map((entry) => entry.split('=')));

// An address out on the internet. Not this machine, not a private network, not the addresses a
// cloud keeps for its own machines: a listed name that pointed at one of those would otherwise be a
// way in to wherever this gateway happens to run.
function isPublic(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  const [, , c] = parts;
  const kept = (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
  return !(kept || a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

// The host an encrypted connection says, in its opening message, that it is for. That one field is
// sent in the clear. undefined: not enough has arrived to tell. null: this is not such a message.
function hostNamedIn(bytes) {
  if (bytes.length < 5) return undefined;
  if (bytes[0] !== 0x16 || bytes[1] !== 0x03) return null;
  const record = bytes.readUInt16BE(3);
  if (record > 16384) return null;
  if (bytes.length < 5 + record) return undefined;
  const end = 5 + record;
  let at = 5;
  // Too short to hold even the start of an opening message: not one.
  if (record < 4 || bytes[at] !== 0x01 || bytes.readUIntBE(at + 1, 3) > record - 4) return null;
  at += 4 + 2 + 32;
  if (at >= end) return null;
  at += 1 + bytes[at];
  if (at + 2 > end) return null;
  at += 2 + bytes.readUInt16BE(at);
  if (at + 1 > end) return null;
  at += 1 + bytes[at];
  if (at + 2 > end) return null;
  const extensionsEnd = Math.min(at + 2 + bytes.readUInt16BE(at), end);
  at += 2;
  while (at + 4 <= extensionsEnd) {
    const kind = bytes.readUInt16BE(at);
    const length = bytes.readUInt16BE(at + 2);
    at += 4;
    if (kind === 0) {
      if (length < 5 || at + length > extensionsEnd || bytes[at + 2] !== 0) return null;
      const nameLength = bytes.readUInt16BE(at + 3);
      if (at + 5 + nameLength > extensionsEnd) return null;
      return bytes.toString('latin1', at + 5, at + 5 + nameLength).toLowerCase();
    }
    at += length;
  }
  return null;
}

browserDoor.on('connect', (request, socket, head) => {
  const [, host, port] = /^([^:]+):(\d+)$/.exec(request.url ?? '') ?? [];
  const name = String(host ?? '').toLowerCase();
  socket.on('error', () => undefined);
  const refuse = (status, why) => {
    console.log(`browser: ${named(request.url ?? '')} ${why}`);
    if (!socket.writableEnded) socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\n\r\n`);
    // Answered, and then closed from this side too: a caller that never hangs up must not keep it open.
    setTimeout(() => socket.destroy(), 1000).unref();
  };
  if (port !== '443' || !mayOpen(name)) return void refuse('403 Forbidden', 'refused');
  if (tunnels >= MAX_TUNNELS) return void refuse('503 Service Unavailable', 'refused: too many connections are open');
  tunnels += 1;
  let onward;
  let ended = false;
  let waiting;
  const end = () => {
    if (ended) return;
    ended = true;
    tunnels -= 1;
    clearTimeout(waiting);
    onward?.destroy();
    socket.destroy();
  };
  socket.on('close', end);

  const reach = (address, toPort) => {
    onward = net.connect({ host: address, port: toPort });
    onward.on('error', () => (onward.connecting || !opened ? refuse('502 Bad Gateway', 'could not be reached') : undefined, end()));
    onward.setTimeout(CONNECT_MS, () => (refuse('504 Gateway Timeout', 'did not answer'), end()));
    let opened = false;
    onward.once('connect', () => {
      opened = true;
      onward.removeAllListeners('timeout'); // from here a silence ends the connection; it is no longer answered
      onward.on('close', end); // the site hanging up ends it at once, whatever stage it is at
      onward.setTimeout(IDLE_MS, end);
      socket.setTimeout(IDLE_MS, end);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // Nothing is passed on until the connection has said which host it is for, and that is the
      // host it was opened to. Otherwise a name on the list could be used to reach whatever else
      // is served from the same address.
      let first = head ?? Buffer.alloc(0);
      waiting = setTimeout(() => (console.log(`browser: ${name} closed: it never said which host it was for`), end()), HELLO_MS);
      const judge = (chunk) => {
        first = Buffer.concat([first, chunk]);
        let said = null;
        try {
          said = hostNamedIn(first);
        } catch {
          // whatever these bytes are, they are not an opening message this door understands
        }
        if (said === undefined && first.length < 5 + 16384) return;
        socket.off('data', judge);
        clearTimeout(waiting);
        if (said !== name) {
          console.log(`browser: ${name} closed: the connection was for another host`);
          return void end();
        }
        console.log(`browser: ${name} opened`);
        onward.write(first);
        onward.pipe(socket);
        socket.pipe(onward);
      };
      socket.on('data', judge);
      if (first.length > 0) judge(Buffer.alloc(0));
    });
  };

  const [toldAddress, toldPort] = String(told.get(name) ?? '').split(':');
  if (toldAddress) return void reach(toldAddress, Number(toldPort));
  dns.lookup(name, { all: true, family: 4 }, (err, found) => {
    if (ended) return;
    const addresses = (found ?? []).map((entry) => entry.address);
    if (err || addresses.length === 0) return void (refuse('502 Bad Gateway', 'could not be found'), end());
    if (!addresses.every(isPublic)) return void (refuse('403 Forbidden', 'refused: it is not an address out on the internet'), end());
    reach(addresses[0], 443);
  });
});

server.listen(Number(process.env.TREX_GATEWAY_PORT ?? 8080), listenOn, () => {
  if (browserHosts.length === 0) return void console.log(`gateway up on ${server.address().port}`);
  browserDoor.listen(Number(process.env.TREX_GATEWAY_BROWSER_PORT ?? 8081), listenOn, () => console.log(`gateway up on ${server.address().port}, browser door on ${browserDoor.address().port}`));
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
