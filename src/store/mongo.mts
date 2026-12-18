// MongoDB request store; its invariants (one run per thread, order, leases) are enforced by the database.
import { MongoClient, MongoServerError, type Collection } from 'mongodb';
import type { Config } from '../core/config.mts';
import { StoreUnavailableError, type Lease, type Origin, type RequestStore, type TrexRequest } from './types.mts';

type RequestDoc = Omit<TrexRequest, 'id'> & { _id: string };
type LeaseDoc = Lease & { _id: string };
type SlackThreadDoc = { _id: string; threadId: string };
type NoticeDoc = { _id: string; at: Date };
const ORCHESTRATOR_LEASE = 'orchestrator';
type CounterDoc = { _id: 'requests'; value: number };

const DUPLICATE_KEY = 11000;
const isDuplicateKey = (err: unknown) => err instanceof MongoServerError && err.code === DUPLICATE_KEY;

export async function openStore(config: Config): Promise<RequestStore> {
  const client = new MongoClient(config.store.mongoUrl, { serverSelectionTimeoutMS: 3000 });
  try {
    await client.connect();
  } catch (err) {
    await client.close().catch(() => undefined);
    throw new StoreUnavailableError(
      `cannot reach MongoDB at ${config.store.mongoUrl} (${(err as Error).message}). Start it with: npm run db:up`,
    );
  }
  const db = client.db(config.store.database);
  const requests: Collection<RequestDoc> = db.collection('requests');
  const leases: Collection<LeaseDoc> = db.collection('leases');
  const counters: Collection<CounterDoc> = db.collection('counters');
  const slackThreads: Collection<SlackThreadDoc> = db.collection('slack_threads');
  const notices: Collection<NoticeDoc> = db.collection('notices');

  const insertRequest = async (input: { threadId: string; actor: string; question: string; followUp: boolean; origin?: Origin; context?: string }): Promise<RequestDoc> => {
    const counter = await counters.findOneAndUpdate({ _id: 'requests' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' });
    const seq = counter?.value ?? 1;
    const doc: RequestDoc = { _id: `q${seq}`, seq, ...input, state: 'queued', createdAt: new Date(), stopRequested: false };
    if (!doc.origin) delete doc.origin;
    if (!doc.context) delete doc.context;
    await requests.insertOne(doc);
    return doc;
  };

  const toRequest = ({ _id, ...rest }: RequestDoc): TrexRequest => ({ id: _id, ...rest });

  return {
    async prepare() {
      await requests.createIndex({ threadId: 1 }, { unique: true, partialFilterExpression: { state: 'running' }, name: 'one_running_per_thread' });
      await requests.createIndex({ state: 1, seq: 1 }, { name: 'by_state_in_arrival_order' });
      await requests.createIndex({ 'origin.channel': 1, seq: -1 }, { name: 'by_channel_newest_first' });
      await requests.createIndex(
        { 'origin.channel': 1, 'origin.messageTs': 1 },
        { unique: true, partialFilterExpression: { 'origin.messageTs': { $exists: true } }, name: 'one_request_per_slack_message' },
      );
    },

    async enqueue({ threadId, actor, question, followUp }) {
      return toRequest(await insertRequest({ threadId, actor, question, followUp }));
    },

    async enqueueFromSlack(input) {
      try {
        return toRequest(await insertRequest(input));
      } catch (err) {
        if (isDuplicateKey(err)) return undefined;
        throw err;
      }
    },

    async askedInChannel({ channel, notThreadTs, since, limit }) {
      const docs = await requests
        .find({ 'origin.channel': channel, 'origin.threadTs': { $ne: notThreadTs }, state: 'succeeded', createdAt: { $gte: since } })
        .sort({ seq: -1 })
        .limit(limit)
        .project<Pick<RequestDoc, 'actor' | 'question' | 'answer' | 'createdAt'>>({ _id: 0, actor: 1, question: 1, answer: 1, createdAt: 1 })
        .toArray();
      return docs;
    },

    async undelivered() {
      const docs = await requests.find({ origin: { $exists: true }, deliveredAt: { $exists: false } }).sort({ seq: 1 }).toArray();
      return docs.map(toRequest);
    },

    async noteReaction(id, reaction) {
      await requests.updateOne({ _id: id }, { $set: { 'origin.reaction': reaction } });
    },

    async noteStatus(id, status) {
      await requests.updateOne({ _id: id }, { $set: { 'origin.status': status } });
    },

    async recordDelivery(id, partsPosted, done) {
      await requests.updateOne({ _id: id }, { $set: { deliveredParts: partsPosted, ...(done ? { deliveredAt: new Date() } : {}) } });
    },

    async abandonDelivery(id, reason) {
      await requests.updateOne({ _id: id }, { $set: { deliveredAt: new Date(), deliveryError: reason } });
    },

    async slackThreadFor(channel, threadTs) {
      return (await slackThreads.findOne({ _id: `${channel}:${threadTs}` }))?.threadId;
    },

    async claimSlackThread(channel, threadTs, threadId) {
      const _id = `${channel}:${threadTs}`;
      try {
        await slackThreads.insertOne({ _id, threadId });
        return threadId;
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        return (await slackThreads.findOne({ _id }))?.threadId ?? threadId;
      }
    },

    async forgetNotice(key) {
      await notices.deleteOne({ _id: key });
    },

    async firstNotice(key) {
      try {
        await notices.insertOne({ _id: key, at: new Date() });
        return true;
      } catch (err) {
        if (isDuplicateKey(err)) return false;
        throw err;
      }
    },

    async get(id) {
      const doc = await requests.findOne({ _id: id });
      return doc ? toRequest(doc) : undefined;
    },

    async position(request) {
      const current = await requests.findOne({ _id: request.id });
      if (!current || current.state !== 'queued') return 0;
      return requests.countDocuments({
        threadId: request.threadId,
        $or: [{ state: 'running' }, { state: 'queued', seq: { $lte: request.seq } }],
      });
    },

    async claimNext({ maxRunning, maxPerActor }) {
      const runningNow = await requests.find({ state: 'running' }).project<{ threadId: string; actor: string }>({ threadId: 1, actor: 1 }).toArray();
      if (runningNow.length >= maxRunning) return undefined;
      const busy = new Set(runningNow.map((r) => r.threadId));
      const runningFor = (actor: string) => runningNow.filter((r) => r.actor === actor).length;
      // Only a thread's oldest waiting message may start, so a later one never overtakes it.
      const heads = new Map<string, RequestDoc>();
      for await (const doc of requests.find({ state: 'queued' }).sort({ seq: 1 })) {
        if (!heads.has(doc.threadId)) heads.set(doc.threadId, doc);
      }
      const eligible = [...heads.values()]
        .filter((doc) => !busy.has(doc.threadId) && runningFor(doc.actor) < maxPerActor)
        .sort((a, b) => Number(Boolean(b.followUp)) - Number(Boolean(a.followUp)) || a.seq - b.seq);
      for (const doc of eligible) {
        try {
          const claimed = await requests.findOneAndUpdate(
            { _id: doc._id, state: 'queued' },
            { $set: { state: 'running', startedAt: new Date() } },
            { returnDocument: 'after' },
          );
          if (claimed) return toRequest(claimed);
        } catch (err) {
          // A duplicate key means the unique index found this thread already running.
          if (!isDuplicateKey(err)) throw err;
        }
      }
      return undefined;
    },

    async finish(id, outcome, keepWaiting = false) {
      const endedAt = new Date();
      const current = await requests.findOne({ _id: id, state: 'running' });
      if (!current) return { recorded: false, dropped: [] };
      // Drops waiters while the thread is still busy, so none can be claimed in the gap.
      const dropsWaiting = !keepWaiting && (outcome.state === 'failed' || outcome.state === 'timed_out');
      if (dropsWaiting) {
        const reason = `the run ahead of it on this thread ${outcome.state === 'timed_out' ? 'timed out' : 'failed'}, so it was not started`;
        for (const doc of await requests.find({ threadId: current.threadId, state: 'queued' }).sort({ seq: 1 }).toArray()) {
          await requests.updateOne({ _id: doc._id, state: 'queued' }, { $set: { state: 'dropped', droppedBy: id, reason, endedAt } });
        }
      }
      await requests.updateOne({ _id: id, state: 'running' }, { $set: { ...outcome, endedAt } });
      // All drops by this request, including a partial earlier attempt, so every sender is told.
      const dropped = dropsWaiting ? (await requests.find({ droppedBy: id }).sort({ seq: 1 }).toArray()).map(toRequest) : [];
      return { recorded: true, dropped };
    },

    async droppedBy(id) {
      return (await requests.find({ droppedBy: id }).sort({ seq: 1 }).toArray()).map(toRequest);
    },

    async running() {
      return (await requests.find({ state: 'running' }).sort({ seq: 1 }).toArray()).map(toRequest);
    },

    async active() {
      return (await requests.find({ state: { $in: ['queued', 'running'] } }).sort({ seq: 1 }).toArray()).map(toRequest);
    },

    async requestStop(threadId) {
      const doc = await requests.findOneAndUpdate(
        { threadId, state: 'running' },
        { $set: { stopRequested: true } },
        { returnDocument: 'after' },
      );
      return doc ? toRequest(doc) : undefined;
    },

    async withdraw(id) {
      const withdrawn = await requests.updateOne(
        { _id: id, state: 'queued' },
        { $set: { state: 'cancelled', reason: 'withdrawn by its sender before it started', endedAt: new Date() } },
      );
      if (withdrawn.modifiedCount === 1) return 'withdrawn';
      const flagged = await requests.updateOne({ _id: id, state: 'running' }, { $set: { stopRequested: true } });
      return flagged.matchedCount === 1 ? 'stop_requested' : 'already_finished';
    },

    async acquireLease(lease, ttlSec, name = ORCHESTRATOR_LEASE) {
      const now = new Date();
      try {
        const taken = await leases.findOneAndUpdate(
          { _id: name, $or: [{ expiresAt: { $lt: now } }, { owner: lease.owner }] },
          { $set: { ...lease, expiresAt: new Date(now.getTime() + ttlSec * 1000) } },
          { upsert: true, returnDocument: 'after' },
        );
        return taken?.owner === lease.owner;
      } catch (err) {
        // The upsert collides with a live lease owned by someone else.
        if (isDuplicateKey(err)) return false;
        throw err;
      }
    },

    async releaseLease(owner, name = ORCHESTRATOR_LEASE) {
      await leases.deleteOne({ _id: name, owner });
    },

    async currentLease(name = ORCHESTRATOR_LEASE) {
      const doc = await leases.findOne({ _id: name, expiresAt: { $gt: new Date() } });
      if (!doc) return undefined;
      const { _id, ...lease } = doc;
      return lease;
    },

    close: () => client.close(),
  };
}
