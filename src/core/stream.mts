// The Claude CLI's stream-json output: event shapes and how they are turned into progress lines.
import { posix } from 'node:path';
import type { TokenTotals } from './audit.mts';

type ContentBlock = {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  is_error?: boolean;
  content?: unknown;
};

export type StreamEvent = {
  type: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  apiKeySource?: string;
  tools?: string[];
  message?: { content?: ContentBlock[] | string };
  result?: string;
  is_error?: boolean;
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  usage?: Record<string, number>;
};

export function contentBlocks(event: StreamEvent): ContentBlock[] {
  const content = event.message?.content;
  return Array.isArray(content) ? content : [];
}

export function describeToolCall(name: string, input: Record<string, unknown>, workspaceRoot: string): string {
  const inRepo = (p: unknown) =>
    typeof p === 'string' ? posix.relative(workspaceRoot, posix.resolve(workspaceRoot, p)) || '.' : '.';
  switch (name) {
    case 'Read':
      return `reading ${inRepo(input.file_path)}`;
    case 'Grep':
      return `searching for "${input.pattern}" in ${inRepo(input.path)}${input.glob ? ` (${input.glob})` : ''}`;
    case 'Glob':
      return `listing files matching ${input.pattern}${input.path ? ` in ${inRepo(input.path)}` : ''}`;
    default:
      return `${name} ${JSON.stringify(input).slice(0, 120)}`;
  }
}

export function oneLine(content: unknown, max = 200): string {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  return text.replace(/\s+/g, ' ').slice(0, max);
}

export function finalTokens(final: StreamEvent | undefined): TokenTotals | undefined {
  const usage = final?.usage;
  if (!usage) return undefined;
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
  };
}
