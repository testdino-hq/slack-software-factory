// An answer is checked in its own conversation before it is sent; a failed check keeps the first answer.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { trex, trexBackground, sandbox, type Sandbox } from '../helpers/sandbox.mts';

const checksAsked = (box: Sandbox): string[] => {
  const file = join(box.env.HOME as string, 'checked.log');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).asked) : [];
};

test('a question is answered, checked in the same conversation, and the checked answer is what is sent, counted in full', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'which service owns billing']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^checked: asked 1 time\(s\)/m, 'the answer sent is the one written after the check');
  assert.equal(checksAsked(box).length, 1, 'checked once');
  // The cost is the last result's total; the turns of both are added up.
  assert.match(run.err, /\[result\] succeeded .* turns=5 cost_usd=0\.004 /);
  const thread = run.err.match(/thread=([0-9a-f]{8})/)?.[1] as string;
  const again = trex(box, ['ask', '--thread', thread, 'and invoices?']);
  assert.equal(again.code, 0, again.err);
  assert.equal(checksAsked(box).length, 2);
  // The follow-up's orchestrator reaches only what this test set: no real Jira or team tool servers.
  assert.doesNotMatch(again.err, /tools=\S*(mcp__posthog|get_ticket)/);
});

test('a check that fails, comes back empty or is cut off gives the first answer, not a failure', async () => {
  const box = sandbox();
  for (const how of ['STUB:check-error', 'STUB:check-empty', 'STUB:check-short']) {
    const run = trex(box, ['run', `which service owns billing ${how}`]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /^asked 1 time\(s\)/m, `${how}: the first answer is sent`);
    assert.doesNotMatch(run.out, /^checked:/m);
    assert.match(run.err, /\[check\] the check did not come to a whole answer .*; the first answer is given/);
    assert.match(run.err, /\[result\] succeeded/);
  }
  // Out of time while checking: the answer already written is still given.
  const cut = await trexBackground(box, ['run', 'which service owns billing STUB:check-hang'], { TREX_TIMEOUT_SEC: '3' }).done;
  assert.equal(cut.code, 0, cut.err);
  assert.match(cut.out, /^asked 1 time\(s\)/m);
  assert.match(cut.err, /\[check\] the check did not come to a whole answer \(timed_out\); the first answer is given/);
});

test('a question that failed is not checked', () => {
  const box = sandbox();
  const failed = trex(box, ['run', 'which service owns billing STUB:auth-fail']);
  assert.notEqual(failed.code, 0);
  assert.equal(checksAsked(box).length, 0, 'nothing to check');
});

test('a question holding line separators reaches the run whole, and is checked', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'which service\u2028owns billing\u2029today']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^checked: asked 1 time\(s\); first question: which service\u2028owns billing\u2029today;/m);
});

test('stopped on request while checking, the run is stopped, not given out as answered', async () => {
  const box = sandbox();
  const running = trexBackground(box, ['run', 'which service owns billing STUB:check-hang']);
  const started = Date.now();
  while (!running.seen().includes('[check] answered') && Date.now() - started < 20_000) await new Promise((done) => setTimeout(done, 100));
  const thread = running.seen().match(/thread=([0-9a-f]{8})/)?.[1] as string;
  assert.ok(thread, running.seen());
  trex(box, ['stop', thread]);
  const run = await running.done;
  assert.match(run.out, /Stopped on request before finishing/);
  assert.doesNotMatch(run.err, /\[result\] succeeded/);
  assert.match(run.err, /\[result\] cancelled/);
});

test('only what the check puts between its markers is sent, not what it says around them', () => {
  const box = sandbox();
  // On lines of their own, on one line with it, or cut off before the closing marker.
  for (const how of ['STUB:check-marked', 'STUB:check-inline', 'STUB:check-unclosed']) {
    const run = trex(box, ['run', `which service owns billing ${how}`]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /^checked: asked 1 time\(s\)/, how);
    assert.doesNotMatch(run.out, /Here is the answer|<\/?answer>|That is all I changed|Notes first|Done\.|Checked every claim/, how);
  }
});

test('the check asks the run to record a new finding, when it can propose one', () => {
  const box = sandbox();
  assert.equal(trex(box, ['run', 'which service owns billing']).code, 0);
  // Before the answer is written again: a tool call after it would leave the answer out of the last words.
  assert.match(checksAsked(box)[0], /propose_knowledge[\s\S]*write the whole answer again/);
  // With nowhere to keep it, it is not asked to.
  const none = sandbox({ TREX_MONGO_URL: 'mongodb://127.0.0.1:1' });
  assert.equal(trex(none, ['run', 'which service owns billing']).code, 0);
  assert.doesNotMatch(checksAsked(none)[0], /propose_knowledge/);
});

test('an answer still over the limit after its check is asked for once more, shorter, and the shorter one is sent', () => {
  const box = sandbox();
  const run = trex(box, ['run', 'which service owns billing STUB:check-long']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /\[check\] \d+ words, over the limit of \d+: asking for it shorter/);
  assert.match(run.out, /^shorter: asked 1 time\(s\)/, 'the shorter answer is what is sent');
  assert.doesNotMatch(run.out, /detail detail|Cut it down/);
  const [, trim] = checksAsked(box);
  assert.match(trim, /That answer is \d+ words; the limit is (\d+)\. Write it again within \1 words: the answer itself first/);
  // Counted in full: the first answer, the check and the shorter one.
  assert.match(run.err, /\[result\] succeeded .* turns=6 cost_usd=0\.006 /);
  // Asked for detail in so many words, the limit is longer, and the same answer is within it.
  const detailed = sandbox();
  const long = trex(detailed, ['run', 'explain in detail which service owns billing STUB:check-long']);
  assert.equal(long.code, 0, long.err);
  assert.doesNotMatch(long.err, /asking for it shorter/);
  assert.match(long.out, /^checked: /);
  // A passing "everything" or "all the" is not a request for detail.
  const limitFor = (asked: string): number => {
    const each = sandbox();
    assert.equal(trex(each, ['run', asked]).code, 0);
    return Number(checksAsked(each)[0].match(/within (\d+) words/)?.[1]);
  };
  const plain = limitFor('which service owns billing');
  for (const asked of ['explain in detail which service owns billing', 'list all the endpoints of billing', 'go into more detail on billing']) assert.ok(limitFor(asked) > plain, asked);
  for (const asked of ['is everything ok with billing?', 'what should we remove, according to all the product data?']) assert.equal(limitFor(asked), plain, asked);
});

test('a shorter answer that fails or is still too long gives the checked answer; an answer within the limit is not asked again', () => {
  for (const how of ['STUB:trim-error', 'STUB:trim-still-long']) {
    const box = sandbox();
    const run = trex(box, ['run', `which service owns billing STUB:check-long ${how}`]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /^checked: asked 1 time\(s\)/, how);
    assert.match(run.err, /\[check\] the shorter answer did not come \(.*\); the checked answer is given/, how);
  }
  const box = sandbox();
  assert.equal(trex(box, ['run', 'which service owns billing']).code, 0);
  assert.equal(checksAsked(box).length, 1, 'within the limit: checked once, nothing more');
});

test('a long block of code is not counted as words: a requested page does not set off the trim', () => {
  const box = sandbox();
  const page = `\`\`\`html\n${Array.from({ length: 120 }, (_, n) => `<p>paragraph number ${n} of the page</p>`).join('\n')}\n\`\`\``;
  const run = trex(box, ['run', `make the page STUB64:${Buffer.from(`\n${page}\n`).toString('base64')}`]);
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.err, /asking for it shorter/);
  assert.match(run.out, /_\(trex-answer-1\.html is attached\)_/);
});

test('a follow-up that cannot resume a conversation is given what was asked earlier in the thread, so "try again" means the request above', async () => {
  const { readdirSync, rmSync } = await import('node:fs');
  const box = sandbox();
  const first = trex(box, ['run', 'which service owns billing webhooks']);
  assert.equal(first.code, 0, first.err);
  const thread = first.err.match(/thread=([0-9a-f]{8})/)?.[1] as string;
  // As when the first run never got to start one: no conversation to resume.
  const projects = join(box.env.HOME as string, '.claude', 'projects');
  for (const folder of readdirSync(projects)) for (const file of readdirSync(join(projects, folder))) if (file.endsWith('.jsonl')) rmSync(join(projects, folder, file));
  const again = trex(box, ['ask', '--thread', thread, 'try again.']);
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /\[context\] a fresh session for a follow-up: given the thread's earlier request\(s\)/);
  assert.match(again.out, /Earlier in this thread you were asked the following \(you have no memory of that conversation\):\n> which service owns billing webhooks\n\nNow:\ntry again\./);
  // What the thread records is the request as it was written: a later follow-up quotes nothing twice.
  const record = JSON.parse(readFileSync(join(box.data, 'threads', `${thread}.json`), 'utf8')) as { runs: Array<{ question: string }> };
  assert.equal(record.runs.at(-1)?.question, 'try again.');
});
