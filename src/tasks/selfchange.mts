// Changes to Trex itself are only ever drafts, so nothing reading untrusted text can rewrite its guards.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { audit } from '../core/audit.mts';
import type { Bundle } from '../core/bundle.mts';
import { DATA, PATHS, type Config } from '../core/config.mts';
import { publish } from './publish.mts';
import { removeTree } from '../core/workspace.mts';
import { openForChange, taskBranch, taskDir, taskGit } from './workspace.mts';

const SELF = 'trex';
const MAX_PATCH_BYTES = 1024 * 1024;
export const PROPOSALS_PER_THREAD = 3;

// self: Trex's own repository among those it reads.
export async function proposeSelfChange(config: Config, bundle: Bundle, request: { thread: string; actor: string; title: string; summary: string; patchFile: string }, self = SELF): Promise<string> {
  const spec = config.repos.find((repo) => repo.name === self);
  if (!spec) throw new Error("Trex's own repository is not one Trex reads, so a change to it cannot be proposed");
  // The run controls this folder, so the patch is opened without following links and read via the fd.
  let fd: number;
  try {
    fd = openSync(request.patchFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new Error('the patch must be a plain file the run wrote');
  }
  let patch: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('the patch must be a plain file the run wrote');
    if (stat.size === 0 || stat.size > MAX_PATCH_BYTES) throw new Error(`the patch must be 1 byte to ${MAX_PATCH_BYTES / 1024} KB`);
    patch = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  // Counted outside the run's /state, which it could empty or turn into a link.
  if (!/^[0-9a-f]{8}$/.test(request.thread)) throw new Error('a change to Trex is proposed only from a thread');
  const counted = join(DATA, 'selfchange', `${request.thread}.count`);
  const used = Number(existsSync(counted) ? readFileSync(counted, 'utf8') : 0) || 0;
  if (used >= PROPOSALS_PER_THREAD) throw new Error(`this thread has proposed its ${PROPOSALS_PER_THREAD} changes to Trex`);
  const id = randomBytes(4).toString('hex');
  let published: Awaited<ReturnType<typeof publish>>;
  try {
    const task = openForChange(id, bundle, spec, taskBranch(id, request.title));
    // Applies the copy read above, not the run's file, which could change in between.
    const stage = mkdtempSync(join(tmpdir(), 'trex-self-'));
    try {
      writeFileSync(join(stage, 'change.patch'), patch, { mode: 0o600 });
      // git runs from the tasks folder, so paths are re-rooted under the checkout; git refuses ../ itself.
      const applied = taskGit(task, ['apply', '--whitespace=nowarn', `--directory=${relative(PATHS.tasks, task.dir)}`, join(stage, 'change.patch')]);
      if (applied.status !== 0) throw new Error(`the patch does not apply to ${self} at the commit this thread reads: ${(applied.stderr ?? '').trim().split('\n').slice(-3).join(' ')}`);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    published = await publish(config, task, spec, { taskId: id, actor: request.actor, title: request.title, body: request.summary });
  } catch (err) {
    removeTree(taskDir(id));
    throw err;
  }
  mkdirSync(join(DATA, 'selfchange'), { recursive: true });
  writeFileSync(counted, String(used + 1));
  audit('self.proposed', request.thread, { task: id, url: published.url, actor: request.actor });
  return `Opened a draft pull request on ${self}: ${published.url} (branch ${published.branch}). It is a draft: Trex does not use it until a person has reviewed and merged it. Finish the request as far as you can without it, and say what it would add.`;
}
