// Refuses to publish where CI would run a task branch with secrets; exposed unless shown safe, never interpreted.
import { parse } from 'yaml';

export type Workflow = { path: string; text: string };
type CiFinding = { path: string; why: string };

// GitHub runs these as the main branch has them; every other event is taken to run the task's code.
const NEVER_RUNS_BRANCH_CODE = new Set(['schedule', 'workflow_dispatch', 'workflow_call', 'repository_dispatch', 'release']);
// On any other event the names the guard tests are empty or the main branch, so it is simply true.
const GUARD_MEANS_SOMETHING = new Set(['push', 'pull_request', 'pull_request_target']);

// Must be a job's whole `if` on one line: joined or multi-line conditions are read by GitHub as always-true text.
const TEST = String.raw`!startsWith\( *github\.head_ref *\|\| *github\.ref_name *, *'trex/' *\)`;
const BY_HAND = String.raw`(github\.event_name *== *'workflow_dispatch' *\|\| *)?`;
const GUARD = new RegExp(`^(?:\\$\\{\\{ *${BY_HAND}${TEST} *\\}\\}|${BY_HAND}${TEST})$`);
export const GUARD_TO_ADD = "if: ${{ github.event_name == 'workflow_dispatch' || !startsWith(github.head_ref || github.ref_name, 'trex/') }}";

// Anything not plainly a GitHub-hosted label may be one of the organisation's own runners.
const GITHUB_MACHINE = /^(ubuntu|windows|macos)-[a-z0-9.-]+$/i;
const NOT_READ = 'a workflow outside this repository, which cannot be read';

type Doc = Record<string, unknown>;

export function exposedWorkflows(workflows: Workflow[], taskBranch: string): CiFinding[] {
  const parsed = new Map<string, Doc | 'unreadable'>();
  for (const { path, text } of workflows) parsed.set(path, read(text));
  const found: CiFinding[] = [];
  for (const { path } of workflows) {
    const why = exposure(path, parsed, taskBranch);
    if (why) found.push({ path, why });
  }
  return found;
}

export function ciProblems(workflows: Workflow[], taskBranch: string): string[] {
  return exposedWorkflows(workflows, taskBranch).map(({ path, why }) => `${path} ${why}`);
}

function read(text: string): Doc | 'unreadable' {
  try {
    const doc: unknown = parse(text.replace(/^\uFEFF/, ''));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Doc) : {};
  } catch {
    return 'unreadable';
  }
}

function exposure(path: string, all: Map<string, Doc | 'unreadable'>, taskBranch: string): string | undefined {
  const workflow = all.get(path);
  if (workflow === 'unreadable' || workflow === undefined) return 'could not be read as a workflow, so it cannot be shown to be safe';
  const holds = valuables(workflow, all, 0);
  if (holds.length === 0) return undefined;

  // YAML 1.1 reads the key `on` as the boolean true.
  const events = eventsOf(workflow.on ?? workflow.true);
  if (events === undefined) return `uses ${describe(holds)}, and its triggers could not be understood`;
  const running: string[] = [];
  for (const [event, settings] of events) {
    if (NEVER_RUNS_BRANCH_CODE.has(event)) continue;
    if (event === 'push' && !pushReaches(settings, taskBranch)) continue;
    running.push(event);
  }
  if (running.length === 0) return undefined;
  const said = `would run a trex/ branch's code on ${running.map((event) => event.replaceAll('_', ' ')).join(' and ')} with ${describe(holds)} before anyone has reviewed it`;

  const beyond = running.filter((event) => !GUARD_MEANS_SOMETHING.has(event));
  if (beyond.length > 0) return `${said}. No condition makes ${beyond.map((event) => event.replaceAll('_', ' ')).join(' or ')} safe: it has to stop holding anything of value, or stop starting on that`;
  const jobs = workflow.jobs;
  const unguarded = jobs && typeof jobs === 'object' && !Array.isArray(jobs) ? Object.entries(jobs as Doc).filter(([, job]) => !isGuarded(job)).map(([name]) => name) : ['(its jobs could not be read)'];
  if (unguarded.length === 0) return undefined;
  return `${said} (jobs without the guard: ${unguarded.slice(0, 3).join(', ')}${unguarded.length > 3 ? ` and ${unguarded.length - 3} more` : ''}). Give each job exactly this condition and no other: ${GUARD_TO_ADD}`;
}

const describe = (holds: string[]): string => `${holds.slice(0, 4).join(', ')}${holds.length > 4 ? ` and ${holds.length - 4} more` : ''}`;

// Includes what called workflows hold; the default GITHUB_TOKEN is not counted.
function valuables(workflow: Doc, all: Map<string, Doc | 'unreadable'>, depth: number): string[] {
  const found = new Set<string>();
  // Scans parsed text so YAML comments are gone but a "#" line inside a script still counts.
  for (const text of strings(workflow)) {
    for (const match of text.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/gi)) if (match[1].toUpperCase() !== 'GITHUB_TOKEN') found.add(`secret ${match[1]}`);
    // A dynamically named secret could be any of them.
    if (/\bsecrets\b(?!\.[A-Za-z0-9_])/i.test(text)) found.add('its secrets, by a name not written out');
  }
  if (grantsIdentity(workflow.permissions)) found.add('a sign-in to a cloud account');
  const jobs = workflow.jobs && typeof workflow.jobs === 'object' && !Array.isArray(workflow.jobs) ? Object.values(workflow.jobs as Doc) : [];
  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    const { secrets, 'runs-on': runsOn, permissions, uses } = job as Doc;
    if (secrets !== undefined) found.add('secrets handed to a workflow it calls');
    if (grantsIdentity(permissions)) found.add('a sign-in to a cloud account');
    if (uses !== undefined) {
      const local = typeof uses === 'string' && uses.startsWith('./') ? uses.slice(2).split('@')[0] : undefined;
      const called = local ? all.get(local) : undefined;
      if (called === undefined || called === 'unreadable' || depth >= 4) found.add(NOT_READ);
      else for (const value of valuables(called, all, depth + 1)) found.add(value);
    } else if (!isGitHubMachine(runsOn)) found.add("a machine that may be one of the organisation's own");
  }
  return [...found];
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === 'object') return Object.entries(value as Doc).flatMap(([key, inner]) => [key, ...strings(inner)]);
  return [];
}

const isGitHubMachine = (runsOn: unknown): boolean =>
  typeof runsOn === 'string' ? GITHUB_MACHINE.test(runsOn) : Array.isArray(runsOn) && runsOn.length > 0 && runsOn.every((label) => typeof label === 'string' && GITHUB_MACHINE.test(label));

const grantsIdentity = (permissions: unknown): boolean =>
  permissions === 'write-all' || (!!permissions && typeof permissions === 'object' && (permissions as Doc)['id-token'] === 'write');

function eventsOf(on: unknown): Map<string, unknown> | undefined {
  if (typeof on === 'string') return new Map([[on, undefined]]);
  if (Array.isArray(on)) return on.every((event) => typeof event === 'string') ? new Map(on.map((event: string) => [event, undefined])) : undefined;
  if (on && typeof on === 'object') return new Map(Object.entries(on as Doc));
  return undefined;
}

// A filter that is not a plain list of patterns is taken to let the branch through.
function pushReaches(settings: unknown, taskBranch: string): boolean {
  if (settings === undefined || settings === null) return true;
  if (typeof settings !== 'object' || Array.isArray(settings)) return true;
  const filters = settings as Doc;
  const list = (key: string): string[] | undefined | 'unclear' => {
    if (!(key in filters)) return undefined;
    const value = filters[key];
    if (typeof value === 'string') return [value];
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : 'unclear';
  };
  const only = list('branches');
  const except = list('branches-ignore');
  if (only === 'unclear' || except === 'unclear') return true;
  // Tag-only filters skip branch pushes; path filters are ignored because a task chooses its paths.
  if (only === undefined && except === undefined) return !('tags' in filters) && !('tags-ignore' in filters);
  if (only !== undefined) {
    // Later patterns override earlier ones; "!" takes a branch back out.
    let reached = false;
    for (const pattern of only) {
      const matched = matches(pattern.replace(/^!/, ''), taskBranch);
      if (matched === 'unclear') return true;
      if (matched) reached = !pattern.startsWith('!');
    }
    return reached;
  }
  // A pattern here that cannot be judged is taken not to exclude the branch.
  return !(except ?? []).some((pattern) => matches(pattern, taskBranch) === true);
}

// GitHub patterns: ** crosses slashes, * does not; sets, "?" and "+" are not judged.
function matches(pattern: string, branch: string): boolean | 'unclear' {
  if (/[[\]+?]/.test(pattern)) return 'unclear';
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.^${}()|\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`).test(branch);
}

function isGuarded(job: unknown): boolean {
  if (!job || typeof job !== 'object') return false;
  const condition = (job as Doc).if;
  return typeof condition === 'string' && GUARD.test(condition);
}
