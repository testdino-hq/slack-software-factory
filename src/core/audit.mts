// Append-only audit trail: one line per action in audit.jsonl, and every event of each run per run file.
import { appendFileSync, mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { PATHS } from './config.mts';

export const AUDIT_FILE = join(PATHS.audit, 'audit.jsonl');

type AuditAction =
  | 'run.queued'
  | 'run.dropped'
  | 'run.requested'
  | 'run.refused'
  | 'run.started'
  | 'run.stop_requested'
  | 'run.finished'
  | 'answer.undelivered'
  | 'knowledge.proposed'
  | 'knowledge.approved'
  | 'knowledge.rejected'
  | 'knowledge.edited'
  | 'knowledge.retired'
  | 'knowledge.reopened'
  | 'task.pushed'
  | 'sandbox.created'
  | 'sandbox.pushed'
  | 'sandbox.not_private'
  | 'sandbox.unclear'
  | 'sandbox.branch_removed'
  | 'device.started'
  | 'device.finished'
  | 'connection.opened'
  | 'connection.called'
  | 'self.proposed'
  | 'github.commented'
  | 'ask.asked'
  | 'ask.answered'
  | 'task.published'
  | 'task.withdrawn' // a draft Trex opened, closed because a later message took the change back
  | 'task.refused';

export type AuditEntry = {
  ts: string;
  actor: string;
  action: AuditAction;
  thread: string;
  run?: string;
  [detail: string]: unknown;
};

export type TokenTotals = { input: number; output: number; cacheRead: number; cacheWrite: number };

// Until Slack supplies a verified user id, the actor is whoever the operating system says is running this.
export function currentActor(): string {
  return process.env.TREX_ACTOR ?? `os:${userInfo().username}`;
}

// One small append per call so concurrent runs never interleave; `details.actor` overrides the default actor.
export function audit(action: AuditAction, thread: string, details: Record<string, unknown> = {}): void {
  const entry: AuditEntry = { ts: new Date().toISOString(), actor: currentActor(), action, thread, ...details };
  appendLine(AUDIT_FILE, entry);
}

export function runEventsFile(thread: string, run: string): string {
  return join(PATHS.audit, 'runs', thread, `${run}.events.jsonl`);
}

type RunRecorder = { record: (event: Record<string, unknown>) => void; tokens: () => TokenTotals };

export function openRunRecorder(thread: string, run: string, resultPreviewChars: number): RunRecorder {
  const file = runEventsFile(thread, run);
  const totals: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const countedMessages = new Set<string>();

  return {
    record(event) {
      countTokens(event, totals, countedMessages);
      appendLine(file, { ts: new Date().toISOString(), ...compact(event, resultPreviewChars) });
    },
    tokens: () => ({ ...totals }),
  };
}

// Usage repeats per content block, so each message id counts once; output is a lower bound.
function countTokens(event: Record<string, unknown>, totals: TokenTotals, counted: Set<string>): void {
  if (event.type !== 'assistant') return;
  const message = event.message as { id?: string; usage?: Record<string, number> } | undefined;
  if (!message?.id || !message.usage || counted.has(message.id)) return;
  counted.add(message.id);
  totals.input += message.usage.input_tokens ?? 0;
  totals.output += message.usage.output_tokens ?? 0;
  totals.cacheRead += message.usage.cache_read_input_tokens ?? 0;
  totals.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
}

// Keeps what the run did and drops bulk: file contents the run read are stored as a size and a short preview.
function compact(event: Record<string, unknown>, previewChars: number): Record<string, unknown> {
  if (event.type === 'system' && event.subtype === 'init') {
    const { type, subtype, session_id, model, cwd, tools, permissionMode, apiKeySource, claude_code_version } = event;
    return { type, subtype, session_id, model, cwd, tools, permissionMode, apiKeySource, claude_code_version };
  }
  if (event.type === 'user') {
    const message = event.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) return { type: 'user' };
    return {
      type: 'user',
      content: message.content.map((block: Record<string, unknown>) => {
        if (block.type !== 'tool_result') return { type: block.type };
        const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
        return {
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          is_error: block.is_error === true,
          chars: text.length,
          preview: text.slice(0, previewChars),
        };
      }),
    };
  }
  if (event.type === 'assistant') {
    const message = event.message as { id?: string; content?: unknown; usage?: unknown } | undefined;
    const content = Array.isArray(message?.content)
      ? message.content.map((block: Record<string, unknown>) =>
          block.type === 'text' || block.type === 'tool_use' ? block : { type: block.type },
        )
      : [];
    return { type: 'assistant', message_id: message?.id, content, usage: message?.usage };
  }
  if (event.type === 'result') {
    const { type, subtype, is_error, result, num_turns, duration_ms, total_cost_usd, usage } = event;
    return { type, subtype, is_error, result, num_turns, duration_ms, total_cost_usd, usage };
  }
  return { type: event.type, subtype: event.subtype };
}

function appendLine(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}
