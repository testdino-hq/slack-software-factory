// Slack text handling: isolated logic.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunk, questionFrom, toSlackText } from '../../src/slack/text.mts';

test('the question is what the person typed: no mention, no Slack escaping, links as plain addresses', () => {
  assert.equal(
    questionFrom('<@UBOT> is a &lt; b &amp;&amp; c &gt; d? see <https://example.com/x|the doc> and <https://example.com/y>', 'UBOT'),
    'is a < b && c > d? see https://example.com/x and https://example.com/y',
  );
  assert.equal(questionFrom('<@UBOT>', 'UBOT'), '', 'a bare mention is an empty question');
  assert.equal(questionFrom('<@UBOT> ask <@UOTHER> too', 'UBOT'), 'ask <@UOTHER> too', "someone else's mention is kept");
});

test('headings, bold, links and code are turned into Slack formatting', () => {
  const answer = ['## Result', 'The **billing** service, see [the route](https://example.com/r) & `a.ts`.', '```ts', 'const x = **c**;', '```'].join('\n');
  assert.equal(
    toSlackText(answer),
    ['*Result*', 'The *billing* service, see <https://example.com/r|the route> &amp; `a.ts`.', '```', 'const x = **c**;', '```'].join('\n'),
  );
});

test('bold that runs across a code span is still bold, not left as raw asterisks', () => {
  assert.equal(
    toSlackText('**The critical part is the pipeline in `services/ingestion/go/batch.go`.** It decides.'),
    '*The critical part is the pipeline in `services/ingestion/go/batch.go`.* It decides.',
  );
  assert.equal(toSlackText('**How `ProcessBatch` works** (`batch.go:120`):'), '*How `ProcessBatch` works* (`batch.go:120`):');
});

test('list items become bullets, keeping their indentation, and numbered items are left alone', () => {
  assert.equal(toSlackText(['- first', '  - nested', '* starred', '1. numbered'].join('\n')), ['• first', '  • nested', '• starred', '1. numbered'].join('\n'));
});

test('single-asterisk emphasis becomes italic, since a single asterisk means bold in Slack', () => {
  assert.equal(toSlackText('this is *important* and **vital**, 2 * 3 * 4 stays'), 'this is _important_ and *vital*, 2 * 3 * 4 stays');
});

test('text that would read as a mention or a broadcast in Slack is neutralised, inside code too', () => {
  assert.equal(toSlackText('ping <!channel> and <@U123>'), 'ping &lt;!channel&gt; and &lt;@U123&gt;');
  assert.equal(toSlackText('run `notify <!channel>` now'), 'run `notify &lt;!channel&gt;` now');
  assert.equal(toSlackText(['```', 'if (a < b && c > d) ping("<!here>")', '```'].join('\n')), ['```', 'if (a &lt; b &amp;&amp; c &gt; d) ping("&lt;!here&gt;")', '```'].join('\n'));
});

test('a long answer is split at line ends into parts that all fit, losing nothing', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(40)}`);
  const parts = chunk(lines.join('\n'), 500);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 500));
  assert.equal(parts.join('\n'), lines.join('\n'));
});

test('a code block cut by a split is closed in one part and reopened in the next', () => {
  const code = ['```', ...Array.from({ length: 30 }, (_, i) => `code line ${i} ${'y'.repeat(30)}`), '```'].join('\n');
  const parts = chunk(code, 400);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.equal((part.match(/```/g) ?? []).length % 2, 0, `every part must have balanced code fences:\n${part}`);
});

test('a single line longer than a message is still delivered whole, across parts', () => {
  const parts = chunk('z'.repeat(1000), 300);
  assert.ok(parts.every((p) => p.length <= 300));
  assert.equal(parts.join(''), 'z'.repeat(1000));
});

test('a stray control character in an answer cannot hang or garble the conversion', () => {
  assert.equal(toSlackText('lone \u0000 nul and \u0001 too'), 'lone  nul and  too');
  assert.equal(toSlackText('\u00007\u0000'), '7', 'a look-alike of an internal marker is plain text');
});

test('a link whose address carries Slack markup is not made into a link, so it cannot ping anyone', () => {
  const out = toSlackText('[x](https://a>|<!channel>) and [y](https://b.example/?q=1&r=2)');
  assert.doesNotMatch(out, /<!channel>/);
  assert.match(out, /<https:\/\/b\.example\/\?q=1&amp;r=2\|y>/, 'an ordinary link still works, with & escaped');
  // A code span inside an address could smuggle in the separator Slack splits a link on.
  assert.doesNotMatch(toSlackText('[click](https://x/`a|other-label`)'), /^<https/);
});

test('a table becomes rows a person can read in Slack, which has no tables', () => {
  const table = [
    'What each place says',
    '',
    '| Place | Free | Pro |',
    '|---|---|---|',
    '| Docs pricing (`docs/pricing.mdx:81`) | 7 d | 90 d |',
    '| Billing plan files | **14** | **60** |',
    '| Not set anywhere | | n/a |',
    '',
    'After the table.',
  ].join('\n');
  assert.equal(
    toSlackText(table),
    [
      'What each place says',
      '',
      '• *Docs pricing (`docs/pricing.mdx:81`)*',
      '    Free: 7 d · Pro: 90 d',
      '• *Billing plan files*',
      '    Free: *14* · Pro: *60*',
      '• *Not set anywhere*',
      '    Pro: n/a',
      '',
      'After the table.',
    ].join('\n'),
  );
});

test('bars that are not a table are left as typed: inside code, in a code span within a cell, or on a line by themselves', () => {
  // A bar inside a code span belongs to its cell, and one written with a backslash is a bar, not a divider.
  assert.equal(toSlackText('| Command | Means |\n|---|---|\n| `a | b` | pipe a into b |\n| x \\| y | either |'), '• *`a | b`*\n    Means: pipe a into b\n• *x | y*\n    Means: either');
  const fenced = '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```';
  assert.equal(toSlackText(fenced), fenced);
  assert.equal(toSlackText('use | to pipe, and || for or'), 'use | to pipe, and || for or');
  assert.equal(toSlackText('| not a table, just a line in bars |'), '| not a table, just a line in bars |');
});
