// Settings and their validation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trex, sandbox } from '../helpers/sandbox.mts';

test('a repository name that would land outside its own folder, or on another repository, is refused', () => {
  const box = sandbox();
  const repos = (...names: string[]) => ({ TREX_REPOS: JSON.stringify(names.map((name) => ({ name, url: box.repo, branch: 'main' }))) });
  for (const [names, problem] of [
    [['../threads'], /"\.\.\/threads" is not a usable name/],
    [['branches'], /"branches" is not a usable name/], // the folder other branches are opened into
    [['Docs', 'docs'], /"docs" is listed twice/], // one folder on a disk that ignores letter case
  ] as const) {
    const run = trex(box, ['list'], repos(...names));
    assert.equal(run.code, 2);
    assert.match(run.err, problem);
  }
});

test('an invalid setting is reported by name instead of producing a broken run', () => {
  const box = sandbox();
  const run = trex(box, ['list'], { TREX_TIMEOUT_SEC: 'soon' });
  assert.equal(run.code, 2);
  assert.match(run.err, /timeoutSec must be a positive number/);
});

test('a message size that is not a whole number is refused, since it would make long lines vanish from answers', () => {
  const box = sandbox();
  const run = trex(box, ['list'], { TREX_SLACK_MAX_CHARS: '250.5' });
  assert.equal(run.code, 2);
  assert.match(run.err, /slack.maxMessageChars must be a whole number/);
});
