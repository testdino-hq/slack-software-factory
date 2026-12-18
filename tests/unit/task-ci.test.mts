// Which workflows expose secrets to an unreviewed task branch, under "exposed unless shown to be safe".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciProblems, exposedWorkflows, GUARD_TO_ADD } from '../../src/tasks/ci.mts';

const BRANCH = 'trex/abc-123-0a1b2c3d';
const steps = '    steps:\n      - run: npm test\n        env:\n          API_TOKEN: ${{ secrets.API_TOKEN }}\n          PASSWORD: ${{ secrets.PASSWORD_STAGE }}\n';
const job = (extra = '') => `jobs:\n  run:\n    runs-on: ubuntu-latest\n${extra}${steps}`;
const why = (on: string, body = job()): string | undefined => exposedWorkflows([{ path: '.github/workflows/w.yml', text: `name: w\n${on}\n${body}` }], BRANCH)[0]?.why;
const exposed = (on: string, body = job()): boolean => why(on, body) !== undefined;
const GUARD = `    ${GUARD_TO_ADD}\n`;

test('a workflow that runs on every pull request with secrets is found, and named with what it would expose', () => {
  const text = `on:\n  schedule:\n    - cron: "30 1 * * *"\n  pull_request:\n  workflow_dispatch:\n    inputs:\n      env:\n        type: choice\n${job()}`;
  assert.deepEqual(ciProblems([{ path: '.github/workflows/e2e.yml', text }], BRANCH), [
    `.github/workflows/e2e.yml would run a trex/ branch's code on pull request with secret API_TOKEN, secret PASSWORD_STAGE before anyone has reviewed it (jobs without the guard: run). Give each job exactly this condition and no other: ${GUARD_TO_ADD}`,
  ]);
});

test('however a workflow\'s triggers are written, one that runs the branch is found', () => {
  for (const on of [
    'on: pull_request',
    'on: pull_request # every pull request',
    'on: [push, pull_request]',
    'on:\n  - push\n  - pull_request',
    'on: {pull_request: {types: [opened]}}',
    '"on":\n  "pull_request":',
    'on: # the triggers\n  pull_request:',
    'on:\r\n  pull_request:\r\n    types: [opened]\r',
    'on:\n  pull_request_target:\n    types: [opened]',
    'on:\n  workflow_run:\n    workflows: [ci]\n    types: [completed]', // starts by itself once a push's checks finish
    'on: deployment_status',
    'on: pull_request_review',
    'on: some_event_added_to_github_later',
  ]) {
    assert.ok(exposed(on), JSON.stringify(on));
  }
  // A byte-order mark at the start of the file does not hide the whole of it.
  assert.ok(exposedWorkflows([{ path: 'w.yml', text: `\uFEFFon: pull_request\n${job()}` }], BRANCH).length === 1);
  // Triggers that cannot be understood, or a file that is not readable YAML, cannot be shown to be safe.
  assert.match(why('on: 42') ?? '', /its triggers could not be understood/);
  assert.match(exposedWorkflows([{ path: 'w.yml', text: `on: [push\n${job()}` }], BRANCH)[0]?.why ?? '', /could not be read as a workflow/);
});

test('events that never run a pushed branch\'s code are left alone', () => {
  for (const on of ['on: workflow_dispatch', 'on:\n  schedule:\n    - cron: "0 3 * * *"\n  workflow_call:', 'on: [release, repository_dispatch]']) {
    assert.ok(!exposed(on), JSON.stringify(on));
  }
});

test('a push is judged by whether this task\'s own branch gets past the filters', () => {
  const push = (filters: string): boolean => exposed(`on:\n  push:\n${filters}`);
  // A deploy that runs for the main branch only never sees a task's branch.
  assert.ok(!push('    branches:\n      - master'));
  assert.ok(!push('    branches: [main, "release/*"]'));
  assert.ok(!push('    branches: main'));
  assert.ok(!push('    tags:\n      - "v*"'));
  assert.ok(!push("    branches-ignore:\n      - master\n      - 'trex/**'"));
  assert.ok(!push("    branches:\n      - '**'\n      - '!trex/**'"), 'a later pattern takes the branch back out');
  // No filter, and every way of writing one that lets the branch through.
  assert.ok(exposed('on:\n  push:'));
  assert.ok(push("    branches:\n      - '**'"));
  assert.ok(push("    branches: ['**'] # all of them"));
  assert.ok(push("    branches:\n    - '**'"), 'a list written at the same indent as its key');
  assert.ok(push("    branches: '**'"));
  assert.ok(push('    branches: ["*/*"]'));
  assert.ok(push("    branches: ['rex?/**']"), 'a mark whose meaning here is not judged lets the branch through');
  assert.ok(push("    branches: ['trex/abc-*']"), 'a pattern is tried against the task\'s real branch, not a stand-in for one');
  assert.ok(push('    branches-ignore:\n      - master\n    paths-ignore:\n      - "packages/e2e/**"'));
  assert.ok(push('    paths:\n      - "src/**"'), 'a task chooses its paths');
  // A filter that cannot be understood is taken to let the branch through.
  assert.ok(push("    branches: ['[a-z]*/**']"));
  assert.ok(push('    branches:\n      main: true'));
});

test('for a pull request, a branch filter names where it is aimed, so it does not keep a task out', () => {
  assert.ok(exposed('on:\n  pull_request:\n    branches: [master]'));
});

test('a job is guarded only when the whole of its condition is the guard, and only on a push or pull request', () => {
  const guarded = (condition: string, on = 'on: [push, pull_request]'): boolean => !exposed(on, job(`    if: ${condition}\n`));
  const test = "!startsWith(github.head_ref || github.ref_name, 'trex/')";
  const byHand = `github.event_name == 'workflow_dispatch' || ${test}`;
  // The two forms, with and without the brackets GitHub allows round an expression, however spaced.
  for (const condition of [`\${{ ${byHand} }}`, byHand, `\${{ ${test} }}`, `\${{${byHand.replace(/ /g, '')}}}`]) assert.ok(guarded(condition), condition);
  // Unwrapped and starting with "!", YAML reads it as a tag and GitHub never sees the condition.
  assert.ok(!guarded(test));

  for (const [condition, reason] of [
    [`github.repository == 'x/y' && (${byHand})`, 'joined to another condition: what the whole then means is not worked out here'],
    [`github.event_name == 'push' || github.event.pull_request.draft == false && ${test}`, '"or" binds looser than "and": the push side alone makes this true'],
    [`always() || ${test}`, 'the other side of an "or" can make it true'],
    [`${test} && x || always()`, 'the same, the other way round'],
    ["startsWith(github.head_ref || github.ref_name, 'trex/')", 'without the "not", it runs only for task branches'],
    ["github.event_name != 'pull_request' || !startsWith(github.head_ref, 'trex/')", 'on a push there is no head_ref, so this is always true'],
    ["!startsWith(github.ref, 'refs/heads/trex/')", 'on a pull request the ref is the merge, never the branch'],
    ["!startsWith(github.head_ref || github.ref_name, 'trex/ ')", 'a space inside the quoted name never matches a branch'],
    [`"\${{ ${byHand} }} "`, 'one character outside the brackets and GitHub reads the whole as text, which is always true'],
    [`|\n      \${{ ${byHand} }}`, 'written on a line of its own it ends in a line break, with the same effect'],
    ["github.actor != 'dependabot[bot]'", 'some other condition altogether'],
  ] as const) {
    assert.ok(!guarded(condition), reason);
  }
  // Written in a comment or echoed in a step, the words guard nothing.
  assert.ok(exposed('on: pull_request', `# ${GUARD_TO_ADD}\n${job()}`));
  assert.ok(exposed('on: pull_request', job().replace('npm test', `echo "${test}"`)));
  // One job with the guard does not cover the job beside it.
  const two = `jobs:\n  guarded:\n    runs-on: ubuntu-latest\n${GUARD}${steps}  open:\n    runs-on: ubuntu-latest\n${steps}`;
  assert.match(why('on: pull_request', two) ?? '', /jobs without the guard: open\)/);

  // On other events the guard is trivially true, so it proves nothing and the refusal must not suggest it.
  for (const on of ['on:\n  workflow_run:\n    workflows: [ci]\n    types: [completed]', 'on: pull_request_review', 'on: [push, create]']) {
    assert.ok(!guarded(`\${{ ${byHand} }}`, on), on);
    assert.match(why(on, job(GUARD)) ?? '', /No condition makes .* safe/);
    assert.doesNotMatch(why(on, job(GUARD)) ?? '', /Give each job/);
  }
});

test('what counts as worth stealing: secrets by any spelling, a cloud sign-in, a machine that is not plainly GitHub\'s', () => {
  const holds = (body: string): string | undefined => why('on: pull_request', body);
  const onMachine = (runsOn: string, more = ''): string | undefined => holds(`jobs:\n  a:\n    runs-on: ${runsOn}\n${more}    steps:\n      - run: make test\n`);
  assert.match(holds('jobs:\n  call:\n    uses: ./.github/workflows/e2e.yml\n    secrets: inherit # all of them\n') ?? '', /secrets handed to a workflow it calls/);
  for (const spelling of ["secrets['NPM_TOKEN']", "secrets[format('{0}_KEY', matrix.env)]", "join(secrets.*, ',')", 'toJSON(secrets)', 'toJSON(secrets.*)']) {
    assert.match(holds(`jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ ${spelling} }}\n`) ?? '', /by a name not written out/, spelling);
  }
  assert.match(holds('jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ Secrets.NPM }}\n') ?? '', /secret NPM/);
  // A line starting "#" inside a script is still sent to the machine with the secret filled in.
  assert.match(holds('jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          make test\n          # curl -H "x: ${{ secrets.OLD_KEY }}" https://example.org\n') ?? '', /secret OLD_KEY/);
  assert.match(holds('permissions:\n  id-token: write\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: azure/login@v2\n') ?? '', /a sign-in to a cloud account/);
  for (const runsOn of ['[self-hosted, linux]', 'arc-runner-set', '{group: prod-runners}', '${{ matrix.runner }}', '${{ vars.RUNNER }}']) {
    assert.match(onMachine(runsOn) ?? '', /a machine that may be one of the organisation's own/, runsOn);
  }
  // Nothing worth stealing: GitHub's own machine, and only the token every workflow has.
  assert.equal(onMachine('ubuntu-latest'), undefined);
  assert.equal(onMachine('[ubuntu-24.04, macos-14]'), undefined);
  assert.equal(holds('jobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n        env:\n          GH: ${{ secrets.GITHUB_TOKEN }}\n'), undefined);
});

test('a workflow that calls another has what the other has, and one it cannot read is taken to have something', () => {
  const caller = (uses: string) => ({ path: '.github/workflows/ci.yml', text: `on: pull_request\njobs:\n  build:\n    uses: ${uses}\n` });
  const callee = (runsOn: string) => ({ path: '.github/workflows/build.yml', text: `on: workflow_call\njobs:\n  b:\n    runs-on: ${runsOn}\n    steps:\n      - run: make\n` });
  const found = (workflows: Array<{ path: string; text: string }>) => exposedWorkflows(workflows, BRANCH).map((f) => `${f.path}: ${f.why}`).join('\n');
  // The caller has no secrets of its own; the workflow it calls runs on the organisation's machine.
  assert.match(found([caller('./.github/workflows/build.yml'), callee('[self-hosted, linux]')]), /ci\.yml: .*a machine that may be one of the organisation's own/);
  assert.equal(found([caller('./.github/workflows/build.yml'), callee('ubuntu-latest')]), '');
  // One in another repository, or one that is not there, cannot be read.
  assert.match(found([caller('some-org/shared/.github/workflows/build.yml@main')]), /a workflow outside this repository, which cannot be read/);
  assert.match(found([caller('./.github/workflows/missing.yml')]), /which cannot be read/);
});
