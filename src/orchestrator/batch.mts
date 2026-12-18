// Sends several `ask`s at once, leaving concurrency and per-thread ordering to the orchestrator.
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { CLI_ENTRY, nodeBinary } from '../core/config.mts';

type Job = {
  n: number;
  threadId?: string;
  question: string;
  sentAt: number;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  answer: string;
};

const EXIT_MEANING: Record<number, string> = {
  0: 'succeeded',
  1: 'failed',
  2: 'refused',
  3: 'no credential',
  4: 'dropped',
  124: 'timed_out',
  130: 'cancelled',
};

// Each argument is one job: plain text starts a new thread, "<thread-id>::text" continues one.
export async function runBatch(jobArgs: string[]): Promise<boolean> {
  const jobs: Job[] = jobArgs.map((arg, i) => {
    const followUp = arg.match(/^([0-9a-f]{8})::([\s\S]+)$/);
    return { n: i + 1, threadId: followUp?.[1], question: followUp ? followUp[2] : arg, sentAt: 0, answer: '' };
  });
  const tag = (job: Job) => `[job ${job.n}${job.threadId ? ` ${job.threadId}` : ''}]`;
  const batchStart = Date.now();
  const children = new Set<ChildProcess>();
  let cancelled = false;

  const cancel = (): void => {
    if (!cancelled) console.error('[batch] stop requested: withdrawing waiting messages, stopping running ones');
    cancelled = true;
    for (const child of children) child.kill('SIGTERM');
  };
  // SIGHUP too, since detached jobs never hear that the terminal closed.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, cancel);

  // The next job waits for `accepted` (queued or ended), which keeps one thread's jobs in the order given.
  const send = (job: Job): { accepted: Promise<void>; finished: Promise<void> } => {
    let markAccepted: () => void = () => undefined;
    const accepted = new Promise<void>((done) => (markAccepted = done));
    const finished = new Promise<void>((done) => {
      job.sentAt = Date.now();
      const args = [CLI_ENTRY, 'ask', ...(job.threadId ? ['--thread', job.threadId] : []), '--', job.question];
      // Detached so Ctrl-C reaches only the batch; otherwise each job would be interrupted twice and give up.
      const child = spawn(nodeBinary(), args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      const end = (exitCode: number | null): void => {
        if (job.endedAt) return;
        children.delete(child);
        job.endedAt = Date.now();
        job.exitCode = exitCode;
        console.error(`${tag(job)} finished: ${EXIT_MEANING[exitCode ?? 1] ?? `exit ${exitCode}`}`);
        markAccepted();
        done();
      };
      child.on('error', (err) => {
        console.error(`${tag(job)} could not be sent: ${err.message}`);
        end(1);
      });
      createInterface({ input: child.stderr }).on('line', (line) => {
        if (line.startsWith('[accepted] ')) markAccepted();
        const init = line.match(/\[init\] thread=([0-9a-f]{8}) /);
        if (init) {
          job.threadId = init[1];
          job.startedAt ??= Date.now();
        }
        console.error(`${tag(job)} ${line}`);
      });
      // Decodes across chunk boundaries so multi-byte characters are not split.
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        job.answer += chunk;
      });
      child.on('close', end);
    });
    return { accepted, finished };
  };

  console.error(`[batch] ${jobs.length} message(s); the orchestrator decides how many run at once`);
  const sent: Array<Promise<void>> = [];
  for (const job of jobs) {
    if (cancelled) break;
    const { accepted, finished } = send(job);
    sent.push(finished);
    await accepted;
  }
  await Promise.all(sent);

  console.log('');
  console.log('job  thread    status         waited  ran     answer');
  for (const j of jobs) {
    const ended = j.endedAt ?? batchStart;
    const waited = (((j.startedAt ?? ended) - (j.sentAt || batchStart)) / 1000).toFixed(1).padStart(5);
    const ran = ((ended - (j.startedAt ?? ended)) / 1000).toFixed(1).padStart(5);
    const status = (j.sentAt ? (EXIT_MEANING[j.exitCode ?? 1] ?? `exit ${j.exitCode}`) : 'not sent').padEnd(13);
    console.log(`${String(j.n).padStart(3)}  ${j.threadId ?? '--------'}  ${status}  ${waited}s  ${ran}s  ${j.answer.replace(/\s+/g, ' ').slice(0, 100)}`);
  }
  console.log('');
  console.log(`wall time ${((Date.now() - batchStart) / 1000).toFixed(1)}s`);
  return jobs.every((j) => j.exitCode === 0);
}
