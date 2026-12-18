// MCP proxy to a team tool server that forwards only calls the server marks read-only or --allow names.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSecrets } from '../credentials/provider.mts';

const argument = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const name = argument('--name') ?? 'remote';
const url = argument('--url') ?? '';
const credentialNames = (argument('--credential-name') ?? 'KEY').split(',').filter(Boolean);
const credentialName = credentialNames[0];
const run: string[] | undefined = argument('--run') ? (JSON.parse(argument('--run') as string) as string[]) : undefined;
const allowed = new Set((argument('--allow') ?? '').split(',').filter(Boolean));
const dialect = argument('--commands');
const UPSTREAM_MS = 60_000;

type Id = string | number;
type Message = { jsonrpc?: string; id?: Id | null; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
type Tool = { name: string; annotations?: { readOnlyHint?: boolean } };

const say = (message: object): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const failed = (id: Id, why: string): void => say({ id, error: { code: -32603, message: `${name}: ${why}` } });
// A tool-level error the run can act on, not a protocol error.
const refused = (id: Id, why: string): void => say({ id, result: { isError: true, content: [{ type: 'text', text: `Not allowed: ${why}` }] } });

let key = '';
let secrets: Record<string, string> = {};
try {
  if (run) {
    if (!Array.isArray(run) || run.length === 0 || run.some((part) => typeof part !== 'string')) throw new Error('--run must be a command, as a list of words');
  } else if (dialect === 'azure') {
    // Only a local program can be forced read-only and isolated from this machine's sign-ins.
    throw new Error('Azure must be a program started here (--run), never an address');
  } else if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) {
    // The key may travel in the clear only to this machine.
    throw new Error(`not an https address: ${url}`);
  }
  if (dialect === 'azure' && allowed.size > 0) throw new Error('nothing beyond reading may be allowed on Azure: writing there is for a person to do');
  // Keys come from a file, never from a command line or the run's environment.
  secrets = readSecrets(argument('--credentials') ?? '', credentialNames, `the ${name} credentials`);
  key = secrets[credentialName];
} catch (err) {
  console.error(`[${name}] ${(err as Error).message}`);
  process.exit(2);
}

// The initialize message is kept to re-open the session if the server forgets it in a long run.
let session: string | undefined;
let opening: Message | undefined;
let ownId = 0;

// Credentials only in the child's env and an empty HOME, so no sign-in on this machine can stand in for them.
const MAX_LINE_BYTES = 10 * 1024 * 1024;
const home = run ? mkdtempSync(join(tmpdir(), `trex-${name}-`)) : undefined;
// Azure always runs read-only with proxy tools off, since those sign in their own ways (a browser among them).
const server = run
  ? spawn(run[0], [...run.slice(1), ...(dialect === 'azure' ? ['--read-only', '--disable-proxy-tools'] : [])], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: home ?? '', ...(dialect === 'azure' ? { AZURE_TOKEN_CREDENTIALS: 'EnvironmentCredential', AZURE_MCP_COLLECT_TELEMETRY: 'false' } : {}), ...secrets },
    })
  : undefined;
// Keyed by our own ids: a run's ids could collide with each other's or with this program's.
const pending = new Map<string, { id: Id; done: (answer: Message) => void }>();
let given = 0;
let lastWords = '';
const stopNow = (why: string, code: number): void => {
  console.error(`[${name}] ${why}${lastWords ? `: ${lastWords}` : ''}`);
  for (const call of pending.values()) failed(call.id, why);
  pending.clear();
  if (home) rmSync(home, { recursive: true, force: true });
  process.stdout.write('', () => process.exit(code));
};
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server?.kill('SIGTERM');
    if (home) rmSync(home, { recursive: true, force: true });
    process.exit(0);
  });
}
if (server) {
  server.on('error', (err) => stopNow(`the server could not be started: ${err.message}`, 2));
  server.on('exit', (code, signal) => stopNow(`the server stopped (${signal ?? code})`, 1));
  server.stdin?.on('error', () => undefined);
  server.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = chunk.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length > 0) lastWords = lines.at(-1)?.slice(0, 300) ?? lastWords;
  });
  let heard = '';
  server.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    heard += chunk;
    if (heard.length > MAX_LINE_BYTES && !heard.includes('\n')) {
      console.error(`[${name}] the server sent more than ${MAX_LINE_BYTES / (1024 * 1024)} MB in one message; it was dropped`);
      heard = '';
      return;
    }
    for (let end = heard.indexOf('\n'); end >= 0; end = heard.indexOf('\n')) {
      const line = heard.slice(0, end).trim();
      heard = heard.slice(end + 1);
      if (!line) continue;
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        continue;
      }
      // Server-initiated requests are refused at once so the server does not wait on nobody.
      if (typeof message.method === 'string') {
        if (message.id !== undefined && message.id !== null) server.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'nothing here can answer that' } })}\n`);
        continue;
      }
      const call = typeof message.id === 'string' ? pending.get(message.id) : undefined;
      if (!call || (message.result === undefined && message.error === undefined)) continue;
      pending.delete(message.id as string);
      call.done({ ...message, id: call.id });
    }
  });
}

function askProgram(message: Message): Promise<Message | undefined> {
  if (message.id === undefined || message.id === null) {
    server?.stdin?.write(`${JSON.stringify(message)}\n`);
    return Promise.resolve(undefined);
  }
  const own = `trex-call-${(given += 1)}`;
  return new Promise((done, failedToAnswer) => {
    const timer = setTimeout(() => {
      pending.delete(own);
      const late = new Error('no answer');
      late.name = 'TimeoutError';
      failedToAnswer(late);
    }, UPSTREAM_MS);
    pending.set(own, {
      id: message.id as Id,
      done: (answer) => {
        clearTimeout(timer);
        done(answer);
      },
    });
    server?.stdin?.write(`${JSON.stringify({ ...message, id: own })}\n`);
  });
}

async function ask(message: Message, retried = false): Promise<Message | undefined> {
  if (server) return askProgram(message);
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(UPSTREAM_MS),
    // A redirect would carry the key to another host.
    redirect: 'error',
  });
  if (message.method === 'initialize') session = response.headers.get('mcp-session-id') ?? undefined;
  if (response.status === 404 && session && !retried && opening && message.method !== 'initialize') {
    session = undefined;
    await ask(opening, true);
    await ask({ jsonrpc: '2.0', method: 'notifications/initialized' }, true);
    return ask(message, true);
  }
  if (response.status === 401 || response.status === 403) throw new Error(`the server refused the key (${response.status})`);
  if (message.id === undefined || message.id === null) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const isAnswer = (found: Message): boolean => found.id === message.id && (found.result !== undefined || found.error !== undefined);
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const answer = await answerInStream(response, isAnswer);
    if (!answer) throw new Error(`the server answered ${response.status} but not to this message`);
    return answer;
  }
  const text = await bodyOf(response);
  if (!response.ok && !text) throw new Error(`the server answered ${response.status}`);
  let parsed: Message;
  try {
    parsed = JSON.parse(text) as Message;
  } catch {
    throw new Error(`the server answered ${response.status} with something that is not a message`);
  }
  if (!isAnswer(parsed)) throw new Error(`the server answered ${response.status} but not to this message`);
  return parsed;
}

const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
async function bodyOf(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new Error(`the server's answer is larger than ${MAX_ANSWER_BYTES / (1024 * 1024)} MB`);
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

// Returns as soon as the answer arrives: the server need not close the stream after it.
async function answerInStream(response: Response, isAnswer: (found: Message) => boolean): Promise<Message | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        size += value.length;
        if (size > MAX_ANSWER_BYTES) throw new Error(`the server's answer is larger than ${MAX_ANSWER_BYTES / (1024 * 1024)} MB`);
        buffered += decoder.decode(value, { stream: true }).replace(/\r/g, '');
      }
      const events = buffered.split(/\n\n+/);
      buffered = done ? '' : (events.pop() ?? '');
      for (const event of events) {
        const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        try {
          const found = JSON.parse(data) as Message;
          if (isAnswer(found)) return found;
        } catch {
          // Skip events whose data is not JSON.
        }
      }
      if (done) return undefined;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const known = new Map<string, Tool>();
const onlyReads = (tool: Tool | undefined): boolean => tool?.annotations?.readOnlyHint === true;

// PostHog's inner tools behind `exec`, described once each so their read-only hint can be checked.
const inner = new Map<string, Tool | null>();
async function innerTool(tool: string): Promise<Tool | null> {
  if (inner.has(tool)) return inner.get(tool) ?? null;
  const answer = await ask({ jsonrpc: '2.0', id: `trex-${(ownId += 1)}`, method: 'tools/call', params: { name: 'exec', arguments: { command: `info --json ${tool}` } } });
  const text = ((answer?.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? []).map((part) => part.text ?? '').join('');
  let found: Tool | null = null;
  try {
    const described = JSON.parse(text) as Tool;
    found = described?.name === tool ? described : null;
  } catch {
    // Unparseable means the server does not know the tool.
  }
  inner.set(tool, found);
  return found;
}

async function whyNot(tool: string, input: Record<string, unknown>): Promise<string | undefined> {
  if (dialect === 'azure') {
    // Read-only is enforced by the --read-only switch and the credential's Azure role, not here.
    if (tool !== 'azure') return `${tool} is not a tool this connection offers`;
    if (input.learn === true) return undefined;
    if (typeof input.tool !== 'string' || typeof input.command !== 'string') return 'say which Azure tool and command, or ask to learn them';
    return undefined;
  }
  if (dialect === 'posthog' && tool === 'exec') {
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    // One command per line, so a second command cannot ride along unchecked.
    if (!command || /[\r\n]/.test(command)) return 'one command at a time, on one line';
    const words = command.split(/\s+/);
    if (['help', 'learn', 'tools', 'search', 'info', 'schema'].includes(words[0])) return undefined;
    if (words[0] !== 'call') return `"${words[0].slice(0, 40)}" is not a command this connection passes on`;
    const target = words.slice(1).find((word) => !word.startsWith('--')) ?? '';
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(target)) return 'that is not the name of a tool';
    if (allowed.has(target)) return undefined;
    const described = await innerTool(target);
    if (!described) return `${target} is not a tool PostHog has`;
    return onlyReads(described) ? undefined : `${target} does more than read, and is not among what this connection may do. A person can allow it in Trex's settings`;
  }
  if (allowed.has(tool)) return undefined;
  // A call can arrive before tools/list, so fetch the list to judge it by the server's own annotations.
  if (known.size === 0) {
    const answer = await ask({ jsonrpc: '2.0', id: `trex-${(ownId += 1)}`, method: 'tools/list', params: {} });
    for (const listed of (answer?.result as { tools?: Tool[] } | undefined)?.tools ?? []) known.set(listed.name, listed);
  }
  if (!known.has(tool)) return `${tool} is not a tool this connection offers`;
  return onlyReads(known.get(tool)) ? undefined : `${tool} does more than read, and is not among what this connection may do. A person can allow it in Trex's settings`;
}

// Only tools/call is policed, so every other method is blocked: a container run can write any message.
const REQUESTS = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);
const NOTICES = new Set(['notifications/initialized', 'notifications/cancelled']);

async function handle(received: Message): Promise<void> {
  let message = received;
  const id = message.id;
  const isCall = typeof id === 'string' || typeof id === 'number';
  try {
    if (isCall ? !REQUESTS.has(String(message.method)) : !NOTICES.has(String(message.method))) {
      if (isCall) say({ id, error: { code: -32601, message: `${name}: ${String(message.method).slice(0, 60)} is not passed on by this connection` } });
      return;
    }
    if (message.method === 'initialize') {
      // No client capabilities, so the server never sends elicitation or sampling requests nobody can answer.
      message = { ...message, params: { ...(message.params ?? {}), capabilities: {} } };
      opening = message;
    }
    if (message.method === 'tools/call') {
      const params = message.params ?? {};
      const args = params.arguments;
      const why = typeof params.name !== 'string' || (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) ? 'that is not a call to a tool' : await whyNot(params.name, (args as Record<string, unknown>) ?? {});
      if (why) return refused(id as Id, why);
    }
    const answer = await ask(message);
    if (!isCall) return;
    if (!answer) return failed(id as Id, 'the server did not answer');
    // Only the tools capability is passed on, since nothing else is forwarded.
    if (message.method === 'initialize' && answer.result && typeof answer.result === 'object') {
      const result = answer.result as { capabilities?: { tools?: unknown } };
      return say({ id, result: { ...result, capabilities: { tools: result.capabilities?.tools ?? {} } } });
    }
    // Refusable tools are hidden: they cost prompt space on every request and mislead the run.
    if (message.method === 'tools/list') {
      const tools = ((answer.result as { tools?: Tool[] } | undefined)?.tools ?? []).filter((tool) => (known.set(tool.name, tool), dialect === 'posthog' ? tool.name === 'exec' : dialect === 'azure' ? tool.name === 'azure' : onlyReads(tool) || allowed.has(tool.name)));
      return say({ id, result: { ...(answer.result as object), tools } });
    }
    say({ id, ...(answer.error !== undefined ? { error: answer.error } : { result: answer.result }) });
  } catch (err) {
    if (isCall) failed(id as Id, (err as Error).name === 'TimeoutError' ? `no answer from the server in ${UPSTREAM_MS / 1000} seconds` : (err as Error).message.split('\n')[0]);
  }
}

let begun: Promise<void> = Promise.resolve();
const inHand = new Set<Promise<void>>();

let unread = '';
process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
  unread += chunk;
  for (let end = unread.indexOf('\n'); end >= 0; end = unread.indexOf('\n')) {
    const line = unread.slice(0, end).trim();
    unread = unread.slice(end + 1);
    if (!line) continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      continue;
    }
    // Everything waits for initialize, or it would reach the server without a session id.
    const handled = message.method === 'initialize' ? (begun = handle(message)) : begun.then(() => handle(message));
    inHand.add(handled);
    void handled.finally(() => inHand.delete(handled));
  }
});
process.stdin.on('end', () =>
  void Promise.allSettled([...inHand]).then(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    // Exit only after stdout drains: a large last answer may still be in flight.
    process.stdout.write('', () => process.exit(0));
  }),
);
