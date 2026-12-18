// A report's title is the request's first sentence, without a greeting or a removed mention's stray space.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { titleOf } from '../../src/tasks/report.mts';

test('a report is titled by the request, not by its greeting, and a word that only starts like one is kept', () => {
  assert.equal(titleOf('Hey , can you test the sign-up flow? It changed.'), 'Can you test the sign-up flow?');
  assert.equal(titleOf('Hello-world app: test login'), 'Hello-world app: test login');
  assert.equal(titleOf('hi!'), 'Hi!', 'a request that is only a greeting still has a title');
});

test('a title is not cut at an abbreviation, and a long one is shortened', () => {
  assert.equal(titleOf('Test checkout, e.g. with a coupon. Then pay.'), 'Test checkout, e.g. with a coupon.');
  assert.equal(titleOf('Check the U.S. flow'), 'Check the U.S. flow');
  assert.match(titleOf("x".repeat(200)), /^Xx{89}…$/);
});
