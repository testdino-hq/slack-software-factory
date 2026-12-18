// Queue helpers on a real MongoDB (`npm run db:up`); importing registers the throwaway-database cleanup.
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { after, afterEach, before } from 'node:test';
import { trexBackground, waitFor, type Sandbox } from './sandbox.mts';

const MONGO_URL = process.env.TREX_MONGO_URL ?? 'mongodb://127.0.0.1:6020';
const client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 3000 });
const used = new Set<string>();

before(async () => {
  await client.connect().catch(() => assert.fail(`MongoDB is not reachable at ${MONGO_URL}. Start it with: npm run db:up`));
});
// An orchestrator started by a test, or by an ask inside one, must not outlive the test.
afterEach(async () => {
  for (const name of used) {
    for (const lease of await client.db(name).collection<{ _id: string; pid: number }>('leases').find({}).toArray()) {
      if (lease.pid === process.pid) continue;
      try {
        process.kill(lease.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
});
after(async () => {
  for (const name of used) {
    assert.match(name, /^trex_test_/, 'tests may only drop throwaway databases');
    await client.db(name).dropDatabase();
  }
  await client.close();
});

const db = (box: Sandbox) => {
  used.add(box.dbName);
  return client.db(box.dbName);
};

export type StoredRequest = { _id: string; seq: number; threadId: string; question: string; state: string; reason?: string; answer?: string; droppedBy?: string; startedAt?: Date; deliveredAt?: Date; deliveryError?: string };

// Registers the database for cleanup without reading anything from it.
export const track = (box: Sandbox): void => void db(box);

export const requests = (box: Sandbox): Promise<StoredRequest[]> =>
  db(box).collection<StoredRequest>('requests').find().sort({ seq: 1 }).toArray();

// For putting the queue into a state that is hard to reach by timing alone.
export const patchRequest = (box: Sandbox, id: string, change: Record<string, unknown>, remove: string[] = []) =>
  db(box)
    .collection<StoredRequest>('requests')
    .updateOne({ _id: id }, { $set: change, ...(remove.length ? { $unset: Object.fromEntries(remove.map((field) => [field, ''])) } : {}) });

export const orchestratorPid = async (box: Sandbox): Promise<number | undefined> =>
  (await db(box).collection<{ _id: string; pid: number }>('leases').findOne({ _id: 'orchestrator' }))?.pid;

export async function waitForRequests(box: Sandbox, done: (all: StoredRequest[]) => boolean, what: string, ms = 15_000): Promise<StoredRequest[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const all = await requests(box);
    if (done(all)) return all;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}; requests: ${JSON.stringify(all.map((r) => [r._id, r.state]))}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Runs the orchestrator with service-level settings (limits, time limit) that an asker cannot set.
export async function startOrchestrator(box: Sandbox, env: NodeJS.ProcessEnv = {}, ownProcessGroup = false) {
  db(box);
  const service = trexBackground(box, ['serve'], env, ownProcessGroup);
  await waitFor(() => /started \(pid/.test(service.seen()), 'the orchestrator to start');
  return service;
}

// Sends a message in the background and returns once it is in the queue as the newest request.
export async function send(box: Sandbox, args: string[], env: NodeJS.ProcessEnv = {}) {
  const before = (await requests(box)).length;
  const asker = trexBackground(box, ['ask', ...args], env);
  const all = await waitForRequests(box, (list) => list.length === before + 1, 'the message to be queued');
  return { ...asker, request: all.at(-1) as StoredRequest };
}

export const leases = (box: Sandbox) => db(box).collection<{ _id: string; [field: string]: unknown }>('leases');
export const knowledge = (box: Sandbox) => db(box).collection<{ _id: string; [field: string]: unknown }>('knowledge');
