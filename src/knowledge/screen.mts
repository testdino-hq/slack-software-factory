// Rule-based screening of model-written proposals (shape, real evidence, no secrets or contacts) before review.
import type { Bundle } from '../core/bundle.mts';
import { mirrorDir } from '../core/mirrors.mts';
import { git } from '../core/workspace.mts';
import type { Evidence, KnowledgeKind, Proposal } from './types.mts';

const KINDS: KnowledgeKind[] = ['repo', 'link', 'fact', 'finding'];
const MIN_CHARS = 30;
// One claim, not an essay: everything approved is read by every run.
const MAX_CHARS = 700;
const MAX_EVIDENCE = 6;
const MAX_PATH_CHARS = 300;
export const MAX_PROPOSALS_PER_RUN = 80;
export const MAX_REPLACED = 8;

// Invisible or terminal-altering characters, so what a reviewer reads is exactly what is stored.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const hasUnseen = (text: string): boolean => UNSEEN.test(text);
// For printing text stored before this rule or from elsewhere.
export const shown = (text: string): string => text.replace(new RegExp(UNSEEN.source, 'gu'), '\uFFFD');

// Whole keys in issued shapes, taken out of a message as a token even when unlabelled.
// Add your own products' key prefixes here, so a key pasted bare into Slack is never stored.
export const ISSUED_KEY = /\b(?:glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|[sr]k_live_[0-9A-Za-z]{24,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{20,}|sk-ant-[A-Za-z0-9_-]{30,})/g;

// Issued-credential shapes never occur in honest text, so pushes to repositories are scanned for them too.
export const ISSUED_CREDENTIAL = /glpat-[A-Za-z0-9_-]{20,}|[sr]k_live_[0-9A-Za-z]{24,}|sk-ant-|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|xox[abprs]-[A-Za-z0-9]|ATATT[A-Za-z0-9_=-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./;

// A letters-and-digits value assigned to a secret-like name; a value with no digit is taken for prose.
export const ASSIGNED_CREDENTIAL = /(password|passwd|secret|token|api[_ -]?key)s?\s*(is\s*)?[:=]\s*["'`]?(?=[^\s"'`]*\d)(?=[^\s"'`]*[A-Za-z])[^\s"'`]{8,}/i;

const NOT_TO_BE_KEPT: Array<[what: string, pattern: RegExp]> = [
  ['a credential', ISSUED_CREDENTIAL],
  ['a credential', ASSIGNED_CREDENTIAL],
  // Unassigned form needs two digits in one word, so "http2-streaming" or "base64url-encoded" stay prose.
  ['a credential', /(password|passwd|secret|token|api[_ -]?key)s?(\s+(is|was|of|for|to|as))?\s+["'`]?(?=[A-Za-z_]*\d[A-Za-z_]*\d)(?=\d*[A-Za-z_])[A-Za-z0-9_]{10,}(?![A-Za-z0-9_-])/i],
  ['an email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ['a Slack user', /<@[UW][A-Z0-9]{6,}>/],
];

type Screened = { proposal: Proposal } | { problem: string };

// Wording checks alone, which a person's own edit must pass too.
export function textProblem(text: string): string | undefined {
  if (hasUnseen(text)) return 'the text contains characters that cannot be seen or that change how a terminal shows it';
  if (text.length < MIN_CHARS || text.length > MAX_CHARS) return `"text" must be ${MIN_CHARS} to ${MAX_CHARS} characters, one claim; it is ${text.length}`;
  const kept = NOT_TO_BE_KEPT.find(([, pattern]) => pattern.test(text));
  return kept ? `the text contains what looks like ${kept[0]}, which is never kept as knowledge` : undefined;
}

export function screen(raw: unknown, bundle: Bundle): Screened {
  const given = (raw ?? {}) as { kind?: unknown; repos?: unknown; text?: unknown; evidence?: unknown; replaces?: unknown };
  if (!KINDS.includes(given.kind as KnowledgeKind)) return { problem: `"kind" must be one of: ${KINDS.join(', ')}` };
  const kind = given.kind as KnowledgeKind;
  if (typeof given.text !== 'string') return { problem: '"text" is required' };
  // One line, so an entry cannot start a line of its own in what a run is told.
  const text = given.text.replace(/[ \t\r\n]+/g, ' ').trim();
  const wording = textProblem(text);
  if (wording) return { problem: wording };

  const known = new Map(bundle.repos.map((repo) => [repo.name, repo]));
  if (!Array.isArray(given.repos) || given.repos.length === 0) return { problem: '"repos" must name at least one repository' };
  const repos = [...new Set(given.repos.map(String))];
  const stranger = repos.find((name) => !known.has(name));
  if (stranger !== undefined) return { problem: `no repository named "${stranger}". The repositories are: ${[...known.keys()].join(', ')}` };
  if (kind === 'link' && repos.length < 2) return { problem: 'a link is about how repositories connect, so "repos" must name two or more' };
  if (kind === 'repo' && repos.length !== 1) return { problem: 'a "repo" entry describes one repository, so "repos" must name exactly one' };

  if (!Array.isArray(given.evidence) || given.evidence.length === 0) return { problem: '"evidence" must list at least one file that shows the claim' };
  if (given.evidence.length > MAX_EVIDENCE) return { problem: `at most ${MAX_EVIDENCE} evidence files` };
  const evidence: Evidence[] = [];
  for (const item of given.evidence as Array<{ repo?: unknown; path?: unknown; branch?: unknown }>) {
    const repo = known.get(String(item?.repo));
    if (!repo) return { problem: `evidence names no known repository: "${String(item?.repo)}"` };
    const branch = item.branch === undefined ? repo.branch : String(item.branch);
    const pin = Object.hasOwn(repo.branches, branch) ? repo.branches[branch] : undefined;
    if (!pin) return { problem: `evidence names a branch ${repo.name} does not have: "${branch}"` };
    const path = String(item?.path ?? '').replace(/^\.?\/+/, '');
    // Hidden characters or line breaks could draw false lines in front of the reviewer.
    if (hasUnseen(path) || path.length > MAX_PATH_CHARS) return { problem: 'an evidence path contains characters that cannot be seen, or is too long' };
    // Must be a file (blob) at the pinned commit the run was reading, not a folder.
    if (!path || path.split('/').includes('..') || git(mirrorDir(repo.name), ['cat-file', '-t', `${pin.commit}:${path}`]).stdout.trim() !== 'blob') {
      return { problem: `evidence file not found in ${repo.name} at branch ${branch}: "${path}" (give the path inside the repository, without the repository's folder name)` };
    }
    evidence.push({ repo: repo.name, path, branch, commit: pin.commit });
  }
  if (repos.some((name) => !evidence.some((e) => e.repo === name))) return { problem: 'every repository named in "repos" needs at least one evidence file from it' };
  const replaces = Array.isArray(given.replaces) ? [...new Set(given.replaces.map(String).filter((id) => /^k\d+$/.test(id)))] : [];
  if (replaces.length > MAX_REPLACED) return { problem: `one entry may replace at most ${MAX_REPLACED} proposals; merge fewer at a time` };
  return { proposal: { kind, repos, text, evidence, ...(replaces.length > 0 ? { replaces } : {}) } };
}
