// Picks where a run's Claude CLI executes: on this machine (host) or in a fresh container per run.
// Both implement the same Runtime interface (./types.mts), so src/core/run.mts never branches on it.
import type { Config, RuntimeName } from '../core/config.mts';
import { containerRuntime } from './container.mts';
import { hostRuntime } from './host.mts';
import type { Runtime } from './types.mts';

export function runtimeFor(name: RuntimeName, config: Config): Runtime {
  return name === 'container' ? containerRuntime(config) : hostRuntime(config);
}
