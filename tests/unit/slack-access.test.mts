// Who may ask from Slack: isolated logic.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { mayAsk } from '../../src/slack/access.mts';

const SCRATCH = join(resolve(import.meta.dirname, '..'), '.tmp');
mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, 'access-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const usersFile = (users: unknown): string => {
  const file = join(dir, 'users.json');
  writeFileSync(file, JSON.stringify({ users }));
  return file;
};

test('only a listed, active developer may ask', () => {
  const file = usersFile({ UDEV: { roles: ['developer'] }, UOFF: { roles: ['developer'], active: false }, UVIEW: { roles: ['viewer'] } });
  assert.equal(mayAsk(file, 'UDEV'), true);
  assert.equal(mayAsk(file, 'UOFF'), false);
  assert.equal(mayAsk(file, 'UVIEW'), false);
  assert.equal(mayAsk(file, 'UNOBODY'), false);
});

test('a hand-edited entry of the wrong shape is an error, never a way in', () => {
  // Each of these passed a loose check: a word that merely contains "developer", and a "false" in quotes.
  assert.throws(() => mayAsk(usersFile({ UEX: { roles: 'ex-developer' } }), 'UEX'), /not valid/);
  assert.throws(() => mayAsk(usersFile({ UOFF: { roles: ['developer'], active: 'false' } }), 'UOFF'), /not valid/);
});

test('a person the users file names is decided by it; anyone else is left to the workspace setting', async () => {
  const { listing } = await import('../../src/slack/access.mts');
  const file = usersFile({ UDEV: { roles: ['developer'] }, UOFF: { roles: ['developer'], active: false }, UVIEW: { roles: ['viewer'] } });
  assert.deepEqual(['UDEV', 'UOFF', 'UVIEW', 'UNOBODY'].map((id) => listing(file, id)), ['allowed', 'blocked', 'blocked', 'unlisted']);
});
