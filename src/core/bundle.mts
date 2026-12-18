// A bundle pins every branch of every repository at one moment, so code never changes under a thread.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLI_ENTRY, nodeBinary, PATHS, realPath, type Config } from './config.mts';
import { branchesOf, mirrorDir, refreshMirrors, type BranchPin } from './mirrors.mts';
import { removeAbandonedBuilds, removeTree, snapshotOf, SnapshotError } from './workspace.mts';

type PinnedRepo = { name: string; branch: string; commit: string; branches: Record<string, BranchPin> };
export type Bundle = { id: string; repos: PinnedRepo[] };
export type Prepared = { bundle: string; dir: string; stale: Stale[] };

// A repository whose store could not be refreshed when the bundle was made.
export type Stale = { repo: string; refreshedAt: string };

const BRANCHES_FOLDER = 'branches';
const bundleDir = (id: string): string => join(PATHS.bundles, id);
const bundleFile = (id: string): string => join(PATHS.bundles, `${id}.json`);

// Every failure surfaces as a SnapshotError, which callers turn into a refusal.
export async function prepareBundle(config: Config, patient = false): Promise<Prepared & { pinned: Bundle }> {
  try {
    const mirrors = await refreshMirrors(config, patient);
    const repos = mirrors.map(({ spec, dir }): PinnedRepo => {
      const branches = branchesOf(dir);
      const main = branches[spec.branch];
      if (!main) throw new SnapshotError(`${spec.name} has no branch "${spec.branch}" (set "branch" for it in config/trex.json)`);
      return { name: spec.name, branch: spec.branch, commit: main.commit, branches };
    });
    const pins = repos.map((r) => [r.name, r.branch, Object.entries(r.branches).map(([name, pin]) => [name, pin.commit]).sort()]);
    const bundle: Bundle = { id: hashOf(pins), repos };
    const stale = mirrors.filter((m) => m.problem !== undefined).map((m) => ({ repo: m.spec.name, refreshedAt: m.refreshedAt }));
    for (const m of mirrors) if (m.problem !== undefined) console.error(`[copy] could not refresh ${m.spec.name}: ${m.problem}`);
    return { bundle: bundle.id, pinned: bundle, dir: realPath(layOut(bundle)), stale };
  } catch (err) {
    if (err instanceof SnapshotError) throw err;
    throw new SnapshotError(`could not prepare a copy of the code: ${(err as Error).message}`);
  }
}

// The same commits always give the same id, so threads that start on the same code share one bundle.
const hashOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);

// Runs in a child so the Slack gateway can keep renewing its role lease while a large commit is copied.
export function prepareBundleInChild(): Promise<Prepared> {
  return new Promise((done, failed) => {
    const child = spawn(nodeBinary(), [CLI_ENTRY, 'repos', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      err += chunk;
      process.stderr.write(chunk);
    });
    child.once('error', (problem) => failed(new SnapshotError(`could not prepare a copy of the code: ${problem.message}`)));
    child.once('close', (code) => {
      const refusal = err.match(/^\[refused\] (.*)$/m)?.[1];
      try {
        if (code !== 0) throw new Error(refusal ?? (err.trim().split('\n').at(-1) || `it ended with code ${code}`));
        done(JSON.parse(out));
      } catch (problem) {
        failed(new SnapshotError(refusal ?? `could not prepare a copy of the code: ${(problem as Error).message}`));
      }
    });
  });
}

export function loadBundle(id: string): Bundle | undefined {
  if (!/^[0-9a-f]{12}$/.test(id) || !existsSync(bundleFile(id))) return undefined;
  try {
    const bundle: Bundle = JSON.parse(readFileSync(bundleFile(id), 'utf8'));
    return bundle?.id === id && Array.isArray(bundle.repos) && bundle.repos.length > 0 ? bundle : undefined;
  } catch {
    return undefined;
  }
}

// Built beside its final place and renamed in, so a half-built bundle is never used; the first rename wins.
function layOut(bundle: Bundle): string {
  mkdirSync(PATHS.bundles, { recursive: true });
  removeAbandonedBuilds(PATHS.bundles);
  const dir = bundleDir(bundle.id);
  if (existsSync(dir) && loadBundle(bundle.id)) return dir;
  const building = `${dir}.building-${process.pid}`;
  try {
    mkdirSync(building);
    for (const repo of bundle.repos) linkTree(snapshotOf(mirrorDir(repo.name), repo.name, repo.commit), join(building, repo.name));
    mkdirSync(join(building, BRANCHES_FOLDER)); // the one place that stays writable, for branches opened later
    // The record goes first: a bundle's folder must never be in place without it.
    writeAtomically(bundleFile(bundle.id), bundle);
    try {
      renameSync(building, dir);
    } catch (err) {
      if (!existsSync(dir)) throw err;
      return dir; // someone else finished the same bundle first; theirs is used
    }
    chmodSync(dir, 0o555);
    return dir;
  } finally {
    removeTree(building);
  }
}

// The commit is in the folder name so branches differing only by case never collide on a case-blind disk.
export function openBranch(bundle: Bundle, repoName: string, branch: string): string {
  const repo = bundle.repos.find((r) => r.name === repoName);
  if (!repo) throw new SnapshotError(`no repository named "${repoName}". The repositories are: ${bundle.repos.map((r) => r.name).join(', ')}`);
  if (branch === repo.branch) return repo.name;
  // Only a name the bundle itself lists is ever turned into a path.
  const pin = Object.hasOwn(repo.branches, branch) ? repo.branches[branch] : undefined;
  if (!pin) throw new SnapshotError(`${repoName} has no branch "${branch}". Use list_branches to see its branches`);
  const relative = join(BRANCHES_FOLDER, repo.name, ...`${branch}@${pin.commit.slice(0, 12)}`.split('/'));
  const dir = join(bundleDir(bundle.id), relative);
  if (existsSync(dir)) return relative;
  let copy: string;
  try {
    copy = snapshotOf(mirrorDir(repo.name), repo.name, pin.commit);
  } catch (err) {
    throw new SnapshotError(`could not open ${repoName} at "${branch}": ${(err as Error).message}`);
  }
  const building = `${dir}.building-${process.pid}`;
  try {
    mkdirSync(dirname(dir), { recursive: true });
    removeAbandonedBuilds(dirname(dir));
    linkTree(copy, building);
    chmodSync(building, 0o755); // a folder cannot be renamed on this disk while it is itself read-only
    try {
      renameSync(building, dir);
    } catch (err) {
      if (!existsSync(dir)) throw err;
      return relative; // another run opened the same branch first
    }
    chmodSync(dir, 0o555);
    return relative;
  } finally {
    removeTree(building);
  }
}

// Hard-linked, with folders read-only once filled so nothing can be added to what a thread is reading.
function linkTree(from: string, to: string): void {
  mkdirSync(to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isSymbolicLink()) symlinkSync(readlinkSync(source), target); // only links that stay inside the copy are left in it
    else if (entry.isDirectory()) linkTree(source, target);
    else linkOrCopy(source, target);
  }
  chmodSync(to, 0o555);
}

// File systems cap hard links per file (65,000 on ext4); past that, a copy does.
function linkOrCopy(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EMLINK') throw err;
    copyFileSync(source, target);
    chmodSync(target, 0o444);
  }
}

function writeAtomically(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  renameSync(tmp, file);
}
