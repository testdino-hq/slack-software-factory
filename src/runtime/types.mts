// The contract every runtime (host, container) fulfils, and what a run hands to it. A runtime only
// starts and stops the CLI; queueing, rules, auditing and answers are the same for both, in src/core.
import type { ChildProcess } from 'node:child_process';
import type { RuntimeName } from '../core/config.mts';
import type { Thread } from '../core/threads.mts';
import type { Lease } from '../credentials/provider.mts';
import type { Sealed } from './sealed.mts';

export type RunSpec = {
  thread: Thread;
  // Unique per run; the container runtime uses it as the container name.
  runName: string;
  claudeArgs: string[];
  lease: Lease;
  // An unattended run on the closed network; without folders the code is mounted read-only.
  task?: { folders?: Array<{ name: string; dir: string }>; sealed: Sealed; mounts?: Array<{ source: string; target: string; readonly: boolean }> };
};

export type RunHandle = {
  child: ChildProcess;
  stop(): void;
  // Called on every exit path; must be safe to call twice.
  cleanup(): void;
};

// Identifies a run whose runner died without cleaning up.
export type Orphan = { runName: string; sessionId: string };

export interface Runtime {
  readonly name: RuntimeName;
  problem(thread: Thread): string | undefined;
  // Throws CredentialError.
  acquireCredential(): Lease;
  // The repo's path as the run sees it.
  workspaceRoot(thread: Thread): string;
  sessionExists(thread: Thread): boolean;
  start(spec: RunSpec): RunHandle;
  removeOrphan(orphan: Orphan): void;
}
