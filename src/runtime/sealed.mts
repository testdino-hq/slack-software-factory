// A closed Docker network with no route out, whose only exit is a gateway holding the real credential.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ROOT } from '../core/config.mts';
import type { Lease } from '../credentials/provider.mts';

// A hung daemon must not hang the runner with it.
export const DOCKER_CALL_TIMEOUT_MS = 15_000;
const GATEWAY_START_MS = 15_000;
const GATEWAY_PORT = 8080;
const BROWSER_PORT = 8081;
const GATEWAY_DIR = join(ROOT, 'images', 'gateway');
// Only the gateway joins the default bridge network, which reaches the internet.
export const OUTWARD_NETWORK = 'bridge';
// Older Docker silently ignores gateway_mode_ipv4=isolated, leaving the host reachable.
const OLDEST_DOCKER = 28;

export class SealedError extends Error {}

// env holds a per-run pass in place of the credential; browserProxy also serves package managers.
export type Sealed = { network: string; env: Record<string, string>; browserProxy?: string };

const networkOf = (runName: string): string => `${runName}-net`;
export const gatewayOf = (runName: string): string => `${runName}-gw`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// A comma ends a field in docker's --mount syntax, so such a path would mount something else.
export function mountProblem(...paths: string[]): string | undefined {
  const bad = paths.find((p) => p.includes(','));
  return bad ? `the path "${bad}" contains a comma, which cannot be mounted into a container` : undefined;
}

function docker(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: DOCKER_CALL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env });
}
// Safe to surface: credentials travel by env variable, never in docker's arguments or output.
const lastWords = (done: ReturnType<typeof docker>): string => (done.stderr || done.error?.message || `docker ended with code ${done.status}`).trim().split('\n').at(-1) ?? '';

// On failure removes only what it made; forPackages points npm/pnpm/go at the browser door, not the CLI.
export async function openSealed(runName: string, image: string, lease: Lease, browserHosts: string[] = [], forPackages = false): Promise<Sealed> {
  const [credentialName] = Object.keys(lease.env);
  if (!credentialName) throw new SealedError('there is no credential to give the gateway');
  const unmountable = mountProblem(GATEWAY_DIR);
  if (unmountable) throw new SealedError(unmountable);
  const version = docker(['version', '--format', '{{.Server.Version}}']);
  const major = Number((version.stdout ?? '').trim().split('.')[0]);
  if (version.status !== 0 || !Number.isInteger(major)) throw new SealedError(`Docker could not be asked its version: ${lastWords(version)}`);
  if (major < OLDEST_DOCKER) throw new SealedError(`Docker ${version.stdout.trim()} is too old to close a network off from its own machine; version ${OLDEST_DOCKER} or newer is needed`);
  const pass = randomBytes(32).toString('hex');
  const network = networkOf(runName);
  const gateway = gatewayOf(runName);
  const made = { network: false, gateway: false };
  const fail = (what: string): never => {
    const left = remove(runName, made);
    throw new SealedError(left.length > 0 ? `${what} (and could not be cleared away: ${left.join('; ')})` : what);
  };

  // isolated: the Docker host gets no address here, so nothing it listens on is reachable.
  const created = docker(['network', 'create', '--internal', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', 'trex=run', network]);
  if (created.status !== 0) fail(`the closed network could not be made: ${lastWords(created)}`);
  made.network = true;
  const started = docker(
    [
      'run', '--detach', '--init',
      '--name', gateway,
      '--label', 'trex=run',
      '--network', network,
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      // On two networks, and never a route from one to the other.
      '--sysctl', 'net.ipv4.ip_forward=0',
      '--pids-limit', forPackages ? '256' : '64',
      '--memory', forPackages ? '512m' : '256m',
      '--cpus', forPackages ? '1' : '0.5',
      '--log-opt', 'max-size=5m',
      '--mount', `type=bind,source=${GATEWAY_DIR},target=/gateway,readonly`,
      // Names only: values come from this call's environment, never a command line.
      '--env', 'TREX_GATEWAY_PASS',
      '--env', credentialName,
      '--env', `TREX_GATEWAY_PORT=${GATEWAY_PORT}`,
      ...(browserHosts.length > 0 ? ['--env', `TREX_GATEWAY_HOSTS=${browserHosts.join(',')}`, '--env', `TREX_GATEWAY_BROWSER_PORT=${BROWSER_PORT}`] : []),
      ...(forPackages || browserHosts.length > 0 ? ['--env', 'TREX_GATEWAY_TUNNELS=256'] : []),
      '--entrypoint', 'node',
      image,
      '/gateway/gateway.mjs',
    ],
    { ...process.env, ...lease.env, TREX_GATEWAY_PASS: pass },
  );
  // A container created but not started still holds its name and must be removed.
  made.gateway = started.status === 0 || !/is already in use/.test(started.stderr ?? '');
  if (started.status !== 0) fail(`the gateway could not be started: ${lastWords(started)}`);

  // Wait for readiness before joining the outward network: it binds the address it has now.
  const deadline = Date.now() + GATEWAY_START_MS;
  for (;;) {
    const log = docker(['logs', gateway]);
    if (/gateway up on \d+/.test(log.stdout ?? '')) break;
    const running = docker(['inspect', '--format', '{{.State.Running}}', gateway]).stdout?.trim() === 'true';
    if (!running) {
      const lines = (log.stderr ?? '').trim().split('\n').filter((line) => line.trim() && !/^Node\.js v/.test(line));
      fail(`the gateway stopped as it started: ${lines.find((line) => /^gateway: /.test(line)) ?? lines.find((line) => /Error\b/.test(line))?.trim() ?? lines.at(-1) ?? 'it said nothing'}`);
    }
    if (Date.now() > deadline) fail('the gateway did not start in time');
    await sleep(200);
  }
  const joined = docker(['network', 'connect', OUTWARD_NETWORK, gateway]);
  const door = browserHosts.length > 0 ? `http://${gateway}:${BROWSER_PORT}` : undefined;
  if (joined.status !== 0) fail(`the gateway could not be given a way out: ${lastWords(joined)}`);
  return {
    network,
    browserProxy: door,
    env: {
      ANTHROPIC_BASE_URL: `http://${gateway}:${GATEWAY_PORT}`,
      [credentialName]: pass,
      // Telemetry and update checks cannot leave the closed network anyway.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // A task's package managers, and a test's own commands (OpenCode, npm, npx playwright test), go out
      // through the same door as the browser, to the same hosts only.
      // NODE_USE_ENV_PROXY: Node's own fetch ignores HTTPS_PROXY without it.
      ...(door ? { HTTPS_PROXY: door, https_proxy: door, NO_PROXY: gateway, no_proxy: gateway, NODE_USE_ENV_PROXY: '1' } : {}),
      // /tmp is noexec, so Go builds in /state; modules are prefetched read-only at /gomod.
      ...(forPackages ? { GOTMPDIR: '/state', GOCACHE: '/state/.cache/go-build', GOMODCACHE: '/gomod', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local' } : {}),
    },
  };
}

// Idempotent; returns leftovers to report, since a leaked network uses up a shared address range.
export function closeSealed(runName: string): string[] {
  return remove(runName, { network: true, gateway: true });
}

function remove(runName: string, which: { network: boolean; gateway: boolean }): string[] {
  const left: string[] = [];
  const gone = (done: ReturnType<typeof docker>): boolean => done.status === 0 || /no such|not found/i.test(done.stderr ?? '');
  if (which.gateway) {
    const done = docker(['rm', '--force', gatewayOf(runName)]);
    if (!gone(done)) left.push(`container ${gatewayOf(runName)}: ${lastWords(done)}`);
  }
  if (which.network) {
    const done = docker(['network', 'rm', networkOf(runName)]);
    if (!gone(done)) left.push(`network ${networkOf(runName)}: ${lastWords(done)}`);
  }
  return left;
}
