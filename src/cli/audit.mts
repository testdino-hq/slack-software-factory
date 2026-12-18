#!/usr/bin/env node
// Read-only audit view; flags: --threads, --thread <id>, --run <thread>-<n>, --actor <name>, --limit <n>.
import { existsSync, readFileSync } from 'node:fs';
import { AUDIT_FILE, runEventsFile, type AuditEntry, type TokenTotals } from '../core/audit.mts';

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const runId = option('--run');
if (runId) {
  showRun(runId);
  process.exit(0);
}

const entries = readEntries();
if (argv.includes('--threads')) {
  showThreads(entries);
  process.exit(0);
}

const threadFilter = option('--thread');
const actorFilter = option('--actor');
const limit = Number(option('--limit') ?? 40);
const selected = entries
  .filter((e) => !threadFilter || e.thread === threadFilter)
  .filter((e) => !actorFilter || e.actor === actorFilter || e.actor === `os:${actorFilter}`);
for (const e of threadFilter ? selected : selected.slice(-limit)) console.log(describe(e));
console.log(`\n${selected.length} matching entr${selected.length === 1 ? 'y' : 'ies'} of ${entries.length} in ${AUDIT_FILE}`);

function readEntries(): AuditEntry[] {
  if (!existsSync(AUDIT_FILE)) {
    console.error(`no audit log yet at ${AUDIT_FILE}`);
    process.exit(1);
  }
  // Entries missing a core field are reported, not crashed on.
  const lines = readJsonLines(AUDIT_FILE);
  const usable = lines.filter((e) => ['ts', 'actor', 'action', 'thread'].every((k) => typeof e[k] === 'string'));
  if (usable.length !== lines.length) {
    console.error(`WARNING: ${lines.length - usable.length} entr${lines.length - usable.length === 1 ? 'y is' : 'ies are'} missing a required field and not shown; the log may have been edited`);
  }
  return usable as AuditEntry[];
}

function readJsonLines(file: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch {
      console.error(`WARNING: line ${i + 1} of ${file} is not valid JSON; the log may have been edited or cut short`);
    }
  });
  return out;
}

function describe(e: AuditEntry): string {
  const head = `${e.ts.replace('T', ' ').slice(0, 19)}  ${e.actor.padEnd(16)}  ${(e.run ?? e.thread).padEnd(11)}  ${e.action.padEnd(18)}`;
  switch (e.action) {
    case 'run.queued':
      return `${head}  request ${e.request}: "${clip(e.question, 90)}"`;
    case 'run.dropped':
      return `${head}  request ${e.request} from ${e.sender}: ${e.reason}`;
    case 'run.requested':
      return `${head}  ${e.followUp ? 'follow-up' : 'new thread'}: "${clip(e.question, 90)}"`;
    case 'run.refused':
      return `${head}  ${e.reason}${e.busyWith ? ` (${e.busyWith})` : ''}: "${clip(e.question, 70)}"`;
    case 'run.started':
      return `${head}  model=${e.model} tools=${(e.tools as string[] | undefined)?.join(',')} timeout=${e.timeoutSec}s${e.container ? ` container=${e.container}` : ''}`;
    case 'run.stop_requested':
      return `${head}  ${e.reason} via ${e.via} (${e.stage})`;
    case 'run.finished': {
      const t = e.tokens as TokenTotals | undefined;
      const tools = Object.entries((e.tools as Record<string, number>) ?? {}).map(([k, v]) => `${k}=${v}`).join(' ') || 'no tools';
      return `${head}  ${e.status} in ${(Number(e.elapsedMs) / 1000).toFixed(1)}s, ${tools}, ${e.tokensExact ? '' : 'at least '}${t ? t.output : '?'} tokens out, cost ${e.costUsd ?? 'unknown'}`;
    }
    default:
      return head;
  }
}

function showThreads(all: AuditEntry[]): void {
  const threads = new Map<string, AuditEntry[]>();
  for (const e of all) threads.set(e.thread, [...(threads.get(e.thread) ?? []), e]);
  console.log('thread    first seen           actors            runs  outcomes                       tokens out  first question');
  for (const [id, list] of threads) {
    const finished = list.filter((e) => e.action === 'run.finished');
    const outcomes = new Map<string, number>();
    for (const f of finished) outcomes.set(String(f.status), (outcomes.get(String(f.status)) ?? 0) + 1);
    const refused = list.filter((e) => e.action === 'run.refused').length;
    if (refused) outcomes.set('refused', refused);
    const tokensOut = finished.reduce((sum, f) => sum + ((f.tokens as TokenTotals | undefined)?.output ?? 0), 0);
    const actors = [...new Set(list.map((e) => e.actor))].join(',');
    const first = list.find((e) => e.action === 'run.requested');
    console.log(
      `${id}  ${list[0].ts.replace('T', ' ').slice(0, 19)}  ${actors.padEnd(16)}  ${String(finished.length).padStart(4)}  ${[...outcomes].map(([k, v]) => `${k}=${v}`).join(' ').padEnd(29)}  ${String(tokensOut).padStart(10)}  ${clip(first?.question, 60)}`,
    );
  }
}

function showRun(id: string): void {
  const match = id.match(/^([0-9a-f]{8})-\d+$/);
  const file = match ? runEventsFile(match[1], id) : '';
  if (!match || !existsSync(file)) {
    console.error(`no recorded events for run ${id}`);
    process.exit(1);
  }
  for (const e of readEntries().filter((entry) => entry.run === id)) console.log(describe(e));
  console.log('');
  const events = readJsonLines(file);
  const t0 = Date.parse(String(events[0]?.ts));
  const at = (ts: unknown) => `${((Date.parse(String(ts)) - t0) / 1000).toFixed(1).padStart(6)}s`;
  for (const ev of events) {
    const blocks = (ev.content ?? []) as Array<Record<string, unknown>>;
    if (ev.type === 'assistant') {
      for (const b of blocks) {
        if (b.type === 'tool_use') console.log(`${at(ev.ts)}  tool    ${b.name} ${clip(JSON.stringify(b.input), 130)}`);
        if (b.type === 'text') console.log(`${at(ev.ts)}  said    ${clip(b.text, 130)}`);
      }
    } else if (ev.type === 'user') {
      for (const b of blocks) {
        if (b.type === 'tool_result') console.log(`${at(ev.ts)}  ${b.is_error ? 'REFUSED' : 'got    '} ${b.chars} chars${b.is_error ? `: ${clip(b.preview, 110)}` : ''}`);
      }
    } else if (ev.type === 'result') {
      console.log(`${at(ev.ts)}  result  ${ev.is_error ? 'error' : ev.subtype}, ${ev.num_turns} turns, cost ${ev.total_cost_usd}`);
    }
  }
  console.log(`\n${events.length} events in ${file}`);
}

function clip(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
