// A stand-in Slack (Web API and Socket Mode) that the real Bolt library talks to over the real protocol.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { track } from './queue.mts';
import { trexBackground, waitFor, type Sandbox } from './sandbox.mts';

// A stand-in a failed test left open would hang the suite silently, so any still open is closed here.
const open = new Set<() => Promise<void>>();
after(async () => {
  for (const close of [...open]) await close();
});

export const BOT = 'UTREXBOT';
export const CHANNEL = 'C0ALLOWED';

// `stamp` is the small line of details under a message's text, when it has one.
export type Posted = { method: 'chat.postMessage'; channel: string; ts: string; threadTs?: string; text: string; stamp?: string };
export type Upload = { name: string; bytes: number; channel: string; threadTs?: string };
export type Reaction = { method: 'reactions.add' | 'reactions.remove'; ts: string; name: string };

export async function startSlackStub() {
  const calls: Posted[] = [];
  const reactions: Reaction[] = [];
  const edits: Array<{ ts: string; text: string; first?: boolean }> = []; // a message's first words, then every chat.update, in order
  let editsRefused: string | undefined;
  let statusDelayMs = 0; // how long Slack takes to answer a status post or a working edit
  let statusRefusal: string | undefined;
  let statusPostTries = 0;
  let historyRefusal: string | undefined;
  const said: Array<{ ts: string; user: string; text: string; threadTs?: string; botId?: string }> = []; // what people (and other apps) wrote
  const historyReads: number[] = []; // how many messages each read of the channel asked for
  const uploads: Upload[] = [];
  const sharedIn = new Map<string, string>(); // file id -> the channel it was shared in
  let takeAndShareNothing = false;
  const waitingUploads = new Map<string, { name: string; bytes: number }>();
  let reactionsRefusedWith: string | undefined;
  const failures = new Map<string, { times: number; error: string; skip?: number }>();
  const attempts = new Map<string, number>();
  let refusedReaction: string | undefined;
  const serverErrors = new Map<string, number>();
  let refuseStamped = false;
  const sockets = new Set<WebSocket>();
  const others = new Map<string, Record<string, unknown>>(); // user -> what Slack says of them beyond a member (a guest, another team)
  const publicChannels: Array<{ id: string; is_member?: boolean; is_archived?: boolean; is_ext_shared?: boolean }> = [];
  const joined: string[] = [];
  let counter = 0;
  const nextTs = () => `1700000000.${String((counter += 1)).padStart(6, '0')}`;

  // Files people attached, served where Slack serves them, to the app's own token only.
  const attachable = new Map<string, Buffer>(); // path -> bytes
  const slowFiles = new Map<string, number>(); // path -> how long its download takes
  const downloads: Array<{ path: string; token?: string }> = [];
  const server = createServer(async (req, res) => {
    if ((req.url ?? '').startsWith('/files-pri/')) {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      downloads.push({ path: req.url ?? '', token });
      const bytes = attachable.get(req.url ?? '');
      const delay = slowFiles.get(req.url ?? '');
      if (delay) await new Promise((done) => setTimeout(done, delay));
      if (token !== 'xoxb-stand-in-token' || !bytes) {
        res.writeHead(200, { 'content-type': 'text/html' }); // what Slack does: its sign-in page, not an error
        return void res.end('<html>sign in</html>');
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(bytes);
    }
    // Where a file's bytes are sent, between asking for somewhere to send them and saying it is done.
    if ((req.url ?? '').startsWith('/upload/')) {
      let bytes = 0;
      for await (const part of req) bytes += part.length;
      const waiting = waitingUploads.get((req.url ?? '').slice('/upload/'.length));
      if (waiting) waiting.bytes = bytes;
      res.writeHead(200);
      return void res.end('OK');
    }
    const method = (req.url ?? '').replace(/^\/api\//, '').split('?')[0];
    const args = await body(req);
    const answer = (payload: Record<string, unknown>) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    attempts.set(method, (attempts.get(method) ?? 0) + 1);
    if ((serverErrors.get(method) ?? 0) > 0) {
      serverErrors.set(method, (serverErrors.get(method) ?? 0) - 1);
      res.writeHead(500);
      return void res.end('upstream error');
    }
    const failing = failures.get(method);
    if (failing && (failing.skip ?? 0) > 0) failing.skip = (failing.skip ?? 0) - 1;
    else if (failing && failing.times > 0) {
      failing.times -= 1;
      return answer({ ok: false, error: failing.error });
    }
    switch (method) {
      case 'conversations.replies': {
        if (historyRefusal) return answer({ ok: false, error: historyRefusal });
        // What people said (mentions and plain messages) and what Trex posted, in this thread, oldest first.
        const theirs = said.filter((m) => m.ts === args.ts || m.threadTs === args.ts).map((m) => ({ ts: m.ts, user: m.user, text: m.text, ...(m.botId ? { bot_id: m.botId } : {}) }));
        const trexs = calls.filter((c) => c.method === 'chat.postMessage' && c.threadTs === args.ts).map((c) => ({ ts: c.ts, user: BOT, bot_id: 'B1', text: c.text }));
        // Up to `latest`, as Slack reads them.
        return answer({ ok: true, messages: [...theirs, ...trexs].filter((m) => !args.latest || Number(m.ts) <= Number(args.latest)).sort((a, b) => a.ts.localeCompare(b.ts)) });
      }
      case 'conversations.history': {
        historyReads.push(Number(args.limit));
        const own = [...said.filter((m) => !m.threadTs).map((m) => ({ ts: m.ts, user: m.user, text: m.text, ...(m.botId ? { bot_id: m.botId } : {}) }))];
        return answer({ ok: true, messages: own.filter((m) => !args.latest || Number(m.ts) <= Number(args.latest)).sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, Number(args.limit)) });
      }
      case 'users.info':
        return answer({ ok: true, user: { id: args.user, team_id: 'T1', real_name: `Person ${args.user}`, profile: { display_name: '' }, ...(others.get(args.user) ?? {}) } });
      case 'conversations.list':
        return answer({ ok: true, channels: publicChannels, response_metadata: { next_cursor: '' } });
      case 'conversations.join':
        joined.push(args.channel);
        return answer({ ok: true, channel: { id: args.channel } });
      case 'auth.test':
        return answer({ ok: true, team_id: 'T1', user_id: BOT, bot_id: 'B1', user: 'trex', team: 'stub', url: 'https://stub.invalid/' });
      case 'apps.connections.open':
        return answer({ ok: true, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/link` });
      case 'chat.postMessage': {
        if (/^\*Working\*/.test(args.text ?? '')) {
          statusPostTries += 1;
          if (statusRefusal) return answer({ ok: false, error: statusRefusal });
          if (statusDelayMs) await new Promise((done) => setTimeout(done, statusDelayMs));
        }
        const stamp = stampOf(args.blocks);
        if (refuseStamped && stamp) {
          refuseStamped = false;
          return answer({ ok: false, error: 'internal_error' });
        }
        const ts = nextTs();
        calls.push({ method, channel: args.channel, ts, threadTs: args.thread_ts, text: args.text, stamp });
        return answer({ ok: true, channel: args.channel, ts });
      }
      case 'chat.update': {
        if (editsRefused) return answer({ ok: false, error: editsRefused });
        if (statusDelayMs && /^\*Working\*/.test(args.text ?? '')) await new Promise((done) => setTimeout(done, statusDelayMs));
        const posted = calls.find((c) => c.method === 'chat.postMessage' && c.ts === args.ts && c.channel === args.channel);
        if (!posted) return answer({ ok: false, error: 'message_not_found' });
        if (!edits.some((edit) => edit.ts === args.ts)) edits.push({ ts: args.ts, text: posted.text, first: true }); // what it said before its first edit
        edits.push({ ts: args.ts, text: args.text });
        posted.text = args.text;
        return answer({ ok: true, channel: args.channel, ts: args.ts });
      }
      case 'files.getUploadURLExternal': {
        const id = `F${nextTs().replace('.', '')}`;
        waitingUploads.set(id, { name: args.filename, bytes: 0 });
        return answer({ ok: true, file_id: id, upload_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload/${id}` });
      }
      case 'files.completeUploadExternal': {
        const done = (typeof args.files === 'string' ? JSON.parse(args.files) : args.files) as Array<{ id: string }>;
        for (const { id } of done) {
          const sent = waitingUploads.get(id);
          if (sent && !takeAndShareNothing) {
            uploads.push({ ...sent, channel: args.channel_id, threadTs: args.thread_ts });
            sharedIn.set(id, args.channel_id);
          }
        }
        return answer({ ok: true, files: done.map(({ id }) => ({ id, title: waitingUploads.get(id)?.name })) });
      }
      case 'files.info': {
        const channel = sharedIn.get(args.file);
        return answer({ ok: true, file: { id: args.file, shares: channel ? { private: { [channel]: [{ ts: nextTs() }] } } : {} } });
      }
      case 'reactions.add':
      case 'reactions.remove':
        if (reactionsRefusedWith) return answer({ ok: false, error: reactionsRefusedWith });
        if (method === 'reactions.add' && args.name === refusedReaction) {
          refusedReaction = undefined;
          return answer({ ok: false, error: 'internal_error' });
        }
        reactions.push({ method, ts: args.timestamp, name: args.name });
        return answer({ ok: true });
      default:
        return answer({ ok: true });
    }
  });
  const link = new WebSocketServer({ server, path: '/link' });
  const close = async (): Promise<void> => {
    open.delete(close);
    for (const socket of sockets) socket.terminate();
    link.close();
    await new Promise((done) => server.close(done));
  };
  open.add(close);
  link.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A1' }, debug_info: { host: 'stub', approximate_connection_time: 3600 } }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  server.unref();
  const port = (server.address() as AddressInfo).port;

  const sendEvent = (event: Record<string, unknown>, eventId = `Ev${nextTs()}`, shared = false): void => {
    const [socket] = sockets;
    assert.ok(socket, 'the gateway is not connected to the stand-in Slack');
    socket.send(
      JSON.stringify({
        envelope_id: `env-${nextTs()}`,
        type: 'events_api',
        accepts_response_payload: false,
        retry_attempt: 0,
        retry_reason: '',
        payload: {
          token: 'unused',
          team_id: 'T1',
          api_app_id: 'A1',
          type: 'event_callback',
          event_id: eventId,
          event_time: 1700000000,
          event,
          is_ext_shared_channel: shared,
          authorizations: [{ enterprise_id: null, team_id: 'T1', user_id: BOT, is_bot: true, is_enterprise_install: false }],
        },
      }),
    );
  };

  return {
    apiUrl: `http://127.0.0.1:${port}/api/`,
    calls,
    historyReads,
    reactions,
    uploads,
    edits,
    // Every edit is refused with this error from now on.
    refuseEdits: (error: string) => void (editsRefused = error),
    slowStatus: (ms: number) => void (statusDelayMs = ms),
    refuseStatusPosts: (error: string) => void (statusRefusal = error),
    statusPostTries: () => statusPostTries,
    refuseHistory: (error: string) => void (historyRefusal = error),
    // Another app posts in a thread (an alert, a CI result).
    appMessage(input: { text: string; threadTs: string }): void {
      said.push({ ts: nextTs(), user: 'UCIBOT', botId: 'BCI', text: input.text, threadTs: input.threadTs });
    },
    // Every upload is accepted, with "ok", and the file is put in no thread: what the real Slack once did.
    takeFilesAndShareNothing: () => void (takeAndShareNothing = true),
    // Every reaction call is refused with this error, as when the app lacks the permission.
    refuseReactions: (error: string) => void (reactionsRefusedWith = error),
    // Every emoji put on a message, in the order it was put there.
    reactionsAddedTo: (ts: string): string[] => reactions.filter((x) => x.ts === ts && x.method === 'reactions.add').map((x) => x.name),
    // The emoji currently on a message: added and not removed since.
    reactionsOn(ts: string): string[] {
      const on: string[] = [];
      for (const r of reactions.filter((x) => x.ts === ts)) {
        if (r.method === 'reactions.add') on.push(r.name);
        else if (on.includes(r.name)) on.splice(on.indexOf(r.name), 1);
      }
      return on;
    },
    connected: () => sockets.size > 0,
    // Fails the next `times` calls of a method, letting `after - 1` through first to fail mid-batch.
    failNext: (method: string, times = 1, after = 1) => void failures.set(method, { times, error: 'internal_error', skip: after - 1 }),
    // Every call of this method is refused with this error, as when a channel is gone for good.
    failAlways: (method: string, error: string) => void failures.set(method, { times: Infinity, error }),
    // The next `times` calls of this method fail at the HTTP level, as during an outage at Slack.
    serverErrorNext: (method: string, times = 1) => void serverErrors.set(method, times),
    // Slack closes the event connection, as it does routinely and on any network blip.
    dropConnection(): void {
      for (const socket of sockets) socket.terminate();
    },
    // How often this method was called, refused calls included.
    attempts: (method: string) => attempts.get(method) ?? 0,
    refuseReactionOnce: (name: string) => void (refusedReaction = name),
    // The next message that carries a stamp (the last one of an answer) is refused, once.
    refuseNextStamped: () => void (refuseStamped = true),
    // A person mentions Trex. Returns the message's ts; pass `ts` to send the same message again.
    mention(input: { user: string; text: string; channel?: string; threadTs?: string; ts?: string; shared?: boolean; files?: Array<{ id: string; name: string; content?: string; size?: number; url?: string; delayMs?: number }> }): string {
      const ts = input.ts ?? nextTs();
      if (!said.some((m) => m.ts === ts)) said.push({ ts, user: input.user, text: `<@${BOT}> ${input.text}`, threadTs: input.threadTs });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const files = (input.files ?? []).map((file) => {
        const path = `/files-pri/T0TEAM-${file.id}/${encodeURIComponent(file.name)}`;
        if (file.content !== undefined) attachable.set(path, Buffer.from(file.content));
        if (file.delayMs) slowFiles.set(path, file.delayMs);
        return { id: file.id, name: file.name, size: file.size ?? Buffer.byteLength(file.content ?? ''), url_private_download: file.url ?? `${base}${path}` };
      });
      // With files, Slack sends the mention as a file share.
      sendEvent({ type: 'app_mention', user: input.user, text: `<@${BOT}> ${input.text}`, ts, channel: input.channel ?? CHANNEL, thread_ts: input.threadTs, event_ts: ts, ...(files.length > 0 ? { files, subtype: 'file_share' } : {}) }, undefined, input.shared);
      return ts;
    },
    downloads: () => downloads,
    // How Slack describes a person who is not a plain member: { is_restricted: true }, { team_id: 'T2' }.
    describe: (user: string, as: Record<string, unknown>) => void others.set(user, as),
    publicChannels,
    joined,
    // Trex is removed from a channel, or invited (back) into it.
    botLeft: (id: string) => sendEvent({ type: 'channel_left', channel: id, actor_id: 'UASHA' }),
    botInvited: (id: string) => sendEvent({ type: 'member_joined_channel', user: BOT, channel: id, channel_type: 'C', team: 'T1', inviter: 'UASHA' }),
    channelCreated: (id: string) => sendEvent({ type: 'channel_created', channel: { id, name: id.toLowerCase(), created: 1700000000 } }),
    // A person writes in a channel or thread without mentioning Trex.
    plainMessage(input: { user: string; text: string; threadTs?: string; channel?: string }): string {
      const ts = nextTs();
      said.push({ ts, user: input.user, text: input.text, threadTs: input.threadTs });
      sendEvent({ type: 'message', user: input.user, text: input.text, ts, channel: input.channel ?? CHANNEL, thread_ts: input.threadTs, event_ts: ts, channel_type: 'channel' });
      return ts;
    },
    inThread: (threadTs: string) => calls.filter((c) => c.method === 'chat.postMessage' && c.threadTs === threadTs),
    async waitForPost(threadTs: string, text: RegExp, ms = 15_000): Promise<Posted> {
      const found = () => calls.find((c) => c.method === 'chat.postMessage' && c.threadTs === threadTs && text.test(c.text));
      await waitFor(() => found() !== undefined, `a message matching ${text} in thread ${threadTs}; saw ${JSON.stringify(calls.map((c) => c.text))}`, ms);
      return found() as Posted;
    },
    close,
  };
}

export type SlackStub = Awaited<ReturnType<typeof startSlackStub>>;

// Starts `trex slack` against the stand-in and waits until it is connected.
export async function startGateway(box: Sandbox, slack: SlackStub, options: { users?: string[]; env?: NodeJS.ProcessEnv; kept?: boolean; connects?: boolean } = {}) {
  track(box); // the gateway starts an orchestrator; it must not outlive the test
  const credentials = join(box.data, '..', 'slack.env');
  const users = join(box.data, '..', 'users.json');
  mkdirSync(dirname(credentials), { recursive: true });
  writeFileSync(credentials, 'SLACK_BOT_TOKEN=xoxb-stand-in-token\nSLACK_APP_TOKEN=xapp-stand-in-token\n');
  chmodSync(credentials, 0o600);
  const allowed = Object.fromEntries((options.users ?? ['UASHA', 'URAVI']).map((id) => [id, { roles: ['developer'] }]));
  writeFileSync(users, JSON.stringify({ users: allowed }));
  // --once: nothing restarts the gateway; a test about being restarted passes `kept`.
  const gateway = trexBackground(box, options.kept ? ['slack'] : ['slack', '--once'], {
    TREX_SLACK_API_URL: slack.apiUrl,
    TREX_SLACK_CREDENTIAL_FILE: credentials,
    TREX_USERS_FILE: users,
    TREX_SLACK_CHANNELS: CHANNEL,
    // Only the people a test lists, and no channels joined, unless the test says otherwise.
    TREX_SLACK_ANY_MEMBER: 'false',
    TREX_SLACK_JOIN_CHANNELS: 'false',
    ...options.env,
  });
  if (options.connects !== false) await waitFor(() => /\[slack\] connected/.test(gateway.seen()) && slack.connected(), `the gateway to connect; it said: ${gateway.seen()}`);
  return gateway;
}

function stampOf(blocks: unknown): string | undefined {
  const parsed = typeof blocks === 'string' ? JSON.parse(blocks) : blocks;
  if (!Array.isArray(parsed)) return undefined;
  const context = parsed.find((block: { type?: string }) => block.type === 'context') as { elements?: Array<{ text?: string }> } | undefined;
  return context?.elements?.[0]?.text;
}

async function body(req: IncomingMessage): Promise<Record<string, string>> {
  let raw = '';
  for await (const part of req) raw += part;
  if ((req.headers['content-type'] ?? '').includes('application/json')) return JSON.parse(raw || '{}');
  return Object.fromEntries(new URLSearchParams(raw));
}
