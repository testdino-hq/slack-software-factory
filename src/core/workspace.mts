// Read-only per-commit copies holding only tracked files, so a run never sees .env files, keys or local edits.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import { DATA, PATHS } from './config.mts';

export class SnapshotError extends Error {}

const GIT_TIMEOUT_MS = 120_000; // a stuck git must not hang the sender for ever
const BUILDING = /\.building-(\d+)(\.index(\.lock)?)?$/;

// One immutable copy per commit, shared by every thread that reads that commit.
export function snapshotOf(store: string, name: string, commit: string): string {
  mkdirSync(PATHS.snapshots, { recursive: true });
  removeAbandonedBuilds(PATHS.snapshots);
  const dir = join(PATHS.snapshots, `${name}-${commit.slice(0, 12)}`);
  if (!existsSync(dir)) exportCommit(store, commit, dir);
  // The folder name holds only the start of the commit id; the note beside it holds all of it.
  const noted = existsSync(noteFile(dir)) ? readFileSync(noteFile(dir), 'utf8').trim() : '';
  if (noted !== commit) {
    throw new SnapshotError(`the copy at ${dir} is not marked as commit ${commit}; remove that folder and its .commit note, then ask again`);
  }
  return dir;
}

const noteFile = (dir: string) => `${dir}.commit`;

// Built beside its final place and renamed in, so a half-written copy is never used; the first rename wins.
function exportCommit(store: string, commit: string, dir: string): void {
  console.error(`[copy] preparing a clean copy of ${basename(dir)}`);
  const building = `${dir}.building-${process.pid}`;
  const indexFile = `${building}.index`;
  try {
    mkdirSync(building, { recursive: true });
    // A throwaway index, not `git archive`, which would drop whatever .gitattributes marks export-ignore.
    const env = { GIT_INDEX_FILE: indexFile, GIT_WORK_TREE: building };
    must(git(store, ['read-tree', commit], env), `could not read commit ${commit.slice(0, 12)}`);
    // --force: on a case-blind disk, files differing only by case would otherwise make the whole copy fail.
    must(git(store, ['checkout-index', '--all', '--force', `--prefix=${building}${sep}`], env), `could not copy commit ${commit.slice(0, 12)}`);
    noteNamesLostToLetterCase(store, commit, building);
    removeLinksLeadingOutside(building);
    must(spawnSync('chmod', ['-R', 'a-w', building], { encoding: 'utf8' }), 'could not make the copy read-only');
    // A folder cannot be renamed while it is itself read-only, so its top level is locked last.
    must(spawnSync('chmod', ['u+w', building], { encoding: 'utf8' }), 'could not prepare the copy for its final place');
    // The note goes first: a copy without its note would refuse every thread on this commit.
    writeFileSync(noteFile(dir), `${commit}\n`);
    try {
      renameSync(building, dir);
    } catch (err) {
      if (!existsSync(dir)) throw err;
      return; // someone else finished the same commit first; theirs is used
    }
    must(spawnSync('chmod', ['a-w', dir], { encoding: 'utf8' }), 'could not make the copy read-only');
  } finally {
    rmSync(indexFile, { force: true });
    removeTree(building);
  }
}

// Logs files lost to case folding, which would otherwise look like missing or wrong files to a run.
function noteNamesLostToLetterCase(store: string, commit: string, building: string): void {
  const probe = join(building, '.Trex-Case-Probe');
  writeFileSync(probe, '');
  const ignoresCase = existsSync(probe.toLowerCase());
  rmSync(probe);
  if (!ignoresCase) return;
  const names = git(store, ['ls-tree', '-r', '-z', '--name-only', commit]).stdout.split('\0').filter(Boolean);
  const lost = names.length - new Set(names.map((name) => name.toLowerCase())).size;
  if (lost > 0) console.error(`[copy] ${lost} file(s) in this commit differ from another only by letter case; this disk keeps one of each pair`);
}

// A tracked symlink leading outside the copy would let a run read this machine's files, so it is removed.
function removeLinksLeadingOutside(root: string): void {
  const realRoot = realpathSync.native(root);
  // Resolved fully, not read as text: a link through another link then "up one" can land outside.
  const staysInside = (path: string): boolean => {
    if (isAbsolute(readlinkSync(path))) return false; // would stop pointing here once the copy is moved into place
    try {
      const real = realpathSync.native(path);
      return real === realRoot || real.startsWith(realRoot + sep);
    } catch {
      return false; // points at nothing now; whatever appears there later must not become readable
    }
  };
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        if (!staysInside(path)) unlinkSync(path);
      } else if (entry.isDirectory()) {
        walk(path);
      }
    }
  };
  walk(root);
}

export function removeAbandonedBuilds(folder: string): void {
  for (const name of readdirSync(folder)) {
    const pid = Number(name.match(BUILDING)?.[1]);
    // Nothing of this process exists yet when this runs, so its own id marks a leftover too.
    if (!pid || (pid !== process.pid && isAlive(pid))) continue;
    const path = join(folder, name);
    try {
      if (lstatSync(path).isDirectory()) removeTree(path);
      else rmSync(path, { force: true });
    } catch {
      // another command cleared it first
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Only folders are opened up: files may be hard-linked into other copies, which would share a chmod.
export function removeTree(path: string): void {
  if (!existsSync(path)) return;
  const openFolders = (folder: string): void => {
    chmodSync(folder, 0o755);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) openFolders(join(folder, entry.name));
    }
  };
  if (lstatSync(path).isDirectory()) openFolders(path);
  rmSync(path, { recursive: true, force: true });
}

type Finished = { status: number | null; stderr: string | null; error?: Error };

export function must(done: Finished, what: string): void {
  if (done.status === 0) return;
  throw new SnapshotError(`${what}: ${done.error?.message ?? done.stderr?.trim() ?? 'no details'}`);
}

// A bare env keeps a stray GIT_DIR out, and the ceiling stops git climbing from data/ into an enclosing repo.
export const GIT_ENV = (): Record<string, string> => ({ PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: DATA });

export function git(repo: string, args: string[], extraEnv: Record<string, string> = {}) {
  const done = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024, // a large repository's file list is several megabytes; the default would fail it
    env: { ...GIT_ENV(), ...extraEnv },
  });
  if (done.error) throw new SnapshotError(`git could not be run: ${done.error.message}`);
  return done;
}
