// Knowledge given to a run before it starts, and its proposals filed for review after it ends.
import { existsSync, readFileSync } from 'node:fs';
import type { Bundle } from '../core/bundle.mts';
import type { Config } from '../core/config.mts';
import { forRun } from './render.mts';
import { MAX_PROPOSALS_PER_RUN, screen } from './screen.mts';
import { openKnowledge, sameAs } from './store.mts';
import type { Entry } from './types.mts';

// On a store failure, `problem` is set and the run goes ahead knowing only the code.
export async function approvedForRun(config: Config): Promise<{ text: string; findings?: Entry[]; problem?: string }> {
  try {
    const store = await openKnowledge(config);
    try {
      const entries = await store.list(['proposed', 'approved']);
      return { text: forRun(entries.filter((entry) => entry.state === 'approved'), config.knowledge.maxChars), findings: entries.filter((entry) => entry.kind === 'finding') };
    } finally {
      await store.close();
    }
  } catch (err) {
    return { text: '', problem: (err as Error).message.split('\n')[0] };
  }
}

// Entries a merge run was shown, with their text then; only these may be set aside by a merged proposal.
export type Shown = Map<string, { text: string; kind: Entry['kind'] }>;

// Re-screens every line: the run's tool wrote the file, so it is trusted no more than the model.
export async function fileProposals(config: Config, bundle: Bundle, file: string, by: string, shownToMerge?: Shown): Promise<{ filed: string[]; setAside: Array<{ id: string; into: string }> }> {
  const none = { filed: [], setAside: [] };
  if (!existsSync(file)) return none;
  const proposals = [];
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(0, MAX_PROPOSALS_PER_RUN)) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const screened = screen(raw, bundle);
    if ('proposal' in screened) proposals.push(screened.proposal);
  }
  if (proposals.length === 0) return none;
  const store = await openKnowledge(config);
  try {
    await store.prepare();
    const filed: string[] = [];
    const setAside: Array<{ id: string; into: string }> = [];
    for (const proposal of proposals) {
      const replaces = shownToMerge ? (proposal.replaces ?? []).filter((id) => shownToMerge.has(id)) : [];
      let into = (await store.propose(proposal, by))?.id;
      if (into) filed.push(into);
      else {
        // A duplicate of an entry it replaces means the merge kept that wording, so that entry stands in.
        const kept = replaces.find((id) => sameAs(shownToMerge?.get(id)?.text ?? '') === sameAs(proposal.text));
        const was = kept ? shownToMerge?.get(kept) : undefined;
        if (!kept || !was) continue;
        if (proposal.kind === 'finding' && was.kind !== 'finding' && !(await store.becomeFinding(kept, by, was.text))) continue;
        if (proposal.kind !== 'finding' && was.kind === 'finding') continue;
        into = kept;
        if (proposal.kind !== was.kind) filed.push(kept);
      }
      for (const id of replaces) {
        const was = shownToMerge?.get(id);
        if (!was || id === into || (was.kind === 'finding' && proposal.kind !== 'finding')) continue;
        // decide() refuses anything a person has decided or reworded in the meantime.
        if (await store.decide(id, 'rejected', by, `merged into ${into}`, was.text)) setAside.push({ id, into });
      }
    }
    return { filed, setAside };
  } finally {
    await store.close();
  }
}
