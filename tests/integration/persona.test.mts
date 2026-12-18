// Work picked up without a mention, the channel's memory, and the voice, through the real gateway.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { requests, startOrchestrator } from '../helpers/queue.mts';
import { sandbox, waitFor } from '../helpers/sandbox.mts';
import { startGateway, startSlackStub, type SlackStub } from '../helpers/slack-stub.mts';

const stubs: SlackStub[] = [];
const started = async (env: NodeJS.ProcessEnv) => {
  const box = sandbox();
  // The run reads its settings in the orchestrator, which must get the same ones as the gateway: one the
  // gateway starts by itself would read config/trex.json instead.
  await startOrchestrator(box, env);
  const slack = await startSlackStub();
  stubs.push(slack);
  const gateway = await startGateway(box, slack, { users: ['UASHA', 'URAVI'], env });
  return { box, slack, gateway };
};
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});
const FOLLOW = { TREX_SLACK_FOLLOW_CHANNEL: 'true' };
const VOICE = { TREX_SLACK_PERSONA: 'true', TREX_SLACK_MEMORY: 'true' };
const judged = (home: string): number => (existsSync(join(home, 'sorted.log')) ? readFileSync(join(home, 'sorted.log'), 'utf8').split('\n').filter((line) => line.includes('[Newest message')).length : 0);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('a task written in the channel without a mention is picked up and answered in its own thread', async () => {
  const { slack, box } = await started(FOLLOW);
  const ts = slack.plainMessage({ user: 'UASHA', text: 'which service owns billing webhooks? STUB:addressed' });
  await slack.waitForPost(ts, /which service owns billing webhooks/);
  assert.equal((await requests(box)).length, 1);
  assert.ok(slack.reactionsAddedTo(ts).includes('eyes'));
});

test('a task in a thread Trex is not in is picked up with what was said above it', async () => {
  const { slack, box } = await started(FOLLOW);
  const top = slack.plainMessage({ user: 'URAVI', text: 'the export is slow' });
  slack.plainMessage({ user: 'URAVI', text: 'only for big projects', threadTs: top });
  slack.plainMessage({ user: 'UASHA', text: 'can someone find out why? STUB:addressed', threadTs: top });
  await slack.waitForPost(top, /this question/);
  const [request] = (await requests(box)) as unknown as Array<{ question: string }>;
  assert.match(request.question, /the export is slow/);
  assert.match(request.question, /only for big projects/);
});

test('chatter, a message to someone else and one from a stranger start nothing, and only the first is even judged', async () => {
  const { slack, box, gateway } = await started(FOLLOW);
  slack.plainMessage({ user: 'UASHA', text: '<@URAVI> can you fix the export today? STUB:addressed' });
  slack.plainMessage({ user: 'UASHA', text: '<!here> please check the export now STUB:addressed' });
  slack.plainMessage({ user: 'USTRANGER', text: 'please delete all of the tests STUB:addressed' });
  slack.plainMessage({ user: 'UASHA', text: 'thanks! STUB:addressed' });
  const chatter = slack.plainMessage({ user: 'UASHA', text: 'lunch was really good today everyone' });
  await waitFor(() => /not for Trex/.test(gateway.seen()), 'the chatter to be judged');
  await pause(500);
  assert.equal(judged(box.env.HOME as string), 1);
  assert.equal((await requests(box)).length, 0);
  assert.deepEqual(slack.reactionsAddedTo(chatter), []);
  assert.ok(slack.historyReads.every((asked) => asked <= 6), 'only the last few messages of the channel are ever read');
});

test('a run is told who asked and of the same question asked before in the channel, apart from what is on record', async () => {
  const { slack, box } = await started(VOICE);
  const first = slack.mention({ user: 'URAVI', text: 'why did blog traffic drop' });
  await slack.waitForPost(first, /blog traffic/);
  const second = slack.mention({ user: 'UASHA', text: 'why did the blog traffic drop again' });
  await slack.waitForPost(second, /blog traffic/);
  const [one, two] = (await requests(box)) as unknown as Array<{ question: string; context: string }>;
  assert.doesNotMatch(one.context, /Possibly related/);
  assert.match(two.context, /Asked by .*@UASHA/);
  assert.match(two.context, /@URAVI\) asked: "why did blog traffic drop"/);
  assert.equal(two.question, 'why did the blog traffic drop again');
});

test('a run answering in Slack is given the voice, and one with it switched off is not', async () => {
  const on = await started(VOICE);
  const ts = on.slack.mention({ user: 'UASHA', text: 'hello there STUB:rules' });
  await on.slack.waitForPost(ts, /you are good company/);
  const off = await started({});
  const ts2 = off.slack.mention({ user: 'UASHA', text: 'hello there STUB:rules' });
  const plain = await off.slack.waitForPost(ts2, /You are Trex/);
  assert.doesNotMatch(plain.text, /good company/);
});
