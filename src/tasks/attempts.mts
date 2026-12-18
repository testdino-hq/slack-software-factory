// Host-side attempt log: each retry must name the failure and its change; repeats are refused.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA } from '../core/config.mts';

export type Reason = { lastFailure?: string; thisChange?: string };
type Started = { id: string; label: string; fingerprint: string; lastFailure?: string; thisChange?: string; at: string };
type Ended = { id: string; conclusion: string; failedAt?: string };
export type Attempt = Started & { conclusion?: string; failedAt?: string };

const MIN_REASON = 15;
const SHOWN = 160;
// A plain name, never a path.
const THREAD = /^[A-Za-z0-9-]{1,64}$/;

const fileOf = (thread: string): string => {
  if (!THREAD.test(thread)) throw new Error(`not a thread: ${thread}`);
  return join(DATA, 'devicelab', `${thread}.attempts.jsonl`);
};

// Key order and whitespace are normalised, so an added space does not make a new attempt.
export function fingerprintOf(parts: Record<string, unknown>): string {
  const stable = (value: unknown): unknown =>
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((key) => [key, stable((value as Record<string, unknown>)[key])]))
      : Array.isArray(value) ? value.map(stable) : value;
  return createHash('sha256').update(JSON.stringify(stable(parts))).digest('hex').slice(0, 16);
}

export function attemptsOf(thread: string): Attempt[] {
  const file = fileOf(thread);
  if (!existsSync(file)) return [];
  const byId = new Map<string, Attempt>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let entry: Partial<Started & Ended>;
    try {
      entry = JSON.parse(line) as Partial<Started & Ended>;
    } catch {
      continue;
    }
    if (typeof entry.id !== 'string') continue;
    if (typeof entry.fingerprint === 'string') byId.set(entry.id, { ...(entry as Started) });
    else if (typeof entry.conclusion === 'string') {
      const started = byId.get(entry.id);
      if (started) byId.set(entry.id, { ...started, conclusion: entry.conclusion, failedAt: entry.failedAt });
    }
  }
  return [...byId.values()];
}

const append = (thread: string, entry: Started | Ended): void => {
  mkdirSync(dirname(fileOf(thread)), { recursive: true });
  appendFileSync(fileOf(thread), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
};

// This run's attempts after its last pass: the loop a new attempt answers to.
function current(thread: string, since?: string): Attempt[] {
  const mine = attemptsOf(thread).filter((each) => !since || each.at >= since);
  const lastPassed = mine.map((each) => each.conclusion === 'success').lastIndexOf(true);
  return mine.slice(lastPassed + 1);
}

// Every retry needs a reason even after a "success", since a run's own scripts decide what success means.
export function refusalOf(thread: string, fingerprint: string, reason: Reason, since?: string): string | undefined {
  const mine = attemptsOf(thread).filter((each) => !since || each.at >= since);
  const ended = mine.filter((each) => each.conclusion !== undefined);
  if (ended.length === 0) return undefined;
  const last = ended.at(-1) as Attempt;
  const failed = current(thread, since).filter((each) => each.conclusion !== undefined && each.conclusion !== 'success');
  const same = failed.find((each) => each.fingerprint === fingerprint);
  if (same) return `this is the same as attempt ${same.id} (${same.label}), which ended in ${same.conclusion}${same.failedAt ? ` at "${same.failedAt}"` : ''}: change what its failure points to before trying again`;
  const short = (text: string | undefined): boolean => typeof text !== 'string' || text.trim().length < MIN_REASON;
  if (short(reason.lastFailure) || short(reason.thisChange)) {
    return `attempt ${last.id} (${last.label}) ended in ${last.conclusion}${last.failedAt ? ` at "${last.failedAt}"` : ''}. Before another, read its output, then give last_failure (what it showed that needs another attempt, quoting the line) and this_change (what this attempt does differently because of it)`;
  }
  return undefined;
}

export function recordStart(thread: string, id: string, label: string, fingerprint: string, reason: Reason): void {
  const cut = (text: string | undefined): string | undefined => (typeof text === 'string' && text.trim() ? text.trim().slice(0, 1000) : undefined);
  append(thread, { id, label, fingerprint, lastFailure: cut(reason.lastFailure), thisChange: cut(reason.thisChange), at: new Date().toISOString() });
}

export function recordEnd(thread: string, id: string, conclusion: string, failedAt?: string): void {
  append(thread, { id, conclusion, ...(failedAt ? { failedAt: failedAt.slice(0, 200) } : {}) });
}

// Holds run-written words, so callers must show them as text, never markup.
export function attemptLines(thread: string, since?: string): string[] {
  return attemptsOf(thread).filter((each) => !since || each.at >= since).map((each, n) => {
    const why = each.thisChange ? each.thisChange.replace(/\s+/g, ' ').slice(0, SHOWN) : 'first try';
    const end = each.conclusion === undefined ? 'running' : each.conclusion === 'success' ? 'passed' : `${each.conclusion}${each.failedAt ? ` at ${each.failedAt}` : ''}`;
    return `Attempt ${n + 1} (${each.label}): ${why} → ${end}`;
  });
}
