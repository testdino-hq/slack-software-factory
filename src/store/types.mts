// The request queue's durable state, behind an interface so the database can be swapped.

export type RequestState =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled' // stopped, or withdrawn before it started
  | 'timed_out'
  | 'dropped'; // never started because the run ahead of it on the thread failed or timed out

export const FINAL_STATES: RequestState[] = ['succeeded', 'failed', 'cancelled', 'timed_out', 'dropped'];

export type TrexRequest = {
  id: string;
  seq: number; // arrival order across all threads
  threadId: string;
  actor: string;
  question: string;
  context?: string; // what a Slack run is told about its request beyond the words (src/slack/memory.mts)
  followUp: boolean;
  state: RequestState;
  createdAt: Date;
  startedAt?: Date;
  endedAt?: Date;
  runId?: string;
  answer?: string;
  files?: string[];
  reason?: string;
  droppedBy?: string;
  stopRequested: boolean;
  origin?: Origin; // absent when a CLI command is waiting for the answer
  deliveredParts?: number;
  deliveredAt?: Date;
  deliveryError?: string; // set when Trex gave up posting the answer
};

// `status` is the run's single status message; `closed` once it is cut to its final line.
export type Origin = { kind: 'slack'; channel: string; threadTs: string; messageTs: string; reaction?: string; status?: { ts: string; closed?: boolean } };

export type Outcome = {
  state: Exclude<RequestState, 'queued' | 'running' | 'dropped'>;
  answer?: string;
  files?: string[];
  reason?: string;
  runId?: string;
};

export type PastRequest = { actor: string; question: string; answer?: string; createdAt: Date };

type Limits = { maxRunning: number; maxPerActor: number };

export type Lease = { owner: string; pid: number; pidStartedAt: string; expiresAt: Date };

export interface RequestStore {
  // Only the orchestrator calls this, so read-only commands never create a database by accident.
  prepare(): Promise<void>;
  enqueue(input: { threadId: string; actor: string; question: string; followUp: boolean }): Promise<TrexRequest>;
  get(id: string): Promise<TrexRequest | undefined>;
  // 0 when no longer waiting; otherwise its place in its thread's line, counting the running one.
  position(request: TrexRequest): Promise<number>;
  // One run per thread in arrival order, within both limits; follow-ups go before new threads.
  claimNext(limits: Limits): Promise<TrexRequest | undefined>;
  // A failure drops the thread's waiters unless keepWaiting; `recorded` is false if it was no longer running.
  finish(id: string, outcome: Outcome, keepWaiting?: boolean): Promise<{ recorded: boolean; dropped: TrexRequest[] }>;
  running(): Promise<TrexRequest[]>;
  droppedBy(id: string): Promise<TrexRequest[]>;
  active(): Promise<TrexRequest[]>; // queued and running, in arrival order
  requestStop(threadId: string): Promise<TrexRequest | undefined>;
  withdraw(id: string): Promise<'withdrawn' | 'stop_requested' | 'already_finished'>;

  // Named leases keep one orchestrator and one Slack gateway; a lease expires if its holder dies.
  acquireLease(lease: Omit<Lease, 'expiresAt'>, ttlSec: number, name?: string): Promise<boolean>;
  releaseLease(owner: string, name?: string): Promise<void>;
  currentLease(name?: string): Promise<Lease | undefined>;

  // Undefined when Slack redelivers a message that is already queued.
  enqueueFromSlack(input: { threadId: string; actor: string; question: string; followUp: boolean; origin: Origin; context?: string }): Promise<TrexRequest | undefined>;
  // Answered requests that began or continued another thread of this channel, newest first.
  askedInChannel(input: { channel: string; notThreadTs: string; since: Date; limit: number }): Promise<PastRequest[]>;
  undelivered(): Promise<TrexRequest[]>;
  noteReaction(id: string, reaction: string): Promise<void>;
  noteStatus(id: string, status: { ts: string; closed?: boolean }): Promise<void>;
  recordDelivery(id: string, partsPosted: number, done: boolean): Promise<void>;
  abandonDelivery(id: string, reason: string): Promise<void>;
  slackThreadFor(channel: string, threadTs: string): Promise<string | undefined>;
  // The first claim wins and is returned to every later claimer.
  claimSlackThread(channel: string, threadTs: string, threadId: string): Promise<string>;
  firstNotice(key: string): Promise<boolean>; // true only the first time this key is seen
  forgetNotice(key: string): Promise<void>;

  close(): Promise<void>;
}

export class StoreUnavailableError extends Error {}
