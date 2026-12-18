// Host side of the file-based tools bridge; the run's in/ folder and write pace are treated as hostile.
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS, ROOT } from '../core/config.mts';

const RELAY_DIR = join(ROOT, 'images', 'relay');
const RELAY_IN_RUN = '/trex/relay';
const TOOLS_IN_RUN = '/trex/tools';

const MAX_MESSAGE_BYTES = 1024 * 1024;
const LOOK_EVERY_MS = 50;
// Bounds concurrency and total volume so a flooding run cannot exhaust memory or the tool program.
const AT_ONCE = 4;
const MAX_MESSAGES = 5000;
const KILL_AFTER_MS = 5000;

type ToolProgram = { name: string; command: string; args: string[]; env: Record<string, string> };
type Mounted = { source: string; target: string; readonly: boolean };
export type ToolBridge = {
  mounts: Mounted[];
  servers: Record<string, { command: string; args: string[] }>;
  // Never throws: it runs during teardown, where nothing may stop what follows.
  close(): void;
};

type Id = string | number;
type Message = { line: string; id?: Id } | { refused: string; id?: Id };
// JSON-RPC treats 1 and "1" as different ids.
const keyOf = (id: Id): string => `${typeof id}:${id}`;

export function openToolBridge(threadId: string, runId: string, programs: ToolProgram[], callMs = Number(process.env.TREX_TOOL_CALL_MS) || 120_000): ToolBridge {
  if (!/^[0-9a-f]{8}$/.test(threadId) || !/^[0-9a-f]{8}-\d+$/.test(runId)) throw new Error(`not a run a tools bridge can be made for: ${runId}`);
  const root = join(PATHS.bridge, threadId, runId);
  rmSync(root, { recursive: true, force: true });
  const mounts: Mounted[] = [{ source: RELAY_DIR, target: RELAY_IN_RUN, readonly: true }];
  const servers: ToolBridge['servers'] = {};
  const children: ChildProcess[] = [];
  const timers: NodeJS.Timeout[] = [];
  let closed = false;

  for (const program of programs) {
    if (!/^[a-z][a-z0-9_]{0,30}$/.test(program.name)) throw new Error(`not a name for a tool program: ${program.name}`);
    const into = join(root, program.name, 'in');
    const out = join(root, program.name, 'out');
    mkdirSync(into, { recursive: true });
    mkdirSync(out, { recursive: true });
    mounts.push({ source: into, target: `${TOOLS_IN_RUN}/${program.name}/in`, readonly: false }, { source: out, target: `${TOOLS_IN_RUN}/${program.name}/out`, readonly: true });
    servers[program.name] = { command: 'node', args: [`${RELAY_IN_RUN}/relay.mjs`, `${TOOLS_IN_RUN}/${program.name}`] };

    // No shell and only the given environment: the program holds credentials the run must not reach.
    const child = spawn(program.command, program.args, { stdio: ['pipe', 'pipe', 'inherit'], env: program.env });
    children.push(child);
    child.stdin?.on('error', () => undefined);

    // Counted only once renamed into place: the relay reads strictly in order, so a gap would stall it.
    let answered = 0;
    const answer = (line: string): void => {
      if (closed) return;
      try {
        const writing = join(out, `.${answered + 1}.writing`);
        writeFileSync(writing, line, { mode: 0o644 });
        renameSync(writing, join(out, `${answered + 1}.json`));
        answered += 1;
      } catch (err) {
        console.error(`[tools] ${program.name}: an answer could not be handed to the run: ${(err as Error).message.split('\n')[0]}`);
      }
    };
    const refuse = (id: Id, why: string): void => answer(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: why } }));

    // Counted as calls, not by run-chosen ids: the same id twice is two calls.
    const inFlight: Array<{ id: Id; key: string; since: number }> = [];
    const givenUp = new Set<string>();
    let gone: string | undefined;
    const goneNow = (why: string): void => {
      if (gone) return;
      gone = why;
      for (const call of inFlight.splice(0)) refuse(call.id, `the tool program stopped before answering (${why})`);
    };
    child.on('error', (err) => goneNow(`it could not be started: ${err.message}`));
    // On close, not exit: an answer may still be in the output pipe.
    child.on('close', (code, signal) => !closed && goneNow(signal ? `signal ${signal}` : `exit ${code}`));

    // Split on \n only: a line reader also splits on other marks that can occur inside a message.
    let pending = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      pending += chunk;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        if (!line) continue;
        try {
          const id = (JSON.parse(line) as { id?: unknown }).id;
          if (typeof id === 'string' || typeof id === 'number') {
            const key = keyOf(id);
            // The run was already told this call timed out.
            if (givenUp.delete(key)) continue;
            const at = inFlight.findIndex((call) => call.key === key);
            if (at >= 0) inFlight.splice(at, 1);
          }
        } catch {
          // Passed through unparsed: the CLI judges it.
        }
        answer(line);
      }
    });

    let read = 0;
    timers.push(
      setInterval(() => {
        if (closed) return;
        // Time out stuck calls so a hanging tool does not hold the others up for the rest of the run.
        for (let at = inFlight.length - 1; at >= 0; at -= 1) {
          if (Date.now() - inFlight[at].since < callMs) continue;
          const [call] = inFlight.splice(at, 1);
          givenUp.add(call.key);
          refuse(call.id, `the tool did not answer within ${Math.round(callMs / 1000)} seconds`);
        }
        // Backpressure: unread messages stay on disk rather than in this process's memory.
        if (inFlight.length >= AT_ONCE || (child.stdin?.writableLength ?? 0) > MAX_MESSAGE_BYTES) return;
        const message = messageAt(join(into, `${read + 1}.json`));
        if (message === undefined) return;
        read += 1;
        if (read > MAX_MESSAGES) {
          if (message.id !== undefined) refuse(message.id, 'this run has sent its tools more messages than a run may');
          return;
        }
        if ('refused' in message) {
          console.error(`[tools] ${program.name}: message ${read} from the run was not passed on: ${message.refused}`);
          if (message.id !== undefined) refuse(message.id, `the message was not passed on: ${message.refused}`);
          return;
        }
        if (gone) {
          if (message.id !== undefined) refuse(message.id, `the tool program is not running (${gone})`);
          return;
        }
        if (message.id !== undefined) inFlight.push({ id: message.id, key: keyOf(message.id), since: Date.now() });
        child.stdin?.write(`${message.line}\n`);
      }, LOOK_EVERY_MS),
    );
  }

  return {
    mounts,
    servers,
    close() {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearInterval(timer);
      for (const child of children) {
        try {
          child.stdout?.removeAllListeners('data');
          child.stdin?.end();
          child.kill('SIGTERM');
          // It holds credentials, so it is never left running.
          setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), KILL_AFTER_MS).unref();
        } catch {
          // Already gone.
        }
      }
      // Whatever cannot be removed now is removed when this thread's next run opens its bridge.
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (err) {
        console.error(`[tools] the bridge's folder could not be cleared away: ${(err as Error).message.split('\n')[0]}`);
      }
    },
  };
}

// Takes the last match: the CLI writes id at the end, and earlier arguments may contain "id" too.
function idIn(text: string): Id | undefined {
  let found: Id | undefined;
  for (const match of text.matchAll(/"id"\s*:\s*(?:(-?\d{1,15})(?![\d.eE])|"([^"\\\n]{1,100})")/g)) found = match[1] !== undefined ? Number(match[1]) : match[2];
  return found;
}

// Reused across reads to avoid allocating per message.
const reading = Buffer.alloc(MAX_MESSAGE_BYTES + 1);
const EDGE = 4096;

// Opened without following links and never read past MAX_MESSAGE_BYTES, however large the file grows.
function messageAt(file: string): Message | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : { refused: 'it is not a file that can be read' };
  }
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile()) return { refused: 'it is not a file' };
    let length = 0;
    for (let got = -1; got !== 0 && length < reading.length; length += got) got = readSync(fd, reading, length, reading.length - length, null);
    const text = reading.subarray(0, Math.min(length, MAX_MESSAGE_BYTES)).toString('utf8');
    if (length > MAX_MESSAGE_BYTES) {
      // Recover the id from the tail (where the CLI writes it), else the head, so the refusal reaches the run.
      const tail = Buffer.alloc(EDGE);
      const from = Math.max(0, entry.size - EDGE);
      const got = from > 0 ? readSync(fd, tail, 0, EDGE, from) : 0;
      return { refused: `it is larger than a message may be (${MAX_MESSAGE_BYTES} bytes)`, id: idIn(tail.subarray(0, got).toString('utf8')) ?? idIn(text.slice(0, EDGE)) };
    }
    const line = text.trim();
    if (!line) return { refused: 'it is empty' };
    const guessed = idIn(line.slice(-EDGE)) ?? idIn(line.slice(0, EDGE));
    if (line.includes('\n')) return { refused: 'it is more than one line', id: guessed };
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { refused: 'it could not be read as a message', id: guessed };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { refused: 'it is not a message', id: guessed };
    const own = (parsed as { id?: unknown }).id;
    // Any other id type could not be tracked or matched to its answer.
    if (own !== undefined && typeof own !== 'string' && typeof own !== 'number') return { refused: 'its number is neither text nor a number' };
    return { line, id: own };
  } catch {
    return { refused: 'it could not be read as a message' };
  } finally {
    closeSync(fd);
  }
}
