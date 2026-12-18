// Trex open to the whole workspace: any channel it is in, any full member, never guests or other organisations.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { requests, waitForRequests } from '../helpers/queue.mts';
import { sandbox, waitFor } from '../helpers/sandbox.mts';
import { startGateway, startSlackStub } from '../helpers/slack-stub.mts';

const ELSEWHERE = 'C0ANYWHERE';
const EVERYWHERE = { TREX_SLACK_CHANNELS: '*,C0ALLOWED', TREX_SLACK_ANY_MEMBER: 'true', TREX_SLACK_FOLLOW_CHANNEL: 'true' };

test('any member may ask in any channel; guests, other organisations and shared channels are refused', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  slack.describe('UGUEST', { is_restricted: true });
  slack.describe('UOUTSIDE', { team_id: 'T2' });
  await startGateway(box, slack, { env: EVERYWHERE });

  const asked = slack.mention({ user: 'UNEW', text: 'what does billing do?', channel: ELSEWHERE });
  await waitForRequests(box, (all) => all.length === 1, 'the member to be taken');
  assert.equal(((await requests(box))[0] as unknown as { actor: string }).actor, 'slack:UNEW');
  assert.ok(slack.reactionsAddedTo(asked).length > 0);

  const guest = slack.mention({ user: 'UGUEST', text: 'what does billing do?', channel: ELSEWHERE });
  await slack.waitForPost(guest, /only for members of this workspace/);
  const outside = slack.mention({ user: 'UOUTSIDE', text: 'what does billing do?', channel: 'C0OTHER' });
  await slack.waitForPost(outside, /only for members of this workspace/);
  const shared = slack.mention({ user: 'UNEW', text: 'what does billing do?', channel: 'C0SHARED', shared: true });
  await slack.waitForPost(shared, /shared with other organisations/);
  assert.equal((await requests(box)).length, 1, 'nothing else was queued');
});

test('outside its own threads, Trex judges messages without a mention only in channels named in the settings', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  const gateway = await startGateway(box, slack, { env: { ...EVERYWHERE, TREX_SLACK_FOLLOW_MODEL: 'no-such-model-in-tests' } });
  slack.plainMessage({ user: 'UASHA', text: 'can someone check why the nightly export keeps failing for big projects', channel: ELSEWHERE });
  slack.plainMessage({ user: 'UASHA', text: 'can someone check why the nightly export keeps failing for big projects' });
  await waitFor(() => /without a mention/.test(gateway.seen()), 'the named channel\'s message to be judged');
  assert.equal(gateway.seen().match(/without a mention/g)?.length, 1, gateway.seen());
  assert.doesNotMatch(gateway.seen(), new RegExp(`without a mention[^\\n]*${ELSEWHERE}`));
});

test('Trex joins every public channel it is not in, and each new one, but no shared or archived one', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  slack.publicChannels.push({ id: 'C0NEW1' }, { id: 'C0IN', is_member: true }, { id: 'C0EXT', is_ext_shared: true }, { id: 'C0OLD', is_archived: true }, { id: 'C0NEW2' });
  await startGateway(box, slack, { env: { ...EVERYWHERE, TREX_SLACK_JOIN_CHANNELS: 'true', TREX_SLACK_JOIN_EVERY_MS: '10' } });
  await waitFor(() => slack.joined.length === 2, 'the two channels to be joined');
  slack.channelCreated('C0MADE');
  await waitFor(() => slack.joined.includes('C0MADE'), 'the new channel to be joined');
  assert.deepEqual(slack.joined, ['C0NEW1', 'C0NEW2', 'C0MADE']);
});

test('with every member let in, someone the users file names without the developer role is still refused, and told to ask an admin', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  await startGateway(box, slack, { env: EVERYWHERE });
  // Read on every request, so it applies at once.
  writeFileSync(join(box.data, '..', 'users.json'), JSON.stringify({ users: { UVIEW: { roles: ['viewer'] }, UOFF: { roles: ['developer'], active: false } } }));
  for (const user of ['UVIEW', 'UOFF']) {
    const ts = slack.mention({ user, text: 'what does billing do?', channel: ELSEWHERE });
    await slack.waitForPost(ts, /you are not set up to use Trex\. Ask an admin to add you/);
  }
  const member = slack.mention({ user: 'UNEW', text: 'what does billing do?', channel: ELSEWHERE });
  await waitForRequests(box, (all) => all.length === 1, 'the member who is not named to be taken');
  assert.deepEqual(slack.inThread(member).filter((post) => /not set up|only for members/.test(post.text)), []);
});

test('a channel that removed Trex, or one listed never to join, is not joined again until Trex is invited back', async () => {
  const box = sandbox();
  const slack = await startSlackStub();
  slack.publicChannels.push({ id: 'C0KICKED' }, { id: 'C0NEVER' }, { id: 'C0OPEN' });
  const env = { ...EVERYWHERE, TREX_SLACK_JOIN_CHANNELS: 'true', TREX_SLACK_JOIN_EVERY_MS: '10' };
  const first = await startGateway(box, slack, { env: { ...env, TREX_SLACK_NEVER_JOIN: 'C0NEVER' } });
  await waitFor(() => slack.joined.includes('C0OPEN') && slack.joined.includes('C0KICKED'), 'the first joins');
  assert.ok(!slack.joined.includes('C0NEVER'));
  slack.botLeft('C0KICKED');
  await waitFor(() => /removed from C0KICKED/.test(first.seen()), 'the removal to be kept');
  first.child.kill('SIGTERM');
  await first.done;

  slack.joined.length = 0;
  const second = await startGateway(box, slack, { env });
  await waitFor(() => slack.joined.includes('C0OPEN'), 'the joins after a restart');
  assert.ok(!slack.joined.includes('C0KICKED'), 'a channel that removed Trex is left alone');
  slack.botInvited('C0KICKED');
  await waitFor(() => /invited back to C0KICKED/.test(second.seen()), 'the invitation to clear the removal');
});
