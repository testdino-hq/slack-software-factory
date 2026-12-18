// Mid-run questions to the thread as write-once bridge files: <n>.json, .posted, .answer.json, .closed.
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS } from '../core/config.mts';

// Prefix of a queued continuation: a stop calls it off and its report carries the earlier run's files.
export const CONTINUE = 'Continue the request above from where the last run stopped.';
export const ASKS_PER_RUN = 3;
export const MAX_QUESTION_CHARS = 800;

// browser: the asking run has a browser, which a password given now cannot reach.
export type Ask = { n: number; question: string; askedAt: string; browser: boolean; posted: boolean; answered: boolean; closed: boolean };

const THREAD = /^[0-9a-f]{8}$/;
const folderOf = (thread: string): string => {
  if (!THREAD.test(thread)) throw new Error(`not a thread: ${thread}`);
  return join(PATHS.bridge, thread, 'asks');
};

// Written aside then hard-linked into place, so readers never see half a file; false if already there.
function once(path: string, content: string): boolean {
  const aside = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(aside, content, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(aside, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    rmSync(aside, { force: true });
  }
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function asksOf(thread: string): Ask[] {
  const folder = folderOf(thread);
  if (!existsSync(folder)) return [];
  const names = new Set(readdirSync(folder));
  return [...names]
    .map((name) => /^(\d+)\.json$/.exec(name))
    .filter((found): found is RegExpExecArray => found !== null)
    .flatMap((found) => {
      const n = Number(found[1]);
      const kept = readJson<{ question: string; askedAt: string; browser?: boolean }>(join(folder, found[0]));
      if (typeof kept?.question !== 'string' || typeof kept.askedAt !== 'string') return [];
      return [{ n, question: kept.question, askedAt: kept.askedAt, browser: kept.browser === true, posted: names.has(`${n}.posted`), answered: names.has(`${n}.answer.json`), closed: names.has(`${n}.closed`) }];
    })
    .sort((a, b) => a.n - b.n);
}

// The text must already have been through withoutLogins.
export function ask(thread: string, question: string, browser = false): number {
  const text = question.trim();
  if (!text) throw new Error('the question is empty');
  if (text.length > MAX_QUESTION_CHARS) throw new Error(`a question is at most ${MAX_QUESTION_CHARS} characters`);
  const open = asksOf(thread).filter((each) => !each.closed);
  if (open.length >= ASKS_PER_RUN) throw new Error(`this run has asked its ${ASKS_PER_RUN} questions; carry on without, and say in your answer what is missing`);
  mkdirSync(folderOf(thread), { recursive: true });
  for (let n = (asksOf(thread).at(-1)?.n ?? 0) + 1; ; n += 1) {
    if (once(join(folderOf(thread), `${n}.json`), JSON.stringify({ question: text, askedAt: new Date().toISOString(), browser }))) return n;
  }
}

export const toPost = (thread: string): Ask[] => asksOf(thread).filter((each) => !each.posted && !each.closed);
export const markPosted = (thread: string, n: number): boolean => once(join(folderOf(thread), `${n}.posted`), new Date().toISOString());

// A reply answers the newest posted question still open.
export const openAsk = (thread: string): Ask | undefined => asksOf(thread).filter((each) => each.posted && !each.answered && !each.closed).at(-1);

// Slack may redeliver a message, so each is taken as an answer only once.
const seenFile = (thread: string, messageTs: string): string => join(folderOf(thread), `seen-${messageTs.replace(/[^0-9.]/g, '')}`);
export const firstTime = (thread: string, messageTs: string): boolean => {
  mkdirSync(folderOf(thread), { recursive: true });
  return once(seenFile(thread, messageTs), '');
};
export const answeredBefore = (thread: string, messageTs: string): boolean => existsSync(seenFile(thread, messageTs));

// `text` has tokens already replaced; false (so the reply is its own request) if answered or closed first.
export function answer(thread: string, n: number, by: string, text: string): boolean {
  if (!once(join(folderOf(thread), `${n}.answer.json`), JSON.stringify({ by, text, at: new Date().toISOString() }))) return false;
  return !existsSync(join(folderOf(thread), `${n}.closed`));
}

export function answerTo(thread: string, n: number): { by: string; text: string } | undefined {
  return readJson<{ by: string; text: string }>(join(folderOf(thread), `${n}.answer.json`));
}

// Gives back the posting claim when the post failed.
export const unmarkPosted = (thread: string, n: number): void => rmSync(join(folderOf(thread), `${n}.posted`), { force: true });

// After this, a later reply is a new request like any other.
export function closeAsks(thread: string): void {
  for (const each of asksOf(thread)) if (!each.closed) once(join(folderOf(thread), `${each.n}.closed`), new Date().toISOString());
}
