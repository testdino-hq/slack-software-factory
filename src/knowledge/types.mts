// Runs only propose; an entry is told to runs as known only after a person approves it.
export type KnowledgeKind = 'repo' | 'link' | 'fact' | 'finding';
// A finding is true only until fixed, so it is told to runs as an open finding, never as known.
export const isKnowledge = (entry: { kind: KnowledgeKind }): boolean => entry.kind !== 'finding';
export type KnowledgeState = 'proposed' | 'approved' | 'rejected' | 'retired';

// commit is filled in by Trex from what the run was reading, never taken from the run's own words.
export type Evidence = { repo: string; path: string; branch: string; commit: string };

export type Change = { at: Date; by: string; action: 'proposed' | 'approved' | 'rejected' | 'edited' | 'retired' | 'reopened'; note?: string };

export type Entry = {
  id: string;
  kind: KnowledgeKind;
  repos: string[];
  text: string;
  evidence: Evidence[];
  state: KnowledgeState;
  // Oldest first; edits keep the text they replaced.
  history: Change[];
};

// replaces is honoured only when a person asked for a merge; an ordinary run cannot set anything aside.
export type Proposal = Pick<Entry, 'kind' | 'repos' | 'text' | 'evidence'> & { replaces?: string[] };

export interface KnowledgeStore {
  prepare(): Promise<void>;
  // Undefined when the same text is already proposed, approved, or was rejected.
  propose(proposal: Proposal, by: string): Promise<Entry | undefined>;
  get(id: string): Promise<Entry | undefined>;
  list(states: KnowledgeState[]): Promise<Entry[]>;
  // State changes return undefined unless the state (and ifText, if given) still allows them, so races lose.
  decide(id: string, decision: 'approved' | 'rejected', by: string, note?: string, ifText?: string): Promise<Entry | undefined>;
  reopen(id: string, by: string, note?: string): Promise<Entry | undefined>;
  becomeFinding(id: string, by: string, ifText: string): Promise<Entry | undefined>;
  edit(id: string, text: string, by: string): Promise<Entry | undefined>;
  retire(id: string, by: string, note?: string): Promise<Entry | undefined>;
  close(): Promise<void>;
}
