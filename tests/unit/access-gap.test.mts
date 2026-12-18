// Only access a run lacked and never asked for is a gap; access that worked, or was meant to fail, is not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessGapIn } from '../../src/core/rules.mts';

test('a run that says it could not do part of the request for want of access is a gap, quoted', () => {
  for (const answer of [
    "Jest's counts are right. I could not check that Acme's counts match: I had no login for the dashboard.",
    'I was unable to compare the counts without an Acme token.',
    "We couldn't read the run page, as we did not have access to the staging org.",
    'I had no account on staging, so the cancel flow is untested.',
    // The original miss: the asked-for check left undone for a login the run never asked for.
    "I could not check that Acme's counts match Jest's. That needs a signed-in dashboard, and I had no Acme login.",
    "I couldn't verify the run page: no Acme token was available to me.",
  ]) assert.ok(accessGapIn(answer), answer);
  assert.equal(accessGapIn('All good. I could not check the counts: I had no login for the dashboard. The rest passed.'), 'I could not check the counts: I had no login for the dashboard.');
});

test('an answer that only mentions logins, tokens or access is no gap', () => {
  for (const answer of [
    'No console errors on the account page.',
    'Calls without a token return 401, as expected.',
    '/admin requires login and redirected correctly.',
    'No changes were needed to the login form.',
    'I could not reproduce the bug with the login form.',
    'Signed in with TREX_PASSWORD; the billing page shows the new plan.',
    'The device run needed no access to the internet.',
    'We had no trouble with the login form.',
    'I did not have to log in again after the reset.',
    'I had no problems signing in; the token worked.',
    'I cannot see any missing access checks.',
    'We have no failing tests on the account page.',
  ]) assert.equal(accessGapIn(answer), undefined, answer);
});
