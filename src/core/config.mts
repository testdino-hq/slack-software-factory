// Trex's configuration: config/trex.json holds the defaults, and a TREX_* environment variable
// overrides one value for one process. Everything is validated once at load, so a bad setting stops
// Trex at start with every problem listed, instead of failing later in the middle of a run.
// Connections (tool servers such as analytics) are checked here too: see docs/integrations.md.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isGitHubWrittenAnotherWay, type GitHubApp } from '../credentials/github.mts';
import type { JiraSettings } from '../jira/client.mts';

export type RuntimeName = 'host' | 'container';

// `branch` is laid out for every run; other branches are opened on request.
export type RepoSpec = { name: string; url: string; branch: string };

export type Config = {
  runtime: RuntimeName;
  repos: RepoSpec[];
  github?: GitHubApp; // how Trex signs in to GitHub; without it, git uses whatever login the machine has
  // Trex's own org for private repos (same app); labKeyFile encrypts a run's secrets for the device lab.
  sandbox?: { org: string; installationId: string; labKeyFile: string };
  jira?: JiraSettings; // which Jira, and which of its projects, runs may read; without it they have no ticket tools
  connections: Connection[]; // tool servers the team already uses, reached with a key of their own
  model: string;
  timeoutSec: number;
  maxBudgetUsd: number;
  maxConcurrent: number;
  maxPerActor: number;
  stopGraceSec: number;
  audit: { resultPreviewChars: number };
  knowledge: { maxChars: number }; // how much approved knowledge every run is given
  tasks: {
    enabled: boolean; // off: no task is started or continued; a message in a thread that is not a task is a question
    intentModel: string; // the model that decides whether a message asks for a change
    maxFileBytes: number; // the largest single file a task may add, or grow one to
    stuckMinutes: number; // a task that produces nothing for this long is taken for stuck and stopped
    // Exact registry hosts a task container may reach; not Go's proxy, which can fetch from any host.
    registries: string[];
  };
  // hosts a test run's browser may open; productionOrganisations: the only ones it may act in on production.
  tests: { hosts: string[]; productionOrganisations: string[] };
  store: { mongoUrl: string; database: string };
  orchestrator: { pollMs: number; leaseSec: number };
  slack: {
    credentialFile: string;
    usersFile: string; // who may use Trex, by Slack user id
    allowedChannels: string[]; // channel ids; Trex answers nowhere else. "*": any channel it is in, except one shared with another organisation
    anyMember: boolean; // on: every full member of the workspace may ask, not only the users file's developers (guests and other organisations' people never)
    joinChannels: boolean; // on, with "*": Trex joins every public channel, and each new one as it is made
    neverJoin: string[]; // channel ids Trex never joins by itself; one it is removed from is remembered the same way
    maxMessageChars: number;
    followThreads: boolean; // off: only a mention reaches Trex; on: a reply in a thread Trex is in is read and answered when meant for it
    followChannel: boolean; // on: a message anywhere in an allowed channel is taken without a mention when it is clearly work for Trex
    persona: boolean; // on: answers in Slack have Trex's playful voice and may tag teammates
    memory: boolean; // on: a run is told of related earlier requests in its channel
    followModel: string; // the model that decides whether a reply without a mention is meant for Trex
    apiUrl?: string; // only set to point at a stand-in Slack
  };
  container: {
    image: string;
    credentialFile: string;
    memory: string;
    cpus: string;
    pidsLimit: number;
    tmpfsSize: string;
  };
};

export const ROOT = resolve(import.meta.dirname, '..', '..');
export const CLI_ENTRY = join(ROOT, 'src', 'cli', 'trex.mts');

// A long-running process can outlive its Node binary after an update, so PATH's node is the fallback.
export const nodeBinary = (): string => (existsSync(process.execPath) ? process.execPath : 'node');

export const DATA = resolve(process.env.TREX_DATA_DIR ?? join(ROOT, 'data'));
export const PATHS = {
  config: join(ROOT, 'config', 'trex.json'),
  threads: join(DATA, 'threads'),
  state: join(DATA, 'state'),
  mirrors: join(DATA, 'mirrors'),
  snapshots: join(DATA, 'snapshots'),
  bundles: join(DATA, 'bundles'),
  tasks: join(DATA, 'tasks'),
  audit: join(DATA, 'audit'),
  requests: join(DATA, 'requests'),
  bridge: join(DATA, 'bridge'), // messages between a run in a container and the tools on this side
  logins: join(DATA, 'logins'), // passwords given for tests to sign in with, one file to a thread
  files: join(DATA, 'files'), // what runs left to be handed over, copied to where no run can write
  attachments: join(DATA, 'attachments'), // files people attached in Slack, one folder to a thread, read by its runs
  gomod: join(DATA, 'gomod'), // Go modules fetched for change tasks from what go.sum lists, read-only to them
  orchestratorLog: join(DATA, 'orchestrator.log'),
};

// config/trex.json holds the defaults; a TREX_* variable overrides one value for one invocation.
export function loadConfig(): Config {
  let file: Partial<Config>;
  try {
    file = JSON.parse(readFileSync(PATHS.config, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${PATHS.config}: ${(err as Error).message}`);
  }
  const env = process.env;
  const container: Partial<Config['container']> = file.container ?? {};
  const config: Config = {
    runtime: (env.TREX_RUNTIME ?? file.runtime) as RuntimeName,
    repos: readRepos(env.TREX_REPOS, file.repos),
    github: readGitHubApp(env, file.github),
    // Reached with the same app: switched off with it (TREX_GITHUB_APP_ID=), never left half set up.
    sandbox: readGitHubApp(env, file.github) ? readSandbox(env, (file as { sandbox?: { org?: unknown; installationId?: unknown } }).sandbox) : undefined,
    jira: readJira(env, file.jira),
    connections: readConnections(env, (file as { connections?: unknown }).connections),
    model: env.TREX_MODEL ?? file.model ?? '',
    timeoutSec: Number(env.TREX_TIMEOUT_SEC ?? file.timeoutSec),
    maxBudgetUsd: Number(env.TREX_MAX_BUDGET_USD ?? file.maxBudgetUsd),
    maxConcurrent: Number(env.TREX_MAX_CONCURRENT ?? file.maxConcurrent),
    maxPerActor: Number(env.TREX_MAX_PER_ACTOR ?? file.maxPerActor),
    stopGraceSec: Number(env.TREX_STOP_GRACE_SEC ?? file.stopGraceSec),
    audit: { resultPreviewChars: Number(env.TREX_AUDIT_RESULT_CHARS ?? file.audit?.resultPreviewChars) },
    knowledge: { maxChars: Number(env.TREX_KNOWLEDGE_MAX_CHARS ?? file.knowledge?.maxChars ?? 20_000) },
    tasks: {
      enabled: onOrOff('tasks.enabled', env.TREX_TASKS ?? file.tasks?.enabled ?? false),
      intentModel: env.TREX_TASK_INTENT_MODEL ?? file.tasks?.intentModel ?? 'sonnet',
      stuckMinutes: Number(env.TREX_TASK_STUCK_MINUTES ?? file.tasks?.stuckMinutes ?? 30),
      maxFileBytes: Number(env.TREX_TASK_MAX_FILE_BYTES ?? file.tasks?.maxFileBytes ?? 1_000_000),
      registries: env.TREX_TASK_REGISTRIES !== undefined ? env.TREX_TASK_REGISTRIES.split(',').map((host) => host.trim()).filter(Boolean) : (file.tasks?.registries ?? ['registry.npmjs.org']),
    },
    tests: {
      hosts: env.TREX_TEST_HOSTS !== undefined ? env.TREX_TEST_HOSTS.split(',').map((host) => host.trim()).filter(Boolean) : (file.tests?.hosts ?? []),
      productionOrganisations: file.tests?.productionOrganisations ?? [],
    },
    store: {
      mongoUrl: env.TREX_MONGO_URL ?? file.store?.mongoUrl ?? '',
      database: env.TREX_DB_NAME ?? file.store?.database ?? '',
    },
    orchestrator: {
      pollMs: Number(env.TREX_POLL_MS ?? file.orchestrator?.pollMs),
      leaseSec: Number(env.TREX_LEASE_SEC ?? file.orchestrator?.leaseSec),
    },
    slack: {
      credentialFile: resolve(ROOT, env.TREX_SLACK_CREDENTIAL_FILE ?? file.slack?.credentialFile ?? 'secrets/slack.env'),
      usersFile: resolve(ROOT, env.TREX_USERS_FILE ?? file.slack?.usersFile ?? 'config/users.json'),
      allowedChannels:
        env.TREX_SLACK_CHANNELS !== undefined
          ? env.TREX_SLACK_CHANNELS.split(',').map((id) => id.trim()).filter(Boolean)
          : (file.slack?.allowedChannels ?? []),
      anyMember: onOrOff('slack.anyMember', env.TREX_SLACK_ANY_MEMBER ?? file.slack?.anyMember ?? false),
      joinChannels: onOrOff('slack.joinChannels', env.TREX_SLACK_JOIN_CHANNELS ?? file.slack?.joinChannels ?? false),
      neverJoin: env.TREX_SLACK_NEVER_JOIN !== undefined ? env.TREX_SLACK_NEVER_JOIN.split(',').map((id) => id.trim()).filter(Boolean) : (file.slack?.neverJoin ?? []),
      maxMessageChars: Number(env.TREX_SLACK_MAX_CHARS ?? file.slack?.maxMessageChars ?? 2900),
      followThreads: onOrOff('slack.followThreads', env.TREX_SLACK_FOLLOW_THREADS ?? file.slack?.followThreads ?? true),
      followChannel: onOrOff('slack.followChannel', env.TREX_SLACK_FOLLOW_CHANNEL ?? file.slack?.followChannel ?? false),
      persona: onOrOff('slack.persona', env.TREX_SLACK_PERSONA ?? file.slack?.persona ?? false),
      memory: onOrOff('slack.memory', env.TREX_SLACK_MEMORY ?? file.slack?.memory ?? false),
      followModel: env.TREX_SLACK_FOLLOW_MODEL ?? file.slack?.followModel ?? 'haiku',
      apiUrl: env.TREX_SLACK_API_URL || undefined,
    },
    container: {
      image: env.TREX_IMAGE ?? container.image ?? '',
      credentialFile: resolve(ROOT, env.TREX_CREDENTIAL_FILE ?? container.credentialFile ?? ''),
      memory: container.memory ?? '',
      cpus: container.cpus ?? '',
      pidsLimit: Number(container.pidsLimit),
      tmpfsSize: container.tmpfsSize ?? '',
    },
  };
  validate(config, file);
  return config;
}

// A url that is not a web or ssh address is a local folder, relative to the project root.
function readRepos(fromEnv: string | undefined, fromFile: unknown): RepoSpec[] {
  let given: unknown = fromFile;
  if (fromEnv !== undefined) {
    try {
      given = JSON.parse(fromEnv);
    } catch {
      throw new Error('TREX_REPOS must be a JSON list of {"name", "url", "branch"}');
    }
  }
  if (!Array.isArray(given)) return [];
  return given.map((repo) => {
    const url = String(repo?.url ?? '');
    const remote = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[\w.-]+@[\w.-]+:/.test(url);
    return { name: String(repo?.name ?? ''), url: remote || !url ? url : resolve(ROOT, url), branch: String(repo?.branch ?? '') };
  });
}

// Parsed, not pattern-matched, since "https://site?x" and "https://a:b@site" also lack a path.
function isBareAddress(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  return (url.protocol === 'https:' || local) && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && url.origin === address;
}

export type WorkKind = 'question' | 'change' | 'test';
// allow: non-read tools still callable; planned: why it is not usable yet, so runs say so instead of guessing.
export type Connection = { name: string; about: string; url?: string; run?: string[]; credentialFile: string; credentialName: string; allow: string[]; commands?: 'posthog' | 'azure'; for: WorkKind[]; guidance?: string; planned?: string };

const KINDS: WorkKind[] = ['question', 'change', 'test'];
function readConnections(env: NodeJS.ProcessEnv, file: unknown): Connection[] {
  // Tests set no connections unless they bring their own: a run in a test must never reach a real server.
  const given: unknown = env.TREX_CONNECTIONS !== undefined ? JSON.parse(env.TREX_CONNECTIONS || '[]') : file;
  if (given === undefined) return [];
  if (!Array.isArray(given)) throw new Error('config: connections must be a list');
  return given.map((entry: Partial<Connection> & Record<string, unknown>, n): Connection => {
    const at = `connections[${n}]`;
    const name = String(entry.name ?? '');
    // No "__": tools are named mcp__<name>__<tool>, so one in a name could impersonate another server's.
    if (!/^[a-z][a-z0-9_]{0,30}$/.test(name) || name.includes('__') || ['trex', 'browser'].includes(name)) throw new Error(`config: ${at}.name must be a short lower-case name, without "__", and not "trex" or "browser"`);
    const url = entry.url === undefined ? undefined : String(entry.url);
    const run = Array.isArray(entry.run) ? entry.run.map(String) : undefined;
    if ((url === undefined) === (run === undefined)) throw new Error(`config: ${at} must have either a url or a run, not both`);
    if (url !== undefined && !/^https:\/\/[^\s/]+|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) throw new Error(`config: ${at}.url must be an https address (or one on this machine)`);
    if (run !== undefined && run.length === 0) throw new Error(`config: ${at}.run must name the program to start`);
    if (entry.planned !== undefined && typeof entry.planned !== 'string') throw new Error(`config: ${at}.planned must be words saying why it cannot be used yet; to use it, remove planned`);
    if (entry.guidance !== undefined && typeof entry.guidance !== 'string') throw new Error(`config: ${at}.guidance must be words`);
    const planned = entry.planned === undefined ? undefined : entry.planned.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (planned === '') throw new Error(`config: ${at}.planned must say why it cannot be used yet`);
    // A path must exist under Trex's folder unless the connection is still planned; a bare name is looked up on PATH.
    const program = run && run[0].includes('/') ? resolve(ROOT, run[0]) : run?.[0];
    if (!planned && run && run[0].includes('/') && !existsSync(program as string)) throw new Error(`config: ${at}.run names a program that is not there: ${run[0]}`);
    if (entry.commands === 'azure') {
      // Only a local single-tool server, never reachable from outside.
      if (run === undefined) throw new Error(`config: ${at} is Azure, which must be a program started here (run), never an address`);
      const words = run.slice(1).join(' ');
      if (!/(^| )server start( |$)/.test(words) || !/--mode single( |$)/.test(words)) throw new Error(`config: ${at}.run must start Azure's server with --mode single`);
      if (/--transport|--dangerously|--outgoing-auth/.test(words)) throw new Error(`config: ${at}.run may not change how Azure's server is reached or how it signs in`);
    }
    const credentialName = String(entry.credentialName ?? 'KEY');
    if (!/^[A-Z][A-Z0-9_]*(,[A-Z][A-Z0-9_]*)*$/.test(credentialName)) throw new Error(`config: ${at}.credentialName must be a name in capitals, or several separated by commas`);
    const allow = Array.isArray(entry.allow) ? entry.allow.map(String) : [];
    if (allow.some((tool) => !/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(tool))) throw new Error(`config: ${at}.allow must name tools`);
    if (entry.commands !== undefined && entry.commands !== 'posthog' && entry.commands !== 'azure') throw new Error(`config: ${at}.commands may only be "posthog" or "azure"`);
    if (entry.commands === 'azure' && allow.length > 0) throw new Error(`config: ${at}.allow must be empty for Azure: writing there is for a person to do`);
    const kinds = Array.isArray(entry.for) ? (entry.for.map(String) as WorkKind[]) : KINDS;
    if (kinds.some((kind) => !KINDS.includes(kind))) throw new Error(`config: ${at}.for may hold only ${KINDS.join(', ')}`);
    if (!entry.credentialFile) throw new Error(`config: ${at}.credentialFile is required`);
    return { name, about: String(entry.about ?? name).replace(/\s+/g, ' ').slice(0, 200), url, run: run ? [program as string, ...run.slice(1)] : undefined, credentialFile: resolve(ROOT, String(entry.credentialFile)), credentialName, allow, commands: entry.commands, for: kinds, guidance: entry.guidance === undefined ? undefined : entry.guidance.replace(/\s+/g, ' ').trim().slice(0, 600) || undefined, planned };
  });
}

// An empty address (TREX_JIRA_URL=) switches Jira off for one invocation.
function readJira(env: NodeJS.ProcessEnv, file: Partial<JiraSettings> | undefined): JiraSettings | undefined {
  const baseUrl = String(env.TREX_JIRA_URL ?? file?.baseUrl ?? '').replace(/\/+$/, '');
  if (!baseUrl) return undefined;
  const projects = env.TREX_JIRA_PROJECTS !== undefined ? env.TREX_JIRA_PROJECTS.split(',') : (file?.projects ?? []);
  return {
    baseUrl,
    projects: (Array.isArray(projects) ? projects : []).map((key) => String(key).trim().toUpperCase()).filter(Boolean),
    credentialFile: resolve(ROOT, env.TREX_JIRA_CREDENTIAL_FILE ?? file?.credentialFile ?? 'secrets/jira.env'),
    // The cloud id routes the token, so an overridden URL must never inherit the file's cloud id.
    cloudId: String(env.TREX_JIRA_CLOUD_ID ?? (env.TREX_JIRA_URL === undefined ? file?.cloudId : undefined) ?? '') || undefined,
    gateway: String(env.TREX_JIRA_GATEWAY ?? file?.gateway ?? 'https://api.atlassian.com').replace(/\/+$/, ''),
  };
}

// An empty organisation (TREX_SANDBOX_ORG=) switches the sandbox off for one invocation.
function readSandbox(env: NodeJS.ProcessEnv, file: { org?: unknown; installationId?: unknown } | undefined): Config['sandbox'] {
  const org = String(env.TREX_SANDBOX_ORG ?? file?.org ?? '');
  if (!org) return undefined;
  return { org, installationId: String(env.TREX_SANDBOX_INSTALLATION_ID ?? file?.installationId ?? ''), labKeyFile: resolve(ROOT, env.TREX_SANDBOX_LAB_KEY_FILE ?? String((file as { labKeyFile?: unknown } | undefined)?.labKeyFile ?? 'secrets/lab.key')) };
}

// An empty app id (TREX_GITHUB_APP_ID=) switches the app off for one invocation.
function readGitHubApp(env: NodeJS.ProcessEnv, file: Partial<GitHubApp> | undefined): GitHubApp | undefined {
  const appId = String(env.TREX_GITHUB_APP_ID ?? file?.appId ?? '');
  if (!appId) return undefined;
  return {
    appId,
    installationId: String(env.TREX_GITHUB_INSTALLATION_ID ?? file?.installationId ?? ''),
    keyFile: resolve(ROOT, env.TREX_GITHUB_KEY_FILE ?? file?.keyFile ?? 'secrets/github-app.pem'),
    apiUrl: (env.TREX_GITHUB_API_URL ?? file?.apiUrl ?? 'https://api.github.com').replace(/\/+$/, ''),
    botName: String(file?.botName ?? 'trex'),
    botEmail: String(file?.botEmail ?? 'trex@users.noreply.github.com'),
  };
}

// A name becomes a folder a run reads from, so it is limited to what is safe as one path segment.
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function repoProblems(repos: RepoSpec[]): string[] {
  const problems: string[] = [];
  if (repos.length === 0) problems.push('repos must list at least one repository');
  const seen = new Set<string>();
  for (const repo of repos) {
    const key = repo.name.toLowerCase(); // two names differing only by case would share one folder on this disk
    if (!REPO_NAME.test(repo.name) || key === 'branches') problems.push(`repos: "${repo.name}" is not a usable name (letters, digits, dot, dash, underscore; not "branches")`);
    else if (seen.has(key)) problems.push(`repos: "${repo.name}" is listed twice`);
    seen.add(key);
    if (!repo.url) problems.push(`repos: "${repo.name}" has no url`);
    if (!repo.branch) problems.push(`repos: "${repo.name}" has no branch`);
  }
  return problems;
}

// The CLI keys sessions by the native real path (symlinks and letter case resolved), so this must match it.
export function realPath(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : path;
}

// A switch is true or false and nothing else: "1" or "TRUE" quietly meaning off would be a trap.
function onOrOff(name: string, value: unknown): boolean {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`config: ${name} must be true or false, got ${JSON.stringify(value)}`);
}

function validate(config: Config, file: Partial<Config>): void {
  const problems: string[] = [];
  const positive = (name: string, value: number) => {
    if (!(value > 0) || !Number.isFinite(value)) problems.push(`${name} must be a positive number, got ${value}`);
  };
  const present = (name: string, value: string | undefined) => {
    if (!value) problems.push(`${name} is required`);
  };
  if (config.runtime !== 'host' && config.runtime !== 'container') {
    problems.push(`runtime must be "host" or "container", got "${config.runtime}"`);
  }
  problems.push(...repoProblems(config.repos));
  if (config.jira) {
    // This address receives the account's token on every request.
    if (!isBareAddress(config.jira.baseUrl)) problems.push('jira.baseUrl must be https://<site> and nothing more: no path, user name, query or spaces (plain http is allowed only for this machine itself)');
    if (config.jira.cloudId !== undefined && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(config.jira.cloudId)) problems.push('jira.cloudId must be the site\'s cloud id, as https://<site>/_edge/tenant_info gives it');
    if (!isBareAddress(config.jira.gateway)) problems.push('jira.gateway must be https://<host> and nothing more');
    if (config.jira.projects.length === 0) problems.push('jira.projects must list at least one project key');
    for (const key of config.jira.projects) if (!/^[A-Z][A-Z0-9_]+$/.test(key)) problems.push(`jira.projects: "${key}" is not a project key`);
  }
  if (config.sandbox) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(config.sandbox.org)) problems.push('sandbox.org must be a GitHub organisation name');
    if (!/^[1-9]\d*$/.test(config.sandbox.installationId)) problems.push('sandbox.installationId must be a number with no leading zero (required with sandbox.org)');
    // Compared as numbers: GitHub reads 0185 as 185, so written another way it is still the team's.
    if (config.github && Number(config.sandbox.installationId) === Number(config.github.installationId)) problems.push("sandbox.installationId must not be the team's own installation (github.installationId)");
  }
  if (config.github) {
    if (!/^\d+$/.test(config.github.appId)) problems.push('github.appId must be a number');
    if (!/^\d+$/.test(config.github.installationId)) problems.push('github.installationId must be a number (required with github.appId)');
    // This address receives a request signed with the app key, which can mint tokens for five minutes.
    if (!/^https:\/\/[^/]+/.test(config.github.apiUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(config.github.apiUrl)) {
      problems.push('github.apiUrl must start with https:// (plain http is allowed only for this machine itself)');
    }
    for (const repo of config.repos) {
      if (isGitHubWrittenAnotherWay(repo.url)) problems.push(`repos: "${repo.name}" must be written as https://github.com/<owner>/<name>.git so that Trex's own sign-in is used for it`);
    }
  }
  present('model', config.model);
  positive('timeoutSec', config.timeoutSec);
  positive('maxBudgetUsd', config.maxBudgetUsd);
  positive('maxConcurrent', config.maxConcurrent);
  positive('maxPerActor', config.maxPerActor);
  positive('stopGraceSec', config.stopGraceSec);
  if (!(config.audit.resultPreviewChars >= 0)) problems.push('audit.resultPreviewChars must be 0 or more');
  positive('knowledge.maxChars', config.knowledge.maxChars);
  positive('tasks.maxFileBytes', config.tasks.maxFileBytes);
  present('tasks.intentModel', config.tasks.intentModel);
  positive('tasks.stuckMinutes', config.tasks.stuckMinutes);
  // "*" is every public https host; the gateway still refuses this machine and private networks.
  for (const host of config.tests.hosts) if (host !== '*' && !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) problems.push(`tests.hosts: "${host}" is not a host name, "*." and one, or "*"`);
  for (const host of config.tasks.registries) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) problems.push(`tasks.registries: "${host}" is not a single host name`);
  // Larger values overflow a Node timer, which then fires at once.
  if (config.tasks.stuckMinutes > 30_000) problems.push('tasks.stuckMinutes must be 30000 or less');
  present('store.mongoUrl', config.store.mongoUrl);
  present('store.database', config.store.database);
  positive('orchestrator.pollMs', config.orchestrator.pollMs);
  positive('orchestrator.leaseSec', config.orchestrator.leaseSec);
  const size = config.slack.maxMessageChars;
  if (!Number.isInteger(size) || size > 2900 || size < 200) {
    problems.push('slack.maxMessageChars must be a whole number between 200 and 2900 (Slack limits one block of text to 3000)');
  }
  if (!Array.isArray(config.slack.allowedChannels) || config.slack.allowedChannels.some((id) => typeof id !== 'string')) {
    problems.push('slack.allowedChannels must be a list of channel ids');
  }
  if (!Array.isArray(config.slack.neverJoin) || config.slack.neverJoin.some((id) => typeof id !== 'string')) problems.push('slack.neverJoin must be a list of channel ids');
  if (config.slack.joinChannels && !config.slack.allowedChannels.includes('*')) problems.push('slack.joinChannels needs "*" in slack.allowedChannels: Trex would join channels it may not answer in');
  present('slack.followModel', config.slack.followModel);
  present('container.image', config.container.image);
  present('container.credentialFile', process.env.TREX_CREDENTIAL_FILE ?? file.container?.credentialFile);
  present('container.memory', config.container.memory);
  present('container.cpus', config.container.cpus);
  present('container.tmpfsSize', config.container.tmpfsSize);
  positive('container.pidsLimit', config.container.pidsLimit);
  if (problems.length > 0) {
    throw new Error(`invalid configuration (${PATHS.config} plus TREX_* overrides):\n  - ${problems.join('\n  - ')}`);
  }
}
