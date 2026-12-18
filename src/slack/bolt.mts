// Bolt in Socket Mode: outbound only, so no port on this machine is opened to the internet.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join as joinPath } from 'node:path';
import bolt from '@slack/bolt';
import { CredentialError } from '../credentials/provider.mts';
import { PATHS, type Config } from '../core/config.mts';
import { isProcessAlive, processStartTime } from '../core/threads.mts';
import { ensureOrchestrator } from '../orchestrator/client.mts';
import { openStore } from '../store/mongo.mts';
import { StoreUnavailableError } from '../store/types.mts';
import { readUsers, slackCredentialsFromFile, UsersFileError } from './access.mts';
import { createGateway, SlackAccessLost, TOKEN_REFUSED, type SlackPort } from './gateway.mts';

const { App, LogLevel } = bolt;
const LEASE = 'slack-gateway';
const TICK_MS = 250;
const CHECK_ORCHESTRATOR_MS = 2_000;
const SLACK_CALL_TIMEOUT_MS = 10_000;
// Uploads use their own client so the short timeout of every other call does not cut large files off.
const SLACK_UPLOAD_TIMEOUT_MS = 120_000;
const UPLOAD_CHECKS = 5;
const UPLOAD_CHECK_MS = Number(process.env.TREX_SLACK_UPLOAD_CHECK_MS ?? 1500);
const APOLOGY_EVERY_MS = 60_000;
// Channels made while the gateway was away are joined by this check.
const REJOIN_EVERY_MS = 6 * 60 * 60_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
function readRemoved(file: string): string[] {
  try {
    const kept: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}
const log = (text: string) => console.error(`${new Date().toISOString()} [slack] ${text}`);

// Slack reports "already like that" as an error, which for a reaction is the wanted outcome.
const ignoring = (code: string) => (err: Error) => {
  if (!err.message.includes(code)) throw err;
};

// Exit codes: 0 done or not needed, 2 bad setup, 3 credential refused, 75 restart (database away or lease lost).
export const LOST_ROLE = 75;
// Slack unreachable at start (no network yet, laptop just woke): transient, so restart.
export const SLACK_AWAY = 76;
export async function runSlackGateway(config: Config): Promise<number> {
  let credentials;
  try {
    credentials = slackCredentialsFromFile(config.slack.credentialFile);
    readUsers(config.slack.usersFile);
  } catch (err) {
    console.error(`[error] ${(err as Error).message}`);
    return err instanceof CredentialError ? 3 : 2;
  }
  if (config.slack.allowedChannels.length === 0) log('no channel is allowed yet: every mention will be refused (set slack.allowedChannels)');

  // A missing database exits as LOST_ROLE so the supervisor restarts rather than treating it as bad setup.
  let store;
  try {
    store = await openStore(config);
    await store.prepare();
  } catch (err) {
    if (!(err instanceof StoreUnavailableError)) throw err;
    console.error(`[error] ${err.message.split('\n')[0]}`);
    return LOST_ROLE;
  }
  const owner = `${process.pid}-${Date.now()}`;
  const lease = { owner, pid: process.pid, pidStartedAt: processStartTime(process.pid) };
  const holdSlack = () => store.acquireLease(lease, config.orchestrator.leaseSec, LEASE);
  if (!(await holdSlack())) {
    // Two gateways would each post every status and every answer.
    const holder = await store.currentLease(LEASE);
    const holderDied = holder !== undefined && !isProcessAlive(holder.pid, holder.pidStartedAt);
    if (holderDied) await store.releaseLease(holder.owner, LEASE);
    if (!holderDied || !(await holdSlack())) {
      log('another Slack gateway is already running; this one is not needed');
      await store.close();
      return 0;
    }
  }

  const address = config.slack.apiUrl ? { slackApiUrl: config.slack.apiUrl } : {};
  const app = new App({
    token: credentials.botToken,
    appToken: credentials.appToken,
    socketMode: true,
    logLevel: LogLevel.WARN,
    // Bolt's default retries can stall every answer for half an hour; fail fast and let the gateway retry.
    clientOptions: {
      ...address,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      timeout: SLACK_CALL_TIMEOUT_MS,
    },
    // The socket keeps Bolt's retries, or one failed reconnect would leave the gateway running but deaf.
    installerOptions: { clientOptions: { ...address } },
    // Checks the token in app.init() below, where a failure is handled, instead of crashing at construction.
    deferInitialization: true,
  });
  const uploads = new bolt.webApi.WebClient(credentials.botToken, { ...address, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: SLACK_UPLOAD_TIMEOUT_MS });
  // File URLs come from events, so the bot token is only ever sent to Slack's file host (or a test stand-in).
  const fileHosts = new Set(['files.slack.com', ...(config.slack.apiUrl ? [new URL(config.slack.apiUrl).host] : [])]);
  // Cached for an hour; failed lookups are not cached.
  type Person = { team_id?: string; deleted?: boolean; is_bot?: boolean; is_app_user?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; is_stranger?: boolean; real_name?: string; profile?: { display_name?: string } };
  const people = new Map<string, { found: Person; at: number }>();
  const person = async (user: string): Promise<Person> => {
    const known = people.get(user);
    if (known && Date.now() - known.at < 60 * 60_000) return known.found;
    const found = ((await app.client.users.info({ user })).user ?? {}) as Person;
    people.set(user, { found, at: Date.now() });
    return found;
  };
  let team: string | undefined;
  const ownTeam = async (): Promise<string | undefined> => (team ??= (await app.client.auth.test()).team_id);
  const port: SlackPort = {
    async download(url, maxBytes) {
      let where: URL;
      try {
        where = new URL(url);
      } catch {
        throw new Error('Slack gave an address that is not one');
      }
      // Plain http is allowed only for a test stand-in.
      const standIn = config.slack.apiUrl ? new URL(config.slack.apiUrl).host : undefined;
      if (!fileHosts.has(where.host) || (where.protocol !== 'https:' && where.host !== standIn)) throw new Error('Slack gave an address outside its own file host');
      const response = await fetch(where, { headers: { authorization: `Bearer ${credentials.botToken}` }, redirect: 'error', signal: AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS) });
      if (!response.ok || !response.body) throw new Error(`Slack answered ${response.status}${response.status === 403 ? ' (the app may lack the files:read permission)' : ''}`);
      // Slack answers a refused download with its sign-in page rather than an error status.
      if ((response.headers.get('content-type') ?? '').startsWith('text/html')) throw new Error('Slack sent a page instead of the file (the app may lack the files:read permission)');
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.length;
        if (size > maxBytes) throw new Error(`larger than ${maxBytes / (1024 * 1024)} MB`);
        parts.push(part);
      }
      return Buffer.concat(parts);
    },
    async threadMessages({ channel, threadTs, latest }) {
      const messages: Array<{ ts: string; user?: string; botId?: string; subtype?: string; text: string }> = [];
      let cursor: string | undefined;
      do {
        const page = await app.client.conversations.replies({ channel, ts: threadTs, latest, inclusive: true, limit: 200, cursor });
        for (const message of page.messages ?? []) {
          if (message.ts) messages.push({ ts: message.ts, user: message.user, botId: message.bot_id, subtype: (message as { subtype?: string }).subtype, text: message.text ?? '' });
        }
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor && messages.length < 2000);
      return messages;
    },
    async channelMessages({ channel, latest, limit }) {
      const page = await app.client.conversations.history({ channel, latest, inclusive: true, limit });
      return (page.messages ?? [])
        .filter((message) => message.ts)
        .map((message) => ({ ts: message.ts as string, user: message.user, botId: message.bot_id, subtype: message.subtype, text: message.text ?? '' }))
        .reverse();
    },
    async nameOf(user) {
      const found = await person(user);
      return found.profile?.display_name || found.real_name || undefined;
    },
    async isMember(user) {
      const found = await person(user);
      // A person of another organisation in a shared channel carries that organisation's team.
      const ours = found.team_id !== undefined && found.team_id === (await ownTeam());
      return ours && !found.deleted && !found.is_bot && !found.is_app_user && !found.is_restricted && !found.is_ultra_restricted && !found.is_stranger;
    },
    async update({ channel, ts, text }) {
      await app.client.chat.update({ channel, ts, text });
    },
    async post({ channel, threadTs, text, stamp }) {
      const sent = await app.client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        // Kept alongside blocks because notifications show `text`; `expand` stops "Show more" folding.
        text,
        blocks: stamp
          ? [
              { type: 'section', text: { type: 'mrkdwn', text }, expand: true },
              { type: 'context', elements: [{ type: 'mrkdwn', text: stamp }] },
            ]
          : undefined,
        unfurl_links: false,
        unfurl_media: false,
      });
      if (!sent.ts) throw new Error('Slack accepted the message but returned no id for it');
      return sent.ts;
    },
    async react({ channel, ts, name }) {
      await app.client.reactions.add({ channel, timestamp: ts, name }).catch(ignoring('already_reacted'));
    },
    async unreact({ channel, ts, name }) {
      await app.client.reactions.remove({ channel, timestamp: ts, name }).catch(ignoring('no_reaction'));
    },
    // One at a time, each verified as shared in this channel: Slack can accept an upload and share it nowhere.
    async upload({ channel, threadTs, files }) {
      for (const { path, name } of files) {
        const sent = await uploads.files.uploadV2({ channel_id: channel, thread_ts: threadTs, file: path, filename: name });
        const ids = ((sent as { files?: Array<{ files?: Array<{ id?: string }>; id?: string }> }).files ?? []).flatMap((group) => (group.files ? group.files.map((file) => file.id) : [group.id])).filter((id): id is string => typeof id === 'string');
        if (ids.length === 0) throw new Error(`file_not_shared: Slack took ${name} and gave no file back`);
        for (const id of ids) {
          let there = false;
          // Slack shares a file a moment after accepting it.
          for (let asked = 0; asked < UPLOAD_CHECKS && !there; asked += 1) {
            if (asked > 0) await new Promise((wait) => setTimeout(wait, UPLOAD_CHECK_MS));
            const info = await app.client.files.info({ file: id });
            const shares = (info.file as { shares?: { public?: Record<string, unknown>; private?: Record<string, unknown> } } | undefined)?.shares;
            there = Boolean(shares?.public?.[channel] ?? shares?.private?.[channel]);
          }
          if (!there) throw new Error(`file_not_shared: Slack took ${name} and did not put it in the thread`);
        }
      }
    },
  };
  const gateway = createGateway(config, store, port);

  // Slack lets an app join about fifty channels a minute.
  const JOIN_EVERY_MS = Number(process.env.TREX_SLACK_JOIN_EVERY_MS ?? 1_500);
  let joinRefused = false;
  // Channels whose people removed Trex: kept on disk so a restart, or the six-hourly check, never brings it back.
  // An invitation (/invite @trex) takes a channel off the list again.
  const removedFile = joinPath(PATHS.state, 'slack-removed-channels.json');
  const removed = new Set<string>(readRemoved(removedFile));
  const keepRemoved = (): void => {
    mkdirSync(dirname(removedFile), { recursive: true });
    writeFileSync(`${removedFile}.tmp`, JSON.stringify([...removed]));
    renameSync(`${removedFile}.tmp`, removedFile);
  };
  const mayJoin = (channel: string): boolean => !removed.has(channel) && !config.slack.neverJoin.includes(channel);
  async function join(channel: string, why: string): Promise<void> {
    if (joinRefused || !mayJoin(channel)) return;
    try {
      await app.client.conversations.join({ channel });
      log(`joined ${channel}: ${why}`);
    } catch (err) {
      const message = (err as Error).message;
      if (/missing_scope|not_allowed_token_type/.test(message)) {
        joinRefused = true;
        log('cannot join channels: the app lacks channels:read or channels:join. Add them from docs/slack-app-manifest.yaml and reinstall the app');
      } else log(`could not join ${channel}: ${message}`);
    }
  }
  // Every public channel Trex is not in yet, except archived ones and ones shared with another organisation.
  async function joinEveryChannel(): Promise<void> {
    if (!config.slack.joinChannels || joinRefused) return;
    const missing: string[] = [];
    try {
      let cursor: string | undefined;
      do {
        const page = await app.client.conversations.list({ types: 'public_channel', exclude_archived: true, limit: 200, cursor });
        for (const channel of page.channels ?? []) if (channel.id && !channel.is_member && !channel.is_archived && !channel.is_ext_shared && !channel.is_pending_ext_shared && mayJoin(channel.id)) missing.push(channel.id);
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor);
    } catch (err) {
      const message = (err as Error).message;
      if (/missing_scope|not_allowed_token_type/.test(message)) {
        joinRefused = true;
        log('cannot list channels to join: the app lacks channels:read. Add it from docs/slack-app-manifest.yaml and reinstall the app');
      } else log(`could not list the channels to join, will try again later: ${message}`);
      return;
    }
    for (const [n, channel] of missing.entries()) {
      if (draining) return;
      if (n > 0) await sleep(JOIN_EVERY_MS);
      await join(channel, 'every public channel is open to Trex');
    }
  }
  const apologisedAt = new Map<string, number>();

  type RawFile = { id?: string; name?: string; mimetype?: string; size?: number; url_private_download?: string; url_private?: string };
  const filesOf = (files: RawFile[] | undefined) => (files ?? []).filter((file) => file.id).map((file) => ({ id: String(file.id), name: String(file.name ?? 'file'), mimetype: file.mimetype, size: file.size, url: file.url_private_download ?? file.url_private }));

  // Slack marks each event from a channel shared with another organisation, so a channel shared later is seen at once.
  const sharedOf = (body: unknown): boolean => (body as { is_ext_shared_channel?: boolean }).is_ext_shared_channel === true;
  app.event('app_mention', async ({ event, context, body }) => {
    const raw = event as { bot_id?: string; subtype?: string; edited?: unknown; files?: RawFile[] };
    // Skips bots and edits; a message with files arrives as subtype "file_share" and is still a mention.
    if (raw.bot_id || (raw.subtype && raw.subtype !== 'file_share') || raw.edited) return;
    if (!event.user) return;
    try {
      await gateway.onMention({
        channel: event.channel,
        user: event.user,
        text: event.text,
        ts: event.ts,
        threadTs: event.thread_ts,
        botUserId: context.botUserId ?? '',
        files: filesOf(raw.files),
        shared: sharedOf(body),
      });
    } catch (err) {
      // Slack already got its ack and will not resend, so the thread is told (at most once a minute per channel).
      log(`could not take a mention from ${event.user} in ${event.channel}: ${(err as Error).message}`);
      const allowedHere = config.slack.allowedChannels.includes(event.channel) || (config.slack.allowedChannels.includes('*') && !sharedOf(body));
      if (!allowedHere || Date.now() - (apologisedAt.get(event.channel) ?? 0) < APOLOGY_EVERY_MS) return;
      apologisedAt.set(event.channel, Date.now());
      await port
        .post({
          channel: event.channel,
          threadTs: event.thread_ts ?? event.ts,
          text:
            err instanceof UsersFileError
              ? 'My list of who may use me has a mistake in it, so I cannot let anyone in right now. An admin needs to fix it.'
              : 'Something went wrong taking that request. Please ask again.',
        })
        .catch(() => undefined);
    }
  });
  // Replies in threads, and with slack.followChannel the channel's own messages, needing the message.channels and message.groups events. One that mentions Trex is
  // left to app_mention above (Slack sends both); the gateway decides whether any other is meant for Trex.
  if (config.slack.followThreads || config.slack.followChannel) {
    app.event('message', async ({ event, context, body }) => {
      const raw = event as { user?: string; text?: string; ts: string; thread_ts?: string; channel: string; bot_id?: string; subtype?: string; edited?: unknown; files?: RawFile[] };
      if (raw.bot_id || raw.edited || (raw.subtype && raw.subtype !== 'file_share' && raw.subtype !== 'thread_broadcast')) return;
      if (!raw.user || (!config.slack.followChannel && (!raw.thread_ts || raw.thread_ts === raw.ts))) return;
      const botUserId = context.botUserId ?? '';
      if (!botUserId || raw.user === botUserId || (raw.text ?? '').includes(`<@${botUserId}`)) return;
      try {
        await gateway.onThreadMessage({ channel: raw.channel, user: raw.user, text: raw.text ?? '', ts: raw.ts, threadTs: raw.thread_ts, botUserId, files: filesOf(raw.files), shared: sharedOf(body) });
      } catch (err) {
        // Silent in Slack: nobody asked Trex anything that it knows of.
        log(`could not judge a reply from ${raw.user} in ${raw.channel}: ${(err as Error).message}`);
      }
    });
  }
  // Every public channel, as it is made. Needs the channel_created event and the channels:join permission.
  if (config.slack.joinChannels) {
    app.event('channel_created', async ({ event }) => {
      const made = (event as { channel?: { id?: string } }).channel;
      if (made?.id) await join(made.id, 'it was just made');
    });
    // Sent to Trex when it is removed from a channel.
    app.event('channel_left', async ({ event }) => {
      const { channel } = event as { channel?: string };
      if (!channel || removed.has(channel)) return;
      removed.add(channel);
      keepRemoved();
      log(`removed from ${channel}: it will not join it again unless invited`);
    });
    app.event('member_joined_channel', async ({ event, context }) => {
      const { user, channel } = event as { user?: string; channel?: string };
      if (!channel || user !== context.botUserId || !removed.delete(channel)) return;
      keepRemoved();
      log(`invited back to ${channel}`);
    });
  }
  app.error(async (err) => log(`Slack error: ${err.message}`));

  let draining = false;
  const drain = () => {
    draining = true;
  };
  process.on('SIGTERM', drain);
  process.on('SIGINT', drain);

  // Renewed on its own timer so slow calls cannot let the lease lapse and a second gateway post answers twice.
  let refused = false;
  let renewedAt = Date.now();
  const inCharge = () => !refused && Date.now() - renewedAt < config.orchestrator.leaseSec * 1000;
  const renewal = setInterval(() => {
    holdSlack().then(
      (held) => {
        if (held) renewedAt = Date.now();
        else refused = true;
      },
      () => undefined,
    );
  }, (config.orchestrator.leaseSec * 1000) / 3);

  try {
    await app.init();
    await app.start();
  } catch (err) {
    const message = (err as Error).message.split('\n')[0];
    // Errors that waiting will not cure.
    const said = `${message} ${JSON.stringify((err as { data?: unknown }).data ?? '')}`;
    const refused = TOKEN_REFUSED.test(said) || /user_removed_from_team|team_disabled|not_allowed_token_type/.test(said);
    console.error(refused ? `[error] Slack refused the app's token: ${message}` : `${new Date().toISOString()} [slack] Slack could not be reached: ${message}`);
    clearInterval(renewal);
    await app.stop().catch(() => undefined);
    await store.releaseLease(owner, LEASE).catch(() => undefined);
    await store.close().catch(() => undefined);
    return refused ? 3 : SLACK_AWAY;
  }
  log(`connected (pid ${process.pid}); answering in ${config.slack.allowedChannels.includes('*') ? 'every channel it is in, except ones shared with another organisation' : `${config.slack.allowedChannels.length} channel(s)`}`);
  void joinEveryChannel();
  const rejoining = setInterval(() => void joinEveryChannel(), REJOIN_EVERY_MS);

  let orchestratorCheckedAt = 0;
  let exitCode = 0;
  while (!draining) {
    try {
      if (!inCharge()) {
        log('no longer sure of holding the Slack role; stopping so that answers are not posted twice');
        exitCode = LOST_ROLE;
        break;
      }
      const { waiting } = await gateway.deliverOnce(() => inCharge() && !draining);
      if (waiting > 0 && Date.now() - orchestratorCheckedAt > CHECK_ORCHESTRATOR_MS) {
        orchestratorCheckedAt = Date.now();
        await ensureOrchestrator(config, store);
      }
    } catch (err) {
      if (err instanceof SlackAccessLost) {
        log(`Slack no longer accepts this app's token (${err.message}); stopping. Pending answers are kept`);
        exitCode = 3;
        break;
      }
      log(`round failed, will retry: ${(err as Error).message}`);
    }
    await sleep(TICK_MS);
  }

  clearInterval(renewal);
  clearInterval(rejoining);
  await app.stop().catch(() => undefined);
  // Errors ignored: with the database away the lease lapses by itself.
  await store.releaseLease(owner, LEASE).catch(() => undefined);
  await store.close().catch(() => undefined);
  log('stopped');
  return exitCode;
}
