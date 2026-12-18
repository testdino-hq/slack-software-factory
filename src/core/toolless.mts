// One short call to a model with no tools and none of the operator's settings: its rules are its only instructions.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PATHS, type Config } from './config.mts';
import { CredentialError } from '../credentials/provider.mts';
import { runtimeFor } from '../runtime/index.mts';

// `text` is the model's reply, untrimmed; `problem` says why there is none.
export type Said = { text?: string; problem?: string; costUsd?: number };

// Throws only when the call cannot even be set up (its folder cannot be made).
export async function askToolless(config: Config, call: { folder: string; model: string; rules: string; input: string; timeoutMs: number }): Promise<Said> {
  let credential: Record<string, string>;
  try {
    credential = runtimeFor(config.runtime, config).acquireCredential().env;
  } catch (err) {
    if (!(err instanceof CredentialError)) throw err;
    return { problem: `no credential: ${err.message}` };
  }
  // An empty folder with git stopped above it, so there is nothing for the model to read.
  const cwd = join(PATHS.state, call.folder);
  mkdirSync(cwd, { recursive: true });
  const { timeoutMs } = call;
  return new Promise<Said>((done) => {
    // Detached into its own process group so everything it started can be ended together.
    const child = spawn(
      'claude',
      ['--print', '--output-format', 'json', '--model', call.model, '--tools', '', '--permission-prompts', 'none', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--system-prompt', call.rules],
      {
        cwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', USER: process.env.USER ?? '', LANG: process.env.LANG ?? 'en_US.UTF-8', GIT_CEILING_DIRECTORIES: dirname(cwd), ...credential },
      },
    );
    // Out of file handles, spawn returns a process without pipes; thrown before any listener is set up.
    if (!child.stdout || !child.stdin) throw new Error('the Claude CLI could not be given its input and output');
    let out = '';
    let exited = false;
    let settled = false;
    const endGroup = (): void => {
      // After exit the group id may be reused, so it is never signalled then.
      if (exited || child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const onTerm = (): void => {
      endGroup();
      process.exit(143);
    };
    const onInt = (): void => {
      endGroup();
      process.exit(130);
    };
    const settle = (said: Said): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      child.stdout.destroy(); // something it started may still hold this open
      done(said);
    };
    const timer = setTimeout(() => {
      endGroup();
      settle({ problem: `no answer within ${timeoutMs / 1000}s` });
    }, timeoutMs);
    process.once('SIGTERM', onTerm);
    process.once('SIGINT', onInt);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
    child.once('error', (err) => {
      exited = true;
      settle({ problem: `the Claude CLI could not be started: ${err.message}` });
    });
    child.once('exit', () => (exited = true));
    child.once('close', (code) => {
      let reply: { is_error?: unknown; result?: unknown; total_cost_usd?: unknown };
      try {
        reply = JSON.parse(out);
      } catch {
        return settle({ problem: `the Claude CLI gave no readable answer (exit ${code})` });
      }
      const costUsd = typeof reply.total_cost_usd === 'number' ? reply.total_cost_usd : undefined;
      // The reply is not logged: it may echo the message or name an account.
      if (reply.is_error === true || typeof reply.result !== 'string') return settle({ problem: 'the Claude CLI reported an error', costUsd });
      settle({ text: reply.result, costUsd });
    });
    child.stdin.on('error', () => undefined); // a CLI that exits at once closes this before it is written to
    child.stdin.end(call.input);
  });
}
