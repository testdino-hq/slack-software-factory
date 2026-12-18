// Link-safe access to run-controlled folders via safe_files.py: Node cannot open relative to a folder fd.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from '../core/config.mts';

const HELPER = join(ROOT, 'src', 'tasks', 'safe_files.py');

export class NotTaken extends Error {}

function helper(args: string[]): void {
  const done = spawnSync('python3', ['-I', HELPER, ...args], { encoding: 'utf8', timeout: 300_000 });
  if (done.error) throw new Error(`files could not be handled safely: ${done.error.message}`);
  if (done.status !== 0) throw new NotTaken((done.stderr ?? '').trim().split('\n').at(-1) || 'refused');
}

// `destination` must not exist yet.
export function copyOut(anchor: string, relative: string, destination: string): void {
  helper(['copy', anchor, relative, destination]);
}

// Never writes over a file or through a link: a taken name is refused; `relative` '.' means the anchor.
export function writeIn(anchor: string, relative: string, name: string, source: string): void {
  helper(['write', anchor, relative, name, source]);
}

// Missing parts of `relative` are created, never through a link; an existing `name` is refused as 'taken'.
export function putIn(anchor: string, relative: string, name: string, source: string): void {
  helper(['put', anchor, relative, name, source]);
}
