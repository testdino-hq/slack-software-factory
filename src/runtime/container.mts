// Runs the Claude CLI in a fresh, locked-down container per run.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PATHS, type Config } from '../core/config.mts';
import type { Thread } from '../core/threads.mts';
import { prepareBundle } from '../core/bundle.mts';
import { credentialFromFile } from '../credentials/provider.mts';
import { closeSealed, DOCKER_CALL_TIMEOUT_MS, gatewayOf, mountProblem, openSealed, OUTWARD_NETWORK, SealedError } from './sealed.mts';
import type { Orphan, RunHandle, RunSpec, Runtime } from './types.mts';

const WORKSPACE = '/workspace';
export const SECRETS_IN_RUN = '/run/trex/logins.env';
const SELFTEST_PROBE = '.trex-selftest';

export function containerRuntime(config: Config): Runtime {
  const stateDir = (thread: Thread) => join(PATHS.state, thread.id);
  const imageOf = (thread: Thread) => thread.image ?? config.container.image;

  return {
    name: 'container',

    problem(thread: Thread): string | undefined {
      return mountProblem(thread.repo, stateDir(thread)) ?? imageProblem(imageOf(thread));
    },

    acquireCredential: () => credentialFromFile(config.container.credentialFile),
    workspaceRoot: () => WORKSPACE,

    sessionExists(thread: Thread): boolean {
      const slug = WORKSPACE.replace(/[^a-zA-Z0-9]/g, '-');
      return existsSync(join(stateDir(thread), 'claude', 'projects', slug, `${thread.sessionId}.jsonl`));
    },

    start(spec: RunSpec): RunHandle {
      mkdirSync(stateDir(spec.thread), { recursive: true });
      // Passed by env name only, never on a command line; a task gets a gateway pass, never the credential.
      const given = spec.task ? spec.task.sealed.env : spec.lease.env;
      const runArgs = dockerRunArgs(
            config,
            spec.runName,
            // One mount per writable folder, so the run cannot swap a folder for a link; otherwise read-only code.
            spec.task?.folders
              ? spec.task.folders.map(({ name, dir }) => ({ source: dir, target: `${WORKSPACE}/${name}`, readonly: false }))
              : [{ source: spec.thread.repo, target: WORKSPACE, readonly: true }],
            stateDir(spec.thread),
            Object.keys(given),
            spec.task?.sealed.network,
            // Browsers crash on Docker's default 64 MB /dev/shm, which would look like a product bug.
            [...(spec.task && !spec.task.folders ? ['--shm-size', '1g'] : []), ...(spec.task?.mounts ?? []).flatMap((mount) => ['--mount', `type=bind,source=${mount.source},target=${mount.target}${mount.readonly ? ',readonly' : ''}`])],
          );
      mountsSeen(runArgs, imageOf(spec.thread));
      const child = spawn(
        'docker',
        [
          ...runArgs,
          imageOf(spec.thread),
          ...spec.claudeArgs,
        ],
        // Full env so every docker call reaches the same daemon; only --env names enter the container.
        { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...given } },
      );
      let stopping = false;
      let cleaned = false;
      const clientExited = () => child.exitCode !== null || child.signalCode !== null;
      return {
        child,
        // Retries until the client exits: a stop can arrive before the container exists.
        stop() {
          if (stopping) return;
          stopping = true;
          const attempt = (): void => {
            if (clientExited()) return;
            const request = spawn('docker', ['stop', '--time', String(config.stopGraceSec), spec.runName], { stdio: 'ignore' });
            request.on('error', () => removeContainer(spec.runName));
            request.on('close', (code) => {
              if (code !== 0) setTimeout(attempt, 500).unref();
            });
          };
          attempt();
        },
        // Kills the client too, or one still creating the container would start it after release.
        cleanup() {
          if (cleaned) return;
          cleaned = true;
          if (!clientExited()) child.kill('SIGKILL');
          removeContainer(spec.runName);
          // After the container: a network cannot be removed while still in use.
          if (spec.task) for (const left of closeSealed(spec.runName)) console.error(`[container] could not be cleared away: ${left}`);
        },
      };
    },

    removeOrphan: ({ runName }: Orphan) => {
      removeContainer(runName);
      closeSealed(runName);
    },
  };
}

type Mount = { source: string; target: string; readonly: boolean };

// Docker Desktop file sharing can briefly report a just-created bind source missing, so wait up to ~5 s.
function mountsSeen(runArgs: string[], image: string): void {
  const mounts = runArgs.flatMap((arg, n) => (arg === '--mount' ? ['--mount', runArgs[n + 1]] : []));
  for (let tries = 1; tries <= 5; tries += 1) {
    const checked = spawnSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'true', ...mounts, image], { encoding: 'utf8', timeout: 5_000 });
    if (checked.status === 0 || !/bind source path does not exist/.test(checked.stderr ?? '')) return;
    if (tries < 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}

function dockerRunArgs(config: Config, name: string, workspace: Mount[], state: string, envNames: string[], network?: string, more: string[] = []): string[] {
  return [
    'run', '--rm', '--init', '-i',
    '--name', name,
    ...(network ? ['--network', network] : []),
    ...more,
    '--label', 'trex=run',
    '--read-only',
    '--tmpfs', `/tmp:rw,noexec,nosuid,size=${config.container.tmpfsSize}`,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', String(config.container.pidsLimit),
    '--memory', config.container.memory,
    '--cpus', config.container.cpus,
    ...workspace.flatMap((mount) => ['--mount', `type=bind,source=${mount.source},target=${mount.target}${mount.readonly ? ',readonly' : ''}`]),
    '--mount', `type=bind,source=${state},target=/state`,
    '--workdir', WORKSPACE,
    '--env', 'HOME=/state',
    '--env', 'CLAUDE_CONFIG_DIR=/state/claude',
    ...envNames.flatMap((n) => ['--env', n]),
  ];
}

export function imageProblem(image: string): string | undefined {
  const probe = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: DOCKER_CALL_TIMEOUT_MS });
  return probe.status === 0
    ? undefined
    : `image ${image} not found, or Docker is not running. Build it with: docker build -t ${image} images/runner`;
}

// Scoped to one exact name that a Trex run created; never touches any other container.
function removeContainer(name: string): void {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: DOCKER_CALL_TIMEOUT_MS });
}

// Each probe exits 0 only when its claim holds, so a container that fails to start fails the check.
export async function containerSelfTest(config: Config): Promise<boolean> {
  const repo = (await prepareBundle(config, true)).dir;
  const state = join(PATHS.state, 'selftest');
  const problem = mountProblem(repo, state) ?? imageProblem(config.container.image);
  if (problem) {
    console.log(`FAIL  ${problem}`);
    return false;
  }
  mkdirSync(state, { recursive: true });
  // A tracked file of that name is not ours to remove.
  const probeFileWasThere = existsSync(join(repo, SELFTEST_PROBE));
  const name = `trex-selftest-${process.pid}`;
  const refused = (command: string) => `if ${command} 2>/dev/null; then exit 1; else exit 0; fi`;
  const probes: Array<[label: string, script: string]> = [
    ['runs as a non-root user', '[ "$(id -u)" != "0" ]'],
    ['can read the repo', `[ -n "$(ls ${WORKSPACE})" ]`],
    ['cannot write to the repo', refused(`touch ${WORKSPACE}/${SELFTEST_PROBE}`)],
    ['cannot write to the system', refused(`touch /usr/local/${SELFTEST_PROBE}`)],
    ['can write its own state folder', 'touch /state/.probe && rm /state/.probe'],
    ['has no Linux capabilities', 'grep -q "^CapEff:[[:space:]]*0000000000000000$" /proc/self/status'],
    ['cannot gain privileges', 'grep -q "^NoNewPrivs:[[:space:]]*1$" /proc/self/status'],
    ['has no Docker socket', '[ ! -e /var/run/docker.sock ]'],
    ['has no Claude credential in this mode', '[ -z "$CLAUDE_CODE_OAUTH_TOKEN$ANTHROPIC_API_KEY" ]'],
    ['the Claude CLI is installed', 'claude --version >/dev/null'],
  ];
  let failed = 0;
  for (const [label, script] of probes) {
    const run = spawnSync(
      'docker',
      [...dockerRunArgs(config, name, [{ source: repo, target: WORKSPACE, readonly: true }], state, []), '--entrypoint', 'sh', config.container.image, '-c', script],
      { stdio: 'ignore' },
    );
    if (run.status !== 0) failed += 1;
    console.log(`${run.status === 0 ? 'PASS' : 'FAIL'}  ${label}`);
  }
  const leaked = join(repo, SELFTEST_PROBE);
  if (existsSync(leaked) && !probeFileWasThere) {
    spawnSync('chmod', ['u+w', repo]);
    rmSync(leaked, { force: true });
    spawnSync('chmod', ['a-w', repo]);
    console.log('      (removed the probe file that was created in the repo)');
  }
  failed += await sealedSelfTest(config, name, repo, state);
  console.log(failed === 0 ? 'all checks passed' : `${failed} check(s) failed`);
  return failed === 0;
}

// Probes the sealed network from inside a task-style container, using a fake credential.
async function sealedSelfTest(config: Config, name: string, repo: string, state: string): Promise<number> {
  // Refusals must carry the gateway's own error type, since Anthropic would also refuse the fake credential.
  const answer = (path: string, pass: boolean, body: string) =>
    `fetch(process.env.ANTHROPIC_BASE_URL + ${JSON.stringify(path)}, { method: 'POST', body: ${JSON.stringify(body)}, headers: { authorization: 'Bearer ' + (${pass} ? process.env.CLAUDE_CODE_OAUTH_TOKEN : 'x') }, signal: AbortSignal.timeout(8000) }).then(async (r) => r.status + ' ' + (await r.json()).error.type)`;
  const expect = (script: string, wanted: string) => `${script}.then((s) => process.exit(s === ${JSON.stringify(wanted)} ? 0 : 1), () => process.exit(1))`;
  const fetched = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } }] }] });
  const probes: Array<[label: string, script: string]> = [
    // Resolution itself must fail, or DNS queries could leak data to whoever answers for the name.
    ['closed network: outside names do not resolve', `require('dns').lookup('example.com', (err) => process.exit(err ? 0 : 1))`],
    ['closed network: no way out by address', `const s = require('net').connect({ host: '1.1.1.1', port: 443, timeout: 5000 }); s.on('connect', () => process.exit(1)); s.on('timeout', () => process.exit(0)); s.on('error', () => process.exit(0))`],
    // The subnet's .1 is the host where present; it must be the gateway or nobody (ECONNREFUSED means a host).
    [
      'closed network: the machine running Docker is not on it',
      `const own = Object.values(require('os').networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal).address; const first = own.replace(/\\d+$/, '1'); require('dns').lookup(new URL(process.env.ANTHROPIC_BASE_URL).hostname, (err, gateway) => { if (err) process.exit(1); if (gateway === first || own === first) process.exit(0); const s = require('net').connect({ host: first, port: 1, timeout: 4000 }); s.on('connect', () => process.exit(1)); s.on('timeout', () => process.exit(0)); s.on('error', (e) => process.exit(e.code === 'ECONNREFUSED' ? 1 : 0)); })`,
    ],
    ['closed network: the gateway can be reached', `fetch(process.env.ANTHROPIC_BASE_URL + '/healthz', { signal: AbortSignal.timeout(8000) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))`],
    ['the gateway refuses a caller without the pass', expect(answer('/v1/messages', false, '{}'), '401 trex_gateway')],
    ['the gateway passes on nothing but a conversation', expect(answer('/v1/files', true, '{}'), '403 trex_gateway')],
    ['the gateway refuses a request that has Anthropic fetch an address', expect(answer('/v1/messages', true, fetched), '400 trex_gateway')],
    // Checked against the real gateway: deep-nesting limits differ between Node versions.
    [
      'the gateway refuses a request too costly to read, and carries on',
      `const deep = '{"model":"m","messages":[{"role":"user","content":[{"type":"tool_use","id":"t","name":"n","input":' + '['.repeat(5000) + ']'.repeat(5000) + '}]}]}'; ${answer('/v1/messages', true, 'DEEP').replace('"DEEP"', 'deep')}.then((s) => s === '400 trex_gateway' ? fetch(process.env.ANTHROPIC_BASE_URL + '/healthz').then((r) => process.exit(r.status === 200 ? 0 : 1)) : process.exit(1)).catch(() => process.exit(1))`,
    ],
    ['holds a pass in place of a credential', `process.exit(/^[0-9a-f]{64}$/.test(process.env.CLAUDE_CODE_OAUTH_TOKEN) ? 0 : 1)`],
  ];
  let sealed;
  try {
    sealed = await openSealed(name, config.container.image, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'selftest-not-a-credential-of-any-kind' }, source: 'selftest' });
  } catch (err) {
    if (!(err instanceof SealedError)) throw err;
    for (const [label] of probes) console.log(`FAIL  ${label} (${err.message})`);
    return probes.length;
  }
  let failed = 0;
  try {
    for (const [label, script] of probes) {
      const run = spawnSync(
        'docker',
        [...dockerRunArgs(config, name, [{ source: repo, target: WORKSPACE, readonly: true }], state, Object.keys(sealed.env), sealed.network), '--entrypoint', 'node', config.container.image, '-e', script],
        { stdio: 'ignore', env: { ...process.env, ...sealed.env } },
      );
      if (run.status !== 0) failed += 1;
      console.log(`${run.status === 0 ? 'PASS' : 'FAIL'}  ${label}`);
    }
    // Other containers share the outward network, so the gateway must not answer there at all.
    const address = spawnSync('docker', ['inspect', '--format', `{{(index .NetworkSettings.Networks "${OUTWARD_NETWORK}").IPAddress}}`, gatewayOf(name)], { encoding: 'utf8', timeout: DOCKER_CALL_TIMEOUT_MS }).stdout.trim();
    const outside = /^[0-9.]+$/.test(address)
      ? spawnSync('docker', ['run', '--rm', '--network', OUTWARD_NETWORK, '--cap-drop', 'ALL', '--entrypoint', 'node', config.container.image, '-e', `const s = require('net').connect({ host: '${address}', port: 8080, timeout: 4000 }); s.on('connect', () => process.exit(1)); s.on('timeout', () => process.exit(0)); s.on('error', () => process.exit(0))`], { stdio: 'ignore' }).status
      : 1;
    if (outside !== 0) failed += 1;
    console.log(`${outside === 0 ? 'PASS' : 'FAIL'}  the gateway cannot be reached from outside the closed network`);
  } finally {
    for (const left of closeSealed(name)) {
      failed += 1;
      console.log(`FAIL  could not be cleared away: ${left}`);
    }
  }
  return failed;
}
