// A test report embeds every log it kept: a cited file the reader cannot open proves nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportPage } from '../../src/tasks/report.mts';

const page = (evidence: Array<{ name: string; content: string }>, markdown = 'See `build-output.txt` and test-output.txt.') =>
  reportPage({ title: 'Can you test the checkout?', markdown, pictures: [], evidence, details: ['thread abcd1234'], leftOut: 0 });

test("each text the run kept is in the page, folded, linked from where the report names it, and shown as text", () => {
  const html = page([
    { name: 'build-output.txt', content: 'npm run typecheck\nerror TS2307: Cannot find module <kafkajs> <!channel>\n' },
    { name: 'test-output.txt', content: '\x1b[31mFAIL\x1b[0m e2e/basic.test.js\n<script>alert(1)</script>\n' },
  ]);
  assert.match(html, /<details id="file-build-output-txt"><summary><code>build-output\.txt<\/code> · 2 lines<\/summary><pre>npm run typecheck\nerror TS2307: Cannot find module &lt;kafkajs&gt; &lt;!channel&gt;/);
  assert.match(html, /<a href="#file-build-output-txt">build-output\.txt<\/a>/, 'named in the report, a link to it');
  assert.match(html, /See <code><a href="#file-build-output-txt">build-output\.txt<\/a><\/code> and <a href="#file-test-output-txt">test-output\.txt<\/a>\./);
  assert.match(html, /<pre>FAIL e2e\/basic\.test\.js\n&lt;script&gt;alert\(1\)&lt;\/script&gt;/, 'terminal colours taken out, markup kept as text');
  assert.doesNotMatch(html, /<script|<!channel>/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"/);
});

test('a long text shows its end, and texts past the page budget are counted, not dropped silently', () => {
  const long = Array.from({ length: 1000 }, (_, n) => `line ${n}`).join('\n');
  const html = page([{ name: 'device.log', content: long }]);
  assert.match(html, /<code>device\.log<\/code> · its last 300 of 1000 lines/);
  assert.match(html, /line 999<\/pre>/);
  assert.doesNotMatch(html, /line 699\n/);
  const big = 'x'.repeat(59_000);
  const many = page(Array.from({ length: 12 }, (_, n) => ({ name: `part-${n}.txt`, content: big })), 'Parts.');
  assert.equal((many.match(/<details /g) ?? []).length, 10, 'what fits in the budget');
  assert.match(many, /2 more files were kept by the run and are not in this page\./);
});

test('two names that read alike once made safe each keep a section of their own to link to', () => {
  const html = page([{ name: 'a b.txt', content: 'one' }, { name: 'a-b.txt', content: 'two' }], 'See a-b.txt.');
  assert.match(html, /<details id="file-a-b-txt"><summary><code>a b\.txt<\/code>/);
  assert.match(html, /<details id="file-a-b-txt-2"><summary><code>a-b\.txt<\/code>/);
  assert.match(html, /See <a href="#file-a-b-txt-2">a-b\.txt<\/a>\./);
});

test('a name is linked only whole: one inside a longer one, or a mere mention of its stem, is left as it is', () => {
  const html = page([{ name: 'unit-tests.txt', content: 'ok' }, { name: 'unit-tests-5.txt', content: 'ok' }], 'Compare unit-tests-5.txt with unit-tests.txt, and my-unit-tests.txt.');
  assert.match(html, /<a href="#file-unit-tests-5-txt">unit-tests-5\.txt<\/a> with <a href="#file-unit-tests-txt">unit-tests\.txt<\/a>, and my-unit-tests\.txt\./);
});

test('a password or token the thread kept never reaches the page through a log, a .log file included', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'trex-evidence-'));
  process.env.TREX_DATA_DIR = join(dir, 'data');
  const { writeReportPage } = await import('../../src/tasks/test.mts');
  const kept = join(dir, 'kept');
  mkdirSync(kept);
  // Once plainly, once split by a terminal colour code, which a match on the raw text would miss.
  writeFileSync(join(kept, 'device.log'), 'auth with tok-staging-12345678 failed\nretry with tok-sta\x1b[1mging-12345678\nthen tok-st\x1b(Baging-12345678 and tok-stag\x1b]8;;https://x.example\x07ing-12345678\n');
  writeFileSync(join(kept, 'report.md'), 'See device.log.');
  const logins = { names: [], values: [], tokens: { TREX_TOKEN: 'tok-staging-12345678' }, origins: {} };
  const page = writeReportPage({ outDir: kept, outInRun: '/state/out/x', keptDir: kept, logins } as never, { files: [join(kept, 'device.log'), join(kept, 'report.md')], left: 0 }, { title: 'A test', lastWords: '', details: [] });
  const html = readFileSync(page as string, 'utf8');
  assert.match(html, /auth with \[TREX_TOKEN\] failed\nretry with \[TREX_TOKEN\]\nthen \[TREX_TOKEN\] and \[TREX_TOKEN\]/, 'split by any kind of terminal escape, it is still taken out');
  assert.doesNotMatch(html, /tok-staging-12345678/);
});

test("a run that carries on an earlier one gives one report holding both runs' evidence, the earlier run's marked as its", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'trex-earlier-'));
  process.env.TREX_DATA_DIR = join(dir, 'data');
  const { PATHS } = await import('../../src/core/config.mts');
  const { earlierKept, writeReportPage } = await import('../../src/tasks/test.mts');
  // The thread's earlier run kept a log and its own page; this run keeps its report.
  const before = join(PATHS.files, 'abab1234', 'abab1234-1');
  mkdirSync(before, { recursive: true });
  writeFileSync(join(before, 'console.log'), 'login refused\n');
  writeFileSync(join(before, 'report.html'), '<html>old</html>');
  const now = join(PATHS.files, 'abab1234', 'abab1234-2');
  mkdirSync(now, { recursive: true });
  writeFileSync(join(now, 'report.md'), 'Signed in this time.');
  const earlier = earlierKept('abab1234', 'abab1234-2');
  assert.deepEqual(earlier, [join(before, 'console.log')], "the earlier page is not carried: it is made of the same files");
  const logins = { names: [], values: [], tokens: {}, origins: {} };
  const page = writeReportPage({ outDir: now, outInRun: '/state/out/x', keptDir: now, logins } as never, { files: [join(now, 'report.md')], left: 0 }, { title: 'A test', lastWords: '', details: [] }, earlier);
  const html = readFileSync(page as string, 'utf8');
  assert.match(html, /<p>Signed in this time\.<\/p>/);
  assert.match(html, /<details id="file-earlier-console-log"><summary><code>earlier-console\.log<\/code> · 1 line<\/summary><pre>login refused<\/pre>/);
  // Copied in as this run's own, so the page and the files handed over are one set.
  assert.ok(readFileSync(join(now, 'earlier-console.log'), 'utf8').includes('login refused'));
  // Only the run carried on, the one just before: an older run's files are not taken for one that kept none.
  assert.deepEqual(earlierKept('abab1234', 'abab1234-4'), [], 'run 3 kept nothing, and run 2 is not taken for it');
  // A continuation of a continuation carries the first run's files on too, within the second's.
  assert.ok(earlierKept('abab1234', 'abab1234-3').some((path) => path.endsWith('/earlier-console.log')));
});
