// Prefetches go.sum modules outside the run, which could exfiltrate via module names if it reached a proxy.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { PATHS, type Config } from '../core/config.mts';
import type { TaskRepo } from './workspace.mts';

const FETCH_MS = 10 * 60_000;
const SKIP = new Set(['node_modules', 'vendor', '.git', 'testdata']);

function goModulesIn(dir: string, depth = 6): string[] {
  const found: string[] = [];
  const walk = (at: string, left: number): void => {
    let names: string[];
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    if (names.includes('go.mod')) found.push(at);
    if (left === 0) return;
    for (const name of names) if (!SKIP.has(name) && !name.startsWith('.')) {
      const next = join(at, name);
      try {
        if (readdirSync(next)) walk(next, left - 1);
      } catch {
        // a file, or a folder that cannot be read
      }
    }
  };
  walk(dir, depth);
  return found;
}

// Keeps the team's module names away from Google's proxy and checksum database.
function privateModules(config: Config): string {
  const owners = new Set(config.repos.flatMap((repo) => {
    const found = /github\.com[/:]([^/]+)\//.exec(repo.url);
    return found ? [`github.com/${found[1]}/*`] : [];
  }));
  return [...owners].join(',');
}

export async function fetchGoModules(config: Config, image: string, repos: TaskRepo[]): Promise<{ fetched: string[]; failed: Array<{ module: string; why: string }> }> {
  const fetched: string[] = [];
  const failed: Array<{ module: string; why: string }> = [];
  mkdirSync(PATHS.gomod, { recursive: true });
  for (const repo of repos) {
    const dir = resolve(repo.dir); // docker takes a relative path for the name of a volume
    for (const at of goModulesIn(dir)) {
      const inside = relative(dir, at) || '.';
      const name = `${repo.repo}/${inside}`.replace(/\/\.$/, '');
      if (!existsSync(join(at, 'go.sum'))) {
        fetched.push(name); // a module with no dependencies has no go.sum
        continue;
      }
      const done = await new Promise<{ status: number; stderr: string }>((resolve) => execFile('docker', [
        'run', '--rm',
        '--mount', `type=bind,source=${dir},target=/src,readonly`,
        '--mount', `type=bind,source=${PATHS.gomod},target=/gomod`,
        '--env', 'GOMODCACHE=/gomod', '--env', `GOPRIVATE=${privateModules(config)}`, '--env', 'GOTOOLCHAIN=local', '--env', 'GOFLAGS=-mod=mod',
        '--workdir', join('/src', inside),
        '--entrypoint', 'go',
        image,
        'mod', 'download',
      ], { encoding: 'utf8', timeout: FETCH_MS, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => resolve({ status: err ? 1 : 0, stderr: stderr || (err ? err.message : '') })));
      if (done.status === 0) fetched.push(name);
      // Go's or Docker's error line, not the closing advice.
      else failed.push({ module: name, why: (done.stderr.trim().split('\n').find((line) => /^(go: |docker: |Error)/.test(line)) ?? done.stderr.trim().split('\n').at(-1) ?? '').slice(0, 200) });
    }
  }
  return { fetched, failed };
}
