// GitHub App sign-in: one-hour scoped tokens only, so nothing long-lived or personal ever reaches git.
import { spawnSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isOwnerOnly } from './provider.mts';

// botName/botEmail set to the app's bot account make GitHub show the app as commit author.
export type GitHubApp = { appId: string; installationId: string; keyFile: string; apiUrl: string; botName?: string; botEmail?: string };

// Git settings go in env, never argv, which other users of the machine can list.
export type GitAccess = { for(url: string): { env: Record<string, string>; problem?: string }; redact(text: string): string };

// The only URL prefix the token is tied to, so the only one accepted for a GitHub repository.
const GITHUB = 'https://github.com/';
export const isOnGitHub = (url: string): boolean => url.startsWith(GITHUB);

// Parsed rather than searched, since a local path may well contain the text "github.com".
function hostOf(url: string): string | undefined {
  let host: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      host = new URL(url).hostname;
    } catch {
      return undefined;
    }
  } else {
    host = url.match(/^(?:[^@/\\]+@)?([^:/\\]+):/)?.[1]; // git's short ssh form, [user@]host:path
  }
  return host?.toLowerCase().replace(/\.+$/, ''); // "github.com." is the same host
}

// Refused with the app on, because git would use some other login (or none) for these spellings.
export function isGitHubWrittenAnotherWay(url: string): boolean {
  const host = hostOf(url);
  return !isOnGitHub(url) && host !== undefined && (host === 'github.com' || host.endsWith('.github.com'));
}

const SIGN_IN_TIMEOUT_MS = 15_000;
const OLDEST_GIT = [2, 32]; // the first release to read GIT_CONFIG_GLOBAL
const base64url = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

// Read access by default; publishing asks for write on the one repository being published to.
type TokenScope = { permissions: Record<string, 'read' | 'write'>; repositories?: string[] };
const READ_ONLY: TokenScope = { permissions: { contents: 'read' } };

export class GitHubSignInError extends Error {}

export async function signIn(app: GitHubApp, scope: TokenScope = READ_ONLY): Promise<{ token: string; gitEnv: Record<string, string>; redact(text: string): string }> {
  let token: string;
  try {
    requireRecentGit();
    token = await installationToken(app, scope);
  } catch (err) {
    throw new GitHubSignInError(`could not sign in to GitHub as Trex's app: ${(err as Error).message}`);
  }
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  const gitEnv = {
    // Ignores machine and user git config, which could reroute GitHub over ssh or add a personal login.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2',
    // No credential helper, so git never falls back to or saves a stored login.
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    // Scoped to GitHub, so the header is not sent if git is redirected elsewhere.
    GIT_CONFIG_KEY_1: `http.${GITHUB}.extraheader`,
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
  };
  return { token, gitEnv, redact: (text) => text.split(token).join('[redacted]').split(basic).join('[redacted]') };
}

// With no app configured, git is left to whatever login the machine has.
export async function gitAccess(app: GitHubApp | undefined): Promise<GitAccess> {
  if (!app) return { for: () => ({ env: {} }), redact: (text) => text };
  try {
    const { gitEnv, redact } = await signIn(app);
    // Non-GitHub repositories never get the token.
    return { for: (url) => ({ env: isOnGitHub(url) ? gitEnv : {} }), redact };
  } catch (err) {
    if (!(err instanceof GitHubSignInError)) throw err;
    // Not fetched at all, or git would fall back to prompting or to someone's own login.
    const problem = err.message;
    return { for: (url) => (isOnGitHub(url) ? { env: {}, problem } : { env: {} }), redact: (text) => text };
  }
}

// An older git silently ignores the env settings and would fetch with whatever login the machine has.
function requireRecentGit(): void {
  const asked = spawnSync('git', ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  if (asked.error || asked.status !== 0) throw new Error(`git could not be run: ${asked.error?.message ?? asked.stderr.trim()}`);
  const version = asked.stdout.match(/(\d+)\.(\d+)/);
  const [major, minor] = version ? [Number(version[1]), Number(version[2])] : [0, 0];
  if (major < OLDEST_GIT[0] || (major === OLDEST_GIT[0] && minor < OLDEST_GIT[1])) {
    throw new Error(`${asked.stdout.trim() || 'this git'} is too old for it; ${OLDEST_GIT.join('.')} or newer is needed`);
  }
}

async function installationToken(app: GitHubApp, scope: TokenScope): Promise<string> {
  if (!existsSync(app.keyFile)) throw new Error(`key file missing: ${app.keyFile}`);
  if (!isOwnerOnly(app.keyFile)) throw new Error(`key file is readable by other users: ${app.keyFile}. Run chmod 600 on it`);
  const now = Math.floor(Date.now() / 1000);
  // Backdated a minute for clock skew; GitHub accepts at most ten minutes of life.
  const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ iat: now - 60, exp: now + 300, iss: app.appId })}`;
  let signature: string;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(readFileSync(app.keyFile), 'base64url');
  } catch {
    throw new Error(`${app.keyFile} is not a usable private key`);
  }
  let status: number;
  let text: string;
  try {
    const response = await fetch(`${app.apiUrl}/app/installations/${app.installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${unsigned}.${signature}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'trex',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      // Narrows the token to this scope whatever the app itself is allowed.
      body: JSON.stringify(scope),
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    });
    status = response.status;
    // Read inside the same timeout, since a truncated body is no answer.
    text = await response.text();
  } catch (err) {
    const cause = (err as Error).cause as (Error & { code?: string }) | undefined;
    // A host whose addresses all refuse yields a cause with only a code, no message.
    throw new Error(`GitHub could not be reached (${(err as Error).name === 'TimeoutError' ? 'no answer in time' : cause?.message || cause?.code || (err as Error).message})`);
  }
  let body: { token?: unknown; message?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') body = parsed;
  } catch {
    // Non-JSON is reported by its status below.
  }
  if (status < 200 || status > 299 || typeof body.token !== 'string' || !body.token) {
    throw new Error(`GitHub answered ${status}${typeof body.message === 'string' ? `: ${body.message}` : ' without a token'}`);
  }
  return body.token;
}
