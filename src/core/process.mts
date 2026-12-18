// Whether a process recorded in a lock is still the one that wrote it.
import { spawnSync } from 'node:child_process';

// A process id alone is not enough: ids are reused, and in a container the low ones are always alive.
export function isProcessAlive(pid: number, pidStartedAt: string): boolean {
  const probe = probeProcess(pid);
  if (probe.state === 'gone') return false;
  if (probe.state === 'unknown' || pidStartedAt === '') return true;
  return probe.startedAt === pidStartedAt;
}

export function processStartTime(pid: number): string {
  const probe = probeProcess(pid);
  return probe.state === 'running' ? probe.startedAt : '';
}

type ProcessProbe = { state: 'running'; startedAt: string } | { state: 'gone' } | { state: 'unknown' };

// Time zone and locale are pinned so the lock writer and its checker get identical `ps` start-time text.
function probeProcess(pid: number): ProcessProbe {
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', TZ: 'UTC', LC_ALL: 'C' },
  });
  const startedAt = (ps.stdout ?? '').trim();
  if (ps.error || ps.status === null) return { state: 'unknown' };
  if (ps.status === 0 && startedAt) return { state: 'running', startedAt };
  if (ps.status === 1 && !startedAt) return { state: 'gone' };
  return { state: 'unknown' };
}
