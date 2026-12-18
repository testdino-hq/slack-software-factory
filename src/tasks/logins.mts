// Swaps marked passwords (password: `x`) for names on arrival; guessing in free text was wrong both ways.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ISSUED_KEY } from '../knowledge/screen.mts';
import { PATHS } from '../core/config.mts';

// The .json is the record; the .env is derived from it for the browser and never read back.
const recordOf = (threadId: string): string => join(PATHS.logins, `${threadId}.json`);
const givenOf = (threadId: string): string => join(PATHS.logins, `${threadId}.env`);
// Tokens never reach the browser, and passwords never reach a device run.
const nameFor = (n: number, token = false): string => { const word = token ? 'TREX_TOKEN' : 'TREX_PASSWORD'; return n === 1 ? word : `${word}_${n}`; };
const isToken = (name: string): boolean => /^TREX_TOKEN(_\d+)?$/.test(name);
const standIn = (name: string, lead = ''): string =>
  /token/i.test(lead) ? `[token kept by Trex; to pass it to a device run, give ${name}]` : `[password kept by Trex; to enter it, type ${name}]`;

// Logins come in short messages; searching a whole long paste would hold up the queue.
const SEARCHED_CHARS = 8000;
// Kept values are later redacted from all run output, so very short ones would hit ordinary words.
const MIN_LENGTH = 6;

const MARKED = new RegExp(
  // Not the tail of a longer name (github-token, access_token): that is a setting, not a secret given.
  String.raw`(?<![A-Za-z0-9_.-])(?<lead>[*_]{0,2}(?:password|passcode|pwd|pw|token)[*_]{0,2}\s*[:=]\s*)` +
    // Each kind of mark closes only its own kind: a password in curly quotes may hold a straight one.
    String.raw`(?:\x60(?<bq>[^\x60\n]{6,200})\x60|"(?<dq>[^"\n]{6,200})"|\u201c(?<cdq>[^\u201d\n]{6,200})\u201d|'(?<sq>[^'\n]{6,200})'|\u2018(?<csq>[^\u2019\n]{6,200})\u2019)`,
  'gi',
);

function eachPassword(text: string, put: (lead: string, password: string) => string): string {
  const changed = text.slice(0, SEARCHED_CHARS).replace(MARKED, (whole: string, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    const password = groups.bq ?? groups.dq ?? groups.cdq ?? groups.sq ?? groups.csq ?? '';
    // Trex's own stand-ins and placeholders or expressions (${{ ... }}, <your token>) are not passwords.
    return /^\[(password|token) (kept|removed)|^\[TREX_(PASSWORD|TOKEN)|^[$<]|\{\{/.test(password) ? whole : put(groups.lead ?? '', password);
  });
  return changed + text.slice(SEARCHED_CHARS);
}

// named never decreases, so a name is never reused; origins pins each token to the only server it may be sent to.
type Record_ = { passwords: Record<string, string>; named: number; origins?: Record<string, string> };

function stored(threadId: string): Record_ {
  try {
    const kept = JSON.parse(readFileSync(recordOf(threadId), 'utf8')) as Partial<Record_>;
    const passwords = kept.passwords && typeof kept.passwords === 'object' ? (Object.fromEntries(Object.entries(kept.passwords).filter(([, value]) => typeof value === 'string')) as Record<string, string>) : {};
    const origins = kept.origins && typeof kept.origins === 'object' ? (Object.fromEntries(Object.entries(kept.origins).filter(([, value]) => typeof value === 'string')) as Record<string, string>) : {};
    return { passwords, named: Math.max(Number(kept.named) || 0, Object.keys(passwords).length), origins };
  } catch {
    return { passwords: {}, named: 0 };
  }
}

// Quoted with whichever quote the value lacks so it reads back exactly; undefined when none fits.
function asGiven(name: string, value: string): string | undefined {
  if (/[\r\n]/.test(value)) return undefined;
  if (!value.includes("'")) return `${name}='${value}'`;
  if (!value.includes('`')) return `${name}=\`${value}\``;
  // Inside double quotes a backslash-n would be read as a line break.
  if (!value.includes('"') && !/\\[nr]/.test(value)) return `${name}="${value}"`;
  return undefined;
}

// Atomic writes, browser file first, so the record never names a password the file lacks.
function save(threadId: string, record: Record_): void {
  mkdirSync(PATHS.logins, { recursive: true, mode: 0o700 });
  for (const [file, contents] of [
    [givenOf(threadId), `${Object.entries(record.passwords).filter(([name]) => !isToken(name)).map(([name, value]) => asGiven(name, value)).join('\n')}\n`],
    [recordOf(threadId), `${JSON.stringify(record)}\n`],
  ]) {
    const writing = `${file}.${process.pid}.tmp`;
    writeFileSync(writing, contents, { mode: 0o600 });
    chmodSync(writing, 0o600);
    renameSync(writing, file);
  }
}

export function keepLogins(threadId: string, text: string): { text: string; added: string[] } {
  if (!/^[0-9a-f]{8}$/.test(threadId)) return { text: withoutPasswords(text), added: [] };
  const record = stored(threadId);
  const added: string[] = [];
  const out = eachPassword(text, (lead, password) => {
    let name = Object.keys(record.passwords).find((known) => record.passwords[known] === password);
    if (!name) {
      name = nameFor(record.named + 1, /token/i.test(lead));
      // Unquotable for the browser, so not kept, but still removed from the message.
      if (asGiven(name, password) === undefined) return `${lead}[password removed: it could not be kept]`;
      record.named += 1;
      record.passwords[name] = password;
      added.push(name);
    }
    return `${lead}${standIn(name, lead)}`;
  });
  // A key shaped like an issued key is taken even unmarked, or it would reach every record.
  const shaped = out.replace(ISSUED_KEY, (key) => {
    let name = Object.keys(record.passwords).find((known) => record.passwords[known] === key);
    if (!name) {
      name = nameFor(record.named + 1, true);
      record.named += 1;
      record.passwords[name] = key;
      added.push(name);
    }
    return standIn(name, 'token');
  });
  // A token given with an https address in the same message goes to that server and no other.
  const address = /https:\/\/[^\s<>|"'`]+/.exec(text)?.[0];
  if (address) {
    try {
      const origin = new URL(address).origin;
      record.origins = record.origins ?? {};
      for (const name of added.filter(isToken)) record.origins[name] = origin;
    } catch {
      // not an address
    }
  }
  if (added.length > 0) save(threadId, record);
  // Also replaces unmarked repeats of a kept password elsewhere in the message.
  return { text: withoutKept(record.passwords, shaped), added };
}

// For messages refused before they belong to a thread: nothing is kept.
export function withoutPasswords(text: string): string {
  return eachPassword(text, (lead) => `${lead}[password removed]`);
}

// values align with names (browser passwords); tokens are for device runs; both are redacted from text.
export type Logins = { file?: string; names: string[]; values: string[]; tokens: Record<string, string>; origins: Record<string, string> };

export function loginsOf(threadId: string): Logins {
  const record = /^[0-9a-f]{8}$/.test(threadId) ? stored(threadId) : { passwords: {}, named: 0, origins: {} };
  const kept = record.passwords;
  const names = Object.keys(kept).filter((name) => !isToken(name));
  const tokens = Object.fromEntries(Object.entries(kept).filter(([name]) => isToken(name)));
  return { file: names.length > 0 ? givenOf(threadId) : undefined, names, values: names.map((name) => kept[name]), tokens, origins: record.origins ?? {} };
}

// Longest first, so a password that begins with another is replaced whole.
function withoutKept(kept: Record<string, string>, text: string): string {
  return Object.entries(kept)
    .filter(([, value]) => value.length >= MIN_LENGTH)
    .sort(([, a], [, b]) => b.length - a.length)
    .reduce((out, [name, value]) => out.split(value).join(`[${name}]`), text);
}

// For prose only: a replacement could break JSON or other structured text (use withoutLoginsIn).
export function withoutLogins(logins: Logins, text: string): string {
  return !anyKept(logins) ? text : withoutKept({ ...Object.fromEntries(logins.names.map((name, n) => [name, logins.values[n]])), ...logins.tokens }, text);
}

export const anyKept = (logins: Logins): boolean => logins.values.length > 0 || Object.keys(logins.tokens).length > 0;

// Redacts string values only, leaving keys, shape and identifying fields under `asItIs` untouched.
export function withoutLoginsIn<T>(logins: Logins, value: T, asItIs: ReadonlySet<string> = new Set()): T {
  if (!anyKept(logins)) return value;
  const clean = (part: unknown): unknown => {
    if (typeof part === 'string') return withoutLogins(logins, part);
    if (Array.isArray(part)) return part.map(clean);
    if (part && typeof part === 'object') return Object.fromEntries(Object.entries(part).map(([key, inner]) => [key, asItIs.has(key) ? inner : clean(inner)]));
    return part;
  };
  return clean(value) as T;
}

// The forgotten names are never given out again.
export function forgetLogins(threadId: string): boolean {
  if (!/^[0-9a-f]{8}$/.test(threadId)) return false;
  const record = stored(threadId);
  const had = Object.keys(record.passwords).length > 0;
  rmSync(givenOf(threadId), { force: true });
  if (record.named > 0) save(threadId, { passwords: {}, named: record.named });
  return had;
}
