// Decisions taken before a closed network is made; the network itself is checked by `trex selftest`.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { TMP } from '../helpers/sandbox.mts';

const { openSealed, SealedError } = await import('../../src/runtime/sealed.mts');
const bin = join(TMP, 'docker-stub');
mkdirSync(bin, { recursive: true });
const calls = join(bin, 'calls.log');
// Answers the version it is told to and records everything else it is asked.
writeFileSync(join(bin, 'docker'), `#!/bin/sh\nif [ "$1" = "version" ]; then echo "$STUB_DOCKER_VERSION"; exit 0; fi\necho "$@" >> "${calls}"\nexit 1\n`);
chmodSync(join(bin, 'docker'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
const lease = { env: { CLAUDE_CODE_OAUTH_TOKEN: 'a-made-up-credential-for-a-test' }, source: 'test' };

test('on a Docker too old to keep its own machine off a network, nothing is made at all', async () => {
  process.env.STUB_DOCKER_VERSION = '26.1.4';
  await assert.rejects(openSealed('trex-test-run', 'image', lease), (err: Error) => err instanceof SealedError && /Docker 26\.1\.4 is too old.*version 28 or newer/.test(err.message));
  assert.equal(existsSync(calls), false, 'an older Docker would take the setting without a word and leave the machine reachable');
});

test('a failure to make the network removes nothing: there is nothing of this run\'s to remove', async () => {
  process.env.STUB_DOCKER_VERSION = '29.0.0';
  await assert.rejects(openSealed('trex-test-run', 'image', lease), /the closed network could not be made/);
  const asked = readFileSync(calls, 'utf8').trim().split('\n');
  assert.equal(asked.length, 1, asked.join(' | '));
  assert.match(asked[0], /^network create --internal --opt com\.docker\.network\.bridge\.gateway_mode_ipv4=isolated --label trex=run trex-test-run-net$/);
  // A gateway or network of that name which this call did not make may be another run's.
  assert.doesNotMatch(asked.join('\n'), /\brm\b/);
});

test('with no credential to give the gateway, nothing is asked of Docker', async () => {
  await assert.rejects(openSealed('trex-test-run', 'image', { env: {}, source: 'test' }), /there is no credential to give the gateway/);
});
