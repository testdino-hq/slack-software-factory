// Runs the Claude CLI on this machine as the operator with its own login, isolated by CLI flags only.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../core/config.mts';
import type { Thread } from '../core/threads.mts';
import { machineLogin } from '../credentials/provider.mts';
import type { Orphan, RunHandle, RunSpec, Runtime } from './types.mts';

export function hostRuntime(config: Config): Runtime {
  return {
    name: 'host',
    problem: () => undefined,
    acquireCredential: machineLogin,
    workspaceRoot: (thread) => thread.repo,

    // The CLI stores sessions per working directory under the operator's own config folder.
    sessionExists(thread: Thread): boolean {
      const slug = thread.repo.replace(/[^a-zA-Z0-9]/g, '-');
      return existsSync(join(process.env.HOME ?? '', '.claude', 'projects', slug, `${thread.sessionId}.jsonl`));
    },

    start(spec: RunSpec): RunHandle {
      // Own process group: Ctrl-C reaches only the runner, and stop kills everything the CLI started.
      const child = spawn('claude', spec.claudeArgs, {
        cwd: spec.thread.repo,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          USER: process.env.USER ?? '',
          LANG: process.env.LANG ?? 'en_US.UTF-8',
        },
      });
      // Once the CLI has exited its process-group id is free for reuse, so never signal it after that.
      let exited = false;
      child.once('exit', () => {
        exited = true;
      });
      child.once('error', () => {
        exited = true;
      });
      let forceTimer: NodeJS.Timeout | undefined;
      const killGroup = (signal: NodeJS.Signals) => {
        if (exited || !child.pid) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          // The group is already gone.
        }
      };
      return {
        child,
        stop() {
          killGroup('SIGTERM');
          forceTimer ??= setTimeout(() => killGroup('SIGKILL'), config.stopGraceSec * 1000).unref();
        },
        cleanup: () => killGroup('SIGKILL'),
      };
    },

    // The session id appears on the orphaned CLI's command line and on no other process.
    removeOrphan({ sessionId }: Orphan): void {
      const found = spawnSync('pgrep', ['-f', `(session-id|resume) ${sessionId}`], { encoding: 'utf8' });
      for (const pid of (found.stdout ?? '').split('\n').filter(Boolean).map(Number)) {
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, 'SIGKILL');
            break;
          } catch {
            // Not a group leader, or already gone.
          }
        }
      }
    },
  };
}
