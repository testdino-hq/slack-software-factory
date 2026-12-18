// Credential loading and redaction: isolated logic, no process is started.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { credentialFromFile, CredentialError, redactLease } from '../../src/credentials/provider.mts';

const SCRATCH = join(resolve(import.meta.dirname, '..'), '.tmp');
mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, 'unit-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('credential file: quotes are stripped, and empty or shared files are rejected', () => {
  const file = join(dir, 'claude.env');
  const write = (text: string, mode = 0o600) => {
    writeFileSync(file, text);
    chmodSync(file, mode);
  };
  write('ANTHROPIC_API_KEY="sk-ant-0123456789abcdef"\n');
  assert.equal(credentialFromFile(file).env.ANTHROPIC_API_KEY, 'sk-ant-0123456789abcdef');
  write('ANTHROPIC_API_KEY=   \n');
  assert.throws(() => credentialFromFile(file), CredentialError);
  write('ANTHROPIC_API_KEY=sk-ant-0123456789abcdef\n', 0o644);
  assert.throws(() => credentialFromFile(file), /readable by other users/);
});

test('redaction removes the credential and cannot be turned against ordinary text by an empty value', () => {
  assert.equal(redactLease('key sk-ant-0123456789abcdef here', { env: { K: 'sk-ant-0123456789abcdef' }, source: 'K' }), 'key [redacted] here');
  assert.equal(redactLease('plain text', { env: { K: '' }, source: 'K' }), 'plain text');
});
