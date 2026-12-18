// Run progress shown in Slack, said by step kind and count only: never a path, query or ticket text.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PATHS } from './config.mts';

export const contextFileOf = (requestId: string): string => join(PATHS.requests, `${requestId}.context.txt`);
export const progressFileOf = (requestId: string): string => join(PATHS.requests, `${requestId}.progress.json`);
const WRITE_EVERY_MS = 300;

type Phase = 'fetching' | 'checking' | 'trimming' | 'publishing';
type Step = { key: string; count: number };
// last: the step in hand when the run ended, so a failed run shows where it stopped.
export type Progress = { startedAt: string; steps: Step[]; current?: string; last?: string; done?: { elapsedMs: number; status: string } };

const PHASES: Record<Phase, string> = {
  fetching: 'Fetching Go modules',
  checking: 'Checking the answer before sending',
  trimming: 'Tightening the answer',
  publishing: 'Publishing the change',
};
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function stepOf(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === 'Read') return /(^|\/)attachments\//.test(String(input.file_path ?? '')) ? 'attachment' : 'read';
  if (tool === 'Grep' || tool === 'Glob') return 'search';
  if (tool === 'Bash') return 'command';
  if (tool === 'Edit' || tool === 'Write') return 'edit';
  if (tool === 'mcp__trex__search_history') return 'history';
  if (tool === 'mcp__trex__get_ticket' || tool === 'mcp__trex__search_tickets') return 'tickets';
  if (tool === 'mcp__trex__list_branches') return 'branches';
  if (tool === 'mcp__trex__open_branch') return 'branch';
  if (tool === 'mcp__trex__propose_knowledge') return 'finding';
  if (tool === 'mcp__trex__start_device_test' || tool === 'mcp__trex__wait_device_test') return 'device';
  // A handed-back file's name is the run's own choice, so it is shown only when it is plainly safe.
  if (tool === 'mcp__trex__hand_back_file') return typeof input.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(input.name) ? `file:${input.name}` : 'file';
  if (tool.startsWith('mcp__browser__')) return 'browser';
  const connection = /^mcp__([a-z][a-z0-9_]*)__/.exec(tool)?.[1];
  return connection ? `connection:${connection}` : undefined;
}

function labelOf(step: Step): string {
  const [kind, detail] = step.key.split(/:(.*)/);
  switch (kind) {
    case 'read': return `Read ${plural(step.count, 'file')}`;
    case 'attachment': return 'Read the attached files';
    case 'search': return `Searched the code (${plural(step.count, 'time')})`;
    case 'command': return `Ran ${plural(step.count, 'command')}`;
    case 'edit': return `Edited ${plural(step.count, 'file')}`;
    case 'history': return 'Checked the commit history';
    case 'tickets': return 'Checked tickets';
    case 'branches': return 'Listed the branches';
    case 'branch': return `Opened ${plural(step.count, 'branch', 'branches')}`;
    case 'finding': return 'Noted a finding for the team';
    case 'device': return 'Testing on a device (GitHub)';
    case 'file': return detail ? `Prepared \`${detail}\`` : 'Prepared a file'; // as code: its marks are not formatting
    case 'browser': return 'Used the product in a browser';
    case 'connection': return detail === 'posthog' ? 'Queried product analytics (PostHog)' : detail === 'azure' ? 'Checked production (Azure)' : `Queried ${detail}`;
    case 'phase': return PHASES[detail as Phase] ?? 'Working';
    default: return 'Working';
  }
}

function shortOf(step: Step): string | undefined {
  const [kind, detail] = step.key.split(/:(.*)/);
  switch (kind) {
    case 'read': return `read ${plural(step.count, 'file')}`;
    case 'attachment': return 'read the attachments';
    case 'search': return plural(step.count, 'code search', 'code searches');
    case 'command': return plural(step.count, 'command');
    case 'edit': return `edited ${plural(step.count, 'file')}`;
    case 'history': return 'commit history';
    case 'tickets': return 'tickets';
    case 'branches': return 'listed branches';
    case 'branch': return `opened ${plural(step.count, 'branch', 'branches')}`;
    case 'finding': return 'noted a finding';
    case 'device': return 'device run';
    case 'file': return detail ? `prepared \`${detail}\`` : 'prepared a file';
    case 'browser': return 'browser';
    case 'connection': return detail === 'posthog' ? 'PostHog' : detail === 'azure' ? 'Azure' : detail;
    case 'phase': return detail === 'checking' ? 'checked once' : detail === 'trimming' ? 'tightened' : undefined;
    default: return undefined;
  }
}

const clock = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
};

export function renderWorking(progress: Progress, now = Date.now()): string {
  return [`*Working* · ${clock(now - Date.parse(progress.startedAt))}`, renderSteps(progress)].join('\n');
}
// Without the clock, so a caller can tell whether anything but the time has changed.
export function renderSteps(progress: Progress): string {
  const failed = progress.done && progress.done.status !== 'succeeded';
  const mark = (step: Step): string => (step.key === progress.current && !progress.done ? '◐' : failed && step.key === (progress.last ?? progress.current) ? '✕' : '✓');
  const lines = progress.steps.map((step) => `${mark(step)}  ${labelOf(step)}`);
  return (lines.length > 0 ? lines : ['◐  Starting']).join('\n');
}

export function renderDone(progress: Progress): string {
  const done = progress.done;
  const said = progress.steps.map(shortOf).filter((part): part is string => Boolean(part));
  const head = !done ? 'Ended' : done.status === 'succeeded' ? `✓ Done in ${clock(done.elapsedMs)}` : `✕ Stopped after ${clock(done.elapsedMs)}`;
  return [head, ...said].join(' · ');
}

export function readProgress(file: string): Progress | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Progress;
    return typeof parsed.startedAt === 'string' && Array.isArray(parsed.steps) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// Written atomically, throttled while working and immediately on finish.
export class ProgressWriter {
  private readonly file: string;
  private progress: Progress;
  private writtenAt = 0;
  private pending: NodeJS.Timeout | undefined;

  constructor(file: string, startedAt = new Date()) {
    this.file = file;
    this.progress = { startedAt: startedAt.toISOString(), steps: [] };
  }

  tool(name: string, input: Record<string, unknown>): void {
    const key = stepOf(name, input);
    if (key) this.step(key);
  }

  phase(phase: Phase): void {
    this.step(`phase:${phase}`);
  }

  finish(elapsedMs: number, status: string): void {
    this.progress.last = this.progress.current;
    this.progress.current = undefined;
    this.progress.done = { elapsedMs, status };
    clearTimeout(this.pending);
    this.pending = undefined;
    // A run refused or stopped before its first step writes nothing at all.
    if (this.progress.steps.length > 0) this.write();
  }

  private step(key: string): void {
    const found = this.progress.steps.find((step) => step.key === key);
    if (found) found.count += 1;
    else this.progress.steps.push({ key, count: 1 });
    this.progress.current = key;
    this.soon();
  }

  private soon(): void {
    const wait = WRITE_EVERY_MS - (Date.now() - this.writtenAt);
    if (wait <= 0) return this.write();
    this.pending ??= setTimeout(() => {
      this.pending = undefined;
      this.write();
    }, wait);
    this.pending.unref(); // never what keeps a finished run's process alive
  }

  private write(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const part = `${this.file}.part-${process.pid}`;
      writeFileSync(part, JSON.stringify(this.progress));
      renameSync(part, this.file);
      this.writtenAt = Date.now();
    } catch {
      // Progress is a courtesy: the work goes on without it.
    }
  }
}
