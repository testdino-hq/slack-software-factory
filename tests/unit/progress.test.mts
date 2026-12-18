// Run progress as the asker sees it: steps by kind and count, never what they touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderDone, renderWorking, stepOf, type Progress } from '../../src/core/progress.mts';

test('a tool call is said by its kind, and a path, query or ticket in it never reaches the words', () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ['Read', { file_path: 'api/secret/config.ts' }],
    ['Read', { file_path: '/attachments/F1-logs.txt' }],
    ['Grep', { pattern: 'password=' }],
    ['mcp__trex__get_ticket', { key: 'ACME-12' }],
    ['mcp__posthog__exec', { command: 'call execute-sql {"query":"SELECT email FROM persons"}' }],
    ['mcp__azure__azure', { command: 'monitor_workspace_log_query', parameters: { query: 'ContainerAppConsoleLogs_CL' } }],
    ['mcp__trex__hand_back_file', { name: 'email.html', content: '<html>' }],
    ['mcp__trex__hand_back_file', { name: '../../etc/passwd', content: 'x' }],
    ['mcp__jira_cloud__search', {}],
    ['mcp__trex__list_branches', { repo: 'api' }],
    ['mcp__trex__open_branch', { repo: 'api', branch: 'feat/secret-fix' }],
  ];
  const progress: Progress = { startedAt: new Date(0).toISOString(), steps: [] };
  for (const [tool, input] of calls) {
    const key = stepOf(tool, input);
    if (key) progress.steps.push({ key, count: 1 });
  }
  const said = renderWorking(progress, 65_000);
  assert.equal(said, ['*Working* · 1m 05s', '✓  Read 1 file', '✓  Read the attached files', '✓  Searched the code (1 time)', '✓  Checked tickets', '✓  Queried product analytics (PostHog)', '✓  Checked production (Azure)', '✓  Prepared `email.html`', '✓  Prepared a file', '✓  Queried jira_cloud', '✓  Listed the branches', '✓  Opened 1 branch'].join('\n'));
  assert.doesNotMatch(said, /secret|password|ACME|SELECT|ContainerApp|passwd/);
});

test('the step in hand is marked, the rest ticked; done is one line, and a stopped run says so', () => {
  const progress: Progress = { startedAt: new Date(0).toISOString(), steps: [{ key: 'read', count: 8 }, { key: 'search', count: 12 }, { key: 'phase:checking', count: 1 }], current: 'phase:checking' };
  assert.equal(renderWorking(progress, 9_000), '*Working* · 9s\n✓  Read 8 files\n✓  Searched the code (12 times)\n◐  Checking the answer before sending');
  assert.equal(renderDone({ ...progress, done: { elapsedMs: 84_000, status: 'succeeded' } }), '✓ Done in 1m 24s · read 8 files · 12 code searches · checked once');
  assert.equal(renderDone({ ...progress, done: { elapsedMs: 30_000, status: 'cancelled' } }), '✕ Stopped after 30s · read 8 files · 12 code searches · checked once');
});

test('a run that is refused or stopped before its first step writes nothing, so no status is shown for it', async () => {
  const { mkdtempSync, existsSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ProgressWriter } = await import('../../src/core/progress.mts');
  const dir = mkdtempSync(join(tmpdir(), 'trex-progress-'));
  const silent = new ProgressWriter(join(dir, 'silent.json'));
  silent.finish(1200, 'failed');
  assert.equal(existsSync(join(dir, 'silent.json')), false);
  // One that said a step says how it ended, and a step after the end (publishing) is still written.
  const spoke = new ProgressWriter(join(dir, 'spoke.json'));
  spoke.tool('Read', { file_path: 'a.ts' });
  spoke.tool('Grep', { pattern: 'x' }); // within the second: its write waits
  spoke.finish(1500, 'succeeded');
  spoke.phase('publishing');
  await new Promise((done) => setTimeout(done, 1200));
  const written = JSON.parse(readFileSync(join(dir, 'spoke.json'), 'utf8'));
  assert.equal(written.current, 'phase:publishing');
});

test('a run that did not succeed marks the step it was in, not the kind it first saw last', async () => {
  const { ProgressWriter, renderSteps } = await import('../../src/core/progress.mts');
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'trex-progress-')), 'p.json');
  const writer = new ProgressWriter(file);
  writer.tool('Read', { file_path: 'a' });
  writer.tool('Bash', { command: 'x' });
  writer.tool('Read', { file_path: 'b' }); // back to reading when it ended
  writer.finish(5000, 'timed_out');
  assert.equal(renderSteps(JSON.parse(readFileSync(file, 'utf8'))), '✕  Read 2 files\n✓  Ran 1 command');
});
