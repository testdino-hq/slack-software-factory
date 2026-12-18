// Judges a frozen tree, never the live folder, so what was judged is exactly what is published.
import { lstatSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Config } from '../core/config.mts';
import { must } from '../core/workspace.mts';
import { ISSUED_CREDENTIAL, shown } from '../knowledge/screen.mts';
import { taskGit, type TaskRepo } from './workspace.mts';

type Changed = { path: string; status: 'added' | 'changed' | 'removed' };
// tree is absent when the files could not safely be frozen.
export type Judged = { problems: string[]; changed: Changed[]; tree?: string };

// Paths (any case) controlling secrets, dev machines, package sources or review: a misled run's targets.
const NEVER: Array<[why: string, pattern: RegExp]> = [
  ['it is a CI workflow or action, which runs with the repository\'s secrets', /^\.github\/(workflows|actions)\//i],
  ['it decides who must review a change', /^(\.github\/|docs\/)?codeowners$/i],
  ['it configures automated changes to the repository', /^\.github\/dependabot\.ya?ml$/i],
  ['it is git\'s own configuration', /(^|\/)\.git(modules|attributes)$/i],
  // A folder is matched by its name with or without anything after it.
  ['it runs on a developer\'s machine when they commit or open the project', /(^|\/)(\.husky|\.devcontainer)(\/|$)|(^|\/)(\.devcontainer\.json|\.pre-commit-config\.ya?ml|\.vscode\/tasks\.json|\.envrc)$/i],
  ['it configures the coding assistants developers run in this repository, and can make them run commands', /(^|\/)(\.claude|\.cursor)(\/|$)|(^|\/)\.mcp\.json$/i],
  ['it decides where packages are fetched from, and can hold a token', /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.pypirc|pip\.conf)$/i],
  ['it is a private key', /\.(pem|key|p12|pfx)$/i],
];
const SECRETS_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.env)$/i;
const ONLY_A_TEMPLATE = /(^|\/)\.env\.(example|sample|template)$/i;
// Longer added lines are refused: the credential search slows sharply on them and no person reviews them.
const MAX_LINE_CHARS = 10_000;

// Lists every problem, not only the first.
export function judge(config: Config, task: TaskRepo): Judged {
  // Before any git call: git would trust a linked folder or a planted .git whose config names a program.
  let real = false;
  try {
    real = lstatSync(task.dir).isDirectory();
  } catch {
    // gone: not a folder
  }
  if (!real) return { changed: [], problems: [`the files of ${task.repo} are no longer a folder of their own, which a task may not arrange`] };
  const records = gitRecordsIn(task.dir);
  if (records.length > 0) {
    return { changed: [], problems: records.map((path) => `${shown(path)} is a git record among the files, which a task may not create`) };
  }
  must(taskGit(task, ['add', '--all']), `could not read what changed in ${task.repo}`);
  const written = taskGit(task, ['write-tree']);
  must(written, `could not read what changed in ${task.repo}`);
  const tree = written.stdout.trim();

  // From here on only two fixed trees are compared; the folder is not read again.
  const between = (...args: string[]): string => {
    // quotePath off so names with spaces or accents print as they are.
    const done = taskGit(task, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', ...args, task.base, tree]);
    must(done, `could not read what changed in ${task.repo}`);
    return done.stdout;
  };
  const changed: Changed[] = [];
  const problems: string[] = [];
  const raw = between('--raw', '--no-abbrev', '-z').split('\0');
  const sizeIn = (which: string): Map<string, number> => {
    const listed = taskGit(task, ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-l', '-z', which]);
    must(listed, `could not read what changed in ${task.repo}`);
    return new Map(listed.stdout.split('\0').filter(Boolean).map((line) => [line.slice(line.indexOf('\t') + 1), Number(line.split(/\s+/)[3]) || 0]));
  };
  const sizes = raw.length > 2 ? { before: sizeIn(task.base), after: sizeIn(tree) } : undefined;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldMode, newMode, , , letter] = raw[i].replace(/^:/, '').split(' ');
    const path = raw[i + 1];
    const status = letter === 'A' ? 'added' : letter === 'D' ? 'removed' : 'changed';
    changed.push({ path, status });
    const named = shown(path);

    // Removal counts too: deleting CODEOWNERS drops required review.
    const never = NEVER.find(([, pattern]) => pattern.test(path));
    if (never) problems.push(`${named} may not be changed by a task: ${never[0]}`);
    else if (SECRETS_FILE.test(path) && !ONLY_A_TEMPLATE.test(path)) problems.push(`${named} may not be changed by a task: it is a file of secrets`);

    // Whether a link is safe depends on the machine that checks it out, so no link change is allowed.
    if (oldMode === '120000' || newMode === '120000') problems.push(`${named} is a link; a task may not add, change or remove one`);
    if (newMode === '160000' || oldMode === '160000') problems.push(`${named} is a repository inside the repository, which a task may not add or remove`);
    const now = sizes?.after.get(path) ?? 0;
    if (status !== 'removed' && newMode !== '120000' && now > config.tasks.maxFileBytes && now > (sizes?.before.get(path) ?? 0)) {
      problems.push(`${named} is ${now} bytes; a task may not add a file over ${config.tasks.maxFileBytes}, or grow one past it`);
    }
  }
  if (changed.length === 0) return { changed, problems: ['nothing was changed'], tree };

  // --text so binary detection hides nothing; only added lines are searched; "+" after "@@" is content.
  let path = '';
  let inContent = false;
  for (const line of between('--text', '--unified=0').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inContent = false;
      path = '';
    } else if (!inContent && line.startsWith('+++ ')) path = line.slice(4).replace(/^b\//, '').replace(/\t$/, '');
    else if (line.startsWith('@@')) inContent = true;
    else if (inContent && line.startsWith('+')) {
      if (line.length > MAX_LINE_CHARS) problems.push(`${shown(path)} adds a line of ${line.length - 1} characters, which is too long to check`);
      else if (ISSUED_CREDENTIAL.test(line)) problems.push(`${shown(path)} adds what looks like a credential`);
    }
  }
  return { changed, problems: [...new Set(problems)], tree };
}

// Links are not followed; an unreadable folder is reported too, since it cannot be vouched for.
function gitRecordsIn(root: string, under = ''): string[] {
  let entries;
  try {
    entries = readdirSync(join(root, under), { withFileTypes: true });
  } catch {
    return [`${under || '.'} (unreadable)`];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const path = posix.join(under, entry.name);
    if (entry.name.toLowerCase() === '.git') found.push(path);
    else if (entry.isDirectory()) found.push(...gitRecordsIn(root, path)); // a link to a folder is not a folder here
  }
  return found;
}
