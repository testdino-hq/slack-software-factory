// Per-task checkouts; gitDir stays outside the run's files, since writable git config could make Trex run code.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Bundle } from '../core/bundle.mts';
import { PATHS, type RepoSpec } from '../core/config.mts';
import { mirrorDir } from '../core/mirrors.mts';
import { git, must, removeTree, SnapshotError } from '../core/workspace.mts';

export type TaskRepo = { repo: string; dir: string; gitDir: string; branch: string; base: string };

export const taskDir = (taskId: string): string => join(PATHS.tasks, taskId);

// Only lower-case letters, digits and dashes, so git can never read the name as an option or a path.
export function taskBranch(taskId: string, about: string): string {
  const words = about.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return `trex/${words ? `${words}-` : ''}${taskId}`;
}

export function taskGit(task: Pick<TaskRepo, 'dir' | 'gitDir'>, args: string[], extraEnv: Record<string, string> = {}) {
  // Global ignore/attributes files survive GIT_CONFIG_GLOBAL=/dev/null and could silently drop task files.
  const fixed = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null'];
  return git(PATHS.tasks, ['--git-dir', task.gitDir, '--work-tree', task.dir, ...fixed, ...args], {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: PATHS.tasks,
    ...extraEnv,
  });
}

// Reopening returns the existing checkout with the branch and base its own record holds, not the caller's.
export function openForChange(taskId: string, bundle: Bundle, spec: RepoSpec, branch: string): TaskRepo {
  if (!/^[0-9a-f]{8}$/.test(taskId)) throw new SnapshotError(`not a task id: ${taskId}`);
  if (!/^trex\/[a-z0-9-]+$/.test(branch)) throw new SnapshotError(`not a task branch: ${branch}`);
  const pinned = bundle.repos.find((repo) => repo.name === spec.name);
  if (!pinned) throw new SnapshotError(`no repository named "${spec.name}" in what this task reads`);
  const dir = join(taskDir(taskId), 'files', spec.name);
  const gitDir = join(taskDir(taskId), 'git', `${spec.name}.git`);
  const existing = (): TaskRepo | undefined => {
    if (!existsSync(dir) || !existsSync(gitDir)) return undefined;
    const onBranch = git(gitDir, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
    const startedFrom = git(gitDir, ['config', '--get', 'trex.base']).stdout.trim();
    if (!onBranch || !startedFrom) throw new SnapshotError(`the checkout of ${spec.name} for task ${taskId} has lost its record of where it started`);
    return { repo: spec.name, dir, gitDir, branch: onBranch, base: startedFrom };
  };
  const already = existing();
  if (already) return already;
  // Files lost but record kept: lay the files out again from the record, which holds every commit.
  if (existsSync(gitDir) && !existsSync(dir)) {
    const again = `${dir}.building-${process.pid}`;
    try {
      mkdirSync(again, { recursive: true });
      must(taskGit({ dir: again, gitDir }, ['checkout', '--quiet', '--force', 'HEAD']), `could not lay out the files of ${spec.name} again`);
      renameSync(again, dir);
    } finally {
      removeTree(again);
    }
    const restored = existing();
    if (restored) return restored;
  }
  const mine: TaskRepo = { repo: spec.name, dir, gitDir, branch, base: pinned.commit };

  mkdirSync(join(taskDir(taskId), 'files'), { recursive: true });
  mkdirSync(join(taskDir(taskId), 'git'), { recursive: true });
  const building = { dir: `${dir}.building-${process.pid}`, gitDir: `${gitDir}.building-${process.pid}` };
  let placedRecord = false;
  try {
    // From the local mirror, so the code is exactly what the task has been reading.
    must(git(PATHS.tasks, ['clone', '--quiet', '--bare', mirrorDir(spec.name), building.gitDir]), `could not make a checkout of ${spec.name}`);
    must(git(building.gitDir, ['config', 'core.bare', 'false']), `could not prepare the checkout of ${spec.name}`);
    // Only the task branch remains; others go first since a branch named "trex" would block "trex/...".
    for (const other of git(building.gitDir, ['for-each-ref', '--format=%(refname)']).stdout.split('\n').filter(Boolean)) {
      must(git(building.gitDir, ['update-ref', '-d', other]), `could not remove ${other} from the checkout of ${spec.name}`);
    }
    must(git(building.gitDir, ['update-ref', `refs/heads/${branch}`, pinned.commit]), `could not start branch ${branch} in ${spec.name}`);
    must(git(building.gitDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]), `could not start branch ${branch} in ${spec.name}`);
    must(git(building.gitDir, ['config', 'trex.base', pinned.commit]), `could not prepare the checkout of ${spec.name}`);
    must(git(building.gitDir, ['remote', 'set-url', 'origin', spec.url]), `could not point ${spec.name} at its source`);
    mkdirSync(building.dir);
    must(taskGit(building, ['checkout', '--quiet', '--force', branch]), `could not lay out the files of ${spec.name}`);
    // Files go in place last: a checkout exists only when both halves do.
    renameSync(building.gitDir, gitDir);
    placedRecord = true;
    renameSync(building.dir, dir);
    return mine;
  } catch (err) {
    // Another process of the same task may have finished first.
    const theirs = existing();
    if (theirs) return theirs;
    // Only remove a record this call placed: an earlier one may hold the task's only commits.
    if (placedRecord) rmSync(gitDir, { recursive: true, force: true });
    throw err;
  } finally {
    removeTree(building.dir);
    removeTree(building.gitDir);
  }
}
