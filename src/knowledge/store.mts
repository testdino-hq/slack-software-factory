// MongoDB knowledge store; invariants (decided once, no live duplicates, no deletes) live in the updates.
import { MongoClient, MongoServerError, type Collection } from 'mongodb';
import type { Config } from '../core/config.mts';
import { StoreUnavailableError } from '../store/types.mts';
import type { Change, Entry, KnowledgeState, KnowledgeStore, Proposal } from './types.mts';

type EntryDoc = Omit<Entry, 'id'> & { _id: string; seq: number; live?: string; said?: string };
type CounterDoc = { _id: 'knowledge'; value: number };
const DUPLICATE_KEY = 11000;

// Two entries are the same text regardless of case and spacing.
export const sameAs = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();
// `live` exists only while an entry is proposed or approved; the unique index is over it.
const liveKey = (state: KnowledgeState, text: string): { live: string } | Record<string, never> =>
  state === 'proposed' || state === 'approved' ? { live: sameAs(text) } : {};

export async function openKnowledge(config: Config): Promise<KnowledgeStore> {
  const client = new MongoClient(config.store.mongoUrl, { serverSelectionTimeoutMS: 3000 });
  try {
    await client.connect();
  } catch (err) {
    await client.close().catch(() => undefined);
    throw new StoreUnavailableError(`cannot reach MongoDB at ${config.store.mongoUrl} (${(err as Error).message}). Start it with: npm run db:up`);
  }
  const db = client.db(config.store.database);
  const entries: Collection<EntryDoc> = db.collection('knowledge');
  const counters: Collection<CounterDoc> = db.collection('counters');
  const toEntry = ({ _id, seq: _seq, live: _live, said: _said, ...rest }: EntryDoc): Entry => ({ id: _id, ...rest });
  const change = (by: string, action: Change['action'], note?: string): Change => ({ at: new Date(), by, action, ...(note ? { note } : {}) });

  // Conditional on the entry still being in one of `from` with the same text, so concurrent decisions lose.
  const move = async (id: string, from: KnowledgeState[], to: KnowledgeState, by: string, action: Change['action'], note?: string, ifText?: string): Promise<Entry | undefined> => {
    const current = await entries.findOne({ _id: id, state: { $in: from } });
    if (!current || (ifText !== undefined && current.text !== ifText)) return undefined;
    const live = liveKey(to, current.text);
    let moved;
    try {
      moved = await entries.findOneAndUpdate(
      { _id: id, state: current.state, text: current.text },
      // `said` is rewritten on every change so entries older than the field gain it.
      { $set: { state: to, said: sameAs(current.text), ...live }, ...('live' in live ? {} : { $unset: { live: '' } }), $push: { history: change(by, action, note) } },
      { returnDocument: 'after' },
      );
    } catch (err) {
      // Another live entry already says this.
      if (err instanceof MongoServerError && err.code === DUPLICATE_KEY) return undefined;
      throw err;
    }
    return moved ? toEntry(moved) : undefined;
  };

  return {
    async prepare() {
      await entries.createIndex({ live: 1 }, { unique: true, partialFilterExpression: { live: { $exists: true } }, name: 'one_live_entry_per_text' });
      await entries.createIndex({ state: 1, seq: 1 }, { name: 'by_state_oldest_first' });
      await entries.createIndex({ said: 1 }, { name: 'by_what_it_says' });
    },

    async propose(proposal: Proposal, by: string) {
      // A rejected text is never proposed to a person again.
      if (await entries.findOne({ state: 'rejected', said: sameAs(proposal.text) })) return undefined;
      const counter = await counters.findOneAndUpdate({ _id: 'knowledge' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' });
      const seq = counter?.value ?? 1;
      const { replaces: _replaces, ...kept } = proposal;
      const doc: EntryDoc = { _id: `k${seq}`, seq, ...kept, state: 'proposed', live: sameAs(proposal.text), said: sameAs(proposal.text), history: [change(by, 'proposed')] };
      try {
        await entries.insertOne(doc);
      } catch (err) {
        if (err instanceof MongoServerError && err.code === DUPLICATE_KEY) return undefined;
        throw err;
      }
      return toEntry(doc);
    },

    async get(id) {
      const doc = await entries.findOne({ _id: id });
      return doc ? toEntry(doc) : undefined;
    },

    async list(states) {
      return (await entries.find({ state: { $in: states } }).sort({ seq: 1 }).toArray()).map(toEntry);
    },

    decide: (id, decision, by, note, ifText) => move(id, ['proposed'], decision, by, decision, note, ifText),
    reopen: (id, by, note) => move(id, ['rejected', 'retired'], 'proposed', by, 'reopened', note),

    async becomeFinding(id, by, ifText) {
      const changed = await entries.findOneAndUpdate(
        { _id: id, state: 'proposed', text: ifText, kind: { $ne: 'finding' } },
        { $set: { kind: 'finding' }, $push: { history: change(by, 'edited', 'now a finding') } },
        { returnDocument: 'after' },
      );
      return changed ? toEntry(changed) : undefined;
    },
    retire: (id, by, note) => move(id, ['approved'], 'retired', by, 'retired', note),

    // The previous wording is kept in history.
    async edit(id, text, by) {
      const current = await entries.findOne({ _id: id, state: { $in: ['proposed', 'approved'] } });
      if (!current) return undefined;
      try {
        const edited = await entries.findOneAndUpdate(
          { _id: id, state: current.state, text: current.text },
          { $set: { text, live: sameAs(text), said: sameAs(text) }, $push: { history: change(by, 'edited', `was: ${current.text}`) } },
          { returnDocument: 'after' },
        );
        return edited ? toEntry(edited) : undefined;
      } catch (err) {
        if (err instanceof MongoServerError && err.code === DUPLICATE_KEY) return undefined;
        throw err;
      }
    },

    close: () => client.close(),
  };
}
