// Read-only Jira client whose ticket text is treated as untrusted: length-capped, sanitised and quoted.
import { CredentialError, readSecrets } from '../credentials/provider.mts';
import { shown } from '../knowledge/screen.mts';

// With cloudId, requests go via Atlassian's gateway, the only address a read-scoped token works against.
export type JiraSettings = { baseUrl: string; projects: string[]; credentialFile: string; cloudId?: string; gateway: string };

const jiraAddress = (jira: JiraSettings): string => (jira.cloudId ? `${jira.gateway}/ex/jira/${jira.cloudId}` : jira.baseUrl);

class JiraError extends Error {}

// For the operator only: the run is never told where the file is or what is wrong with it.
export function accountProblem(jira: JiraSettings): string | undefined {
  try {
    readSecrets(jira.credentialFile, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const, 'Jira credential file');
    return undefined;
  } catch (err) {
    if (!(err instanceof CredentialError)) throw err;
    return err.message;
  }
}

const TIMEOUT_MS = 20_000;
const MAX_DESCRIPTION = 6000;
const MAX_COMMENT = 1500;
const MAX_COMMENTS = 10;
const MAX_FOUND = 20;
const MAX_LABEL = 80;
const KEY = /^([A-Z][A-Z0-9_]+)-(\d+)$/;
// Prefixes every ticket line so ticket text cannot impersonate Trex's own lines.
const QUOTE = '  | ';

type Reply = { status: number; body: unknown };

async function ask(jira: JiraSettings, path: string, body?: object): Promise<Reply> {
  let account: { JIRA_EMAIL: string; JIRA_API_TOKEN: string };
  try {
    account = readSecrets(jira.credentialFile, ['JIRA_EMAIL', 'JIRA_API_TOKEN'] as const, 'Jira credential file');
  } catch (err) {
    if (!(err instanceof CredentialError)) throw err;
    // Details go to the operator via accountProblem; the run learns only that tickets are unavailable.
    throw new JiraError('Jira is not set up on this machine, so tickets cannot be read');
  }
  let status: number;
  let text: string;
  let ignored: boolean;
  try {
    const response = await fetch(`${jiraAddress(jira)}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Basic ${Buffer.from(`${account.JIRA_EMAIL}:${account.JIRA_API_TOKEN}`).toString('base64')}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      // A redirect would carry the token past the configured address.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    ignored = (response.headers.get('x-seraph-loginreason') ?? '').includes('AUTHENTICATED_FAILED');
    text = await response.text();
  } catch (err) {
    const cause = (err as Error).cause as (Error & { code?: string }) | undefined;
    // Never the error's own text: it can carry the address asked.
    throw new JiraError(`Jira could not be reached (${(err as Error).name === 'TimeoutError' ? 'no answer in time' : cause?.code || 'the connection failed or was redirected'})`);
  }
  if (status === 401 || status === 403) throw new JiraError(`Jira refused the sign-in (${status}); its token may have expired or lack permission`);
  // Jira answers a rejected sign-in as anonymous 200, which must not read as "no tickets match".
  if (ignored) throw new JiraError(`Jira did not accept the sign-in${jira.cloudId ? '' : ' (a token limited to reading needs jira.cloudId to be set)'}; nothing was read`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (status >= 200 && status <= 299 && parsed === undefined) throw new JiraError('Jira answered with something that is not JSON');
  return { status, body: parsed };
}

function said(reply: Reply): string {
  const messages = (reply.body as { errorMessages?: unknown } | undefined)?.errorMessages;
  const first = Array.isArray(messages) && typeof messages[0] === 'string' ? oneLine(messages[0], 200) : '';
  return first ? `Jira answered ${reply.status}: ${first}` : `Jira answered ${reply.status}`;
}

type Node = { type?: string; text?: string; content?: unknown[]; attrs?: Record<string, unknown>; marks?: Array<{ type?: string; attrs?: { href?: string } }> };

// Flattens Atlassian Document Format to plain lines, keeping link addresses and one table row per line.
function plain(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const { type, text, content, attrs, marks } = node as Node;
  const inner = (): string => (content ?? []).map(plain).join('');
  switch (type) {
    case 'text': {
      const link = marks?.find((mark) => mark.type === 'link')?.attrs?.href;
      return link && link !== text ? `${text ?? ''} (${link})` : (text ?? '');
    }
    case 'hardBreak':
      return '\n';
    case 'mention':
    case 'emoji':
    case 'status':
      return String(attrs?.text ?? '');
    case 'date': {
      const at = Number(attrs?.timestamp);
      // 8.64e15 ms is the largest valid Date; beyond it toISOString throws.
      return Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? new Date(at).toISOString().slice(0, 10) : '';
    }
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return `${String(attrs?.url ?? '')}${type === 'inlineCard' ? '' : '\n'}`;
    case 'listItem':
    case 'taskItem':
    case 'decisionItem':
      return `- ${inner().trim()}\n`;
    case 'tableCell':
    case 'tableHeader':
      return `${inner().trim().replace(/\n+/g, ' / ')} | `;
    case 'tableRow':
      return `${inner().replace(/ \| $/, '')}\n`;
    case 'paragraph':
    case 'heading':
    case 'codeBlock':
    case 'blockquote':
    case 'rule':
      return `${inner()}\n`;
    default:
      return inner();
  }
}

// The cut notice is unquoted, so a ticket cannot forge one.
function quoted(text: string, max: number): string {
  const tidy = text.replace(/\r/g, '').replace(/\t/g, '    ').replace(/\n{3,}/g, '\n\n').trim().split('\n').map(shown).join('\n');
  if (!tidy) return '';
  // Code points, so a cut never splits a surrogate pair.
  const characters = [...tidy];
  const kept = characters.slice(0, max).join('').split('\n').map((line) => `${QUOTE}${line}`);
  if (characters.length > max) kept.push(`[Trex cut the rest of this text: ${characters.length - max} more characters]`);
  return kept.join('\n');
}

// Collapses whitespace so ticket text cannot start a line of its own.
const oneLine = (value: unknown, max = MAX_LABEL): string => {
  const flat = [...shown(String(value ?? '').replace(/\s+/g, ' ').trim())];
  return flat.length > max ? `${flat.slice(0, max).join('')}…` : flat.join('');
};
const named = (person: unknown): string => oneLine((person as { displayName?: string } | null)?.displayName ?? 'nobody');
const of = (field: unknown): string => oneLine((field as { name?: string } | null)?.name ?? 'none');
const day = (stamp: unknown): string => (/^\d{4}-\d\d-\d\d/.test(String(stamp)) ? String(stamp).slice(0, 10) : 'unknown');

// Only a key in one of the configured projects is ever sent to Jira.
function checked(jira: JiraSettings, key: string): string {
  const match = key.trim().toUpperCase().match(KEY);
  if (!match) throw new JiraError(`"${oneLine(key, 40)}" is not a ticket key; one looks like ${jira.projects[0]}-123`);
  if (!jira.projects.includes(match[1])) throw new JiraError(`tickets in ${match[1]} are not open to Trex. The projects are: ${jira.projects.join(', ')}`);
  return `${match[1]}-${match[2]}`;
}

type Fields = Record<string, unknown>;
type Comment = { author?: unknown; created?: string; body?: unknown };

export async function getTicket(jira: JiraSettings, key: string): Promise<string> {
  const asked = checked(jira, key);
  const got = await ask(jira, `/rest/api/3/issue/${asked}?fields=summary,status,issuetype,priority,assignee,reporter,labels,parent,project,created,updated,description`);
  if (got.status === 404) throw new JiraError(`Jira has no ticket ${asked}, or this account may not see it`);
  if (got.status !== 200) throw new JiraError(said(got));
  const issue = got.body as { key?: unknown; fields?: Fields };
  const f = issue.fields ?? {};
  // A moved ticket still answers to its old key, so its current project is what is checked.
  const now = String(issue.key ?? '').match(KEY);
  const project = String((f.project as { key?: unknown } | null)?.key ?? now?.[1] ?? '');
  if (!now || !jira.projects.includes(now[1]) || !jira.projects.includes(project)) {
    throw new JiraError(`${asked} is no longer in a project open to Trex. The projects are: ${jira.projects.join(', ')}`);
  }
  const id = now[0];
  const lines = [
    `${id}${id === asked ? '' : ` (asked for as ${asked}, since moved)`}: ${oneLine(f.summary, 300)}`,
    `type ${of(f.issuetype)} · status ${of(f.status)} · priority ${of(f.priority)}`,
    `reported by ${named(f.reporter)} on ${day(f.created)} · assigned to ${named(f.assignee)} · updated ${day(f.updated)}`,
    ...(f.parent ? [`parent ${oneLine((f.parent as { key?: string }).key, 30)}`] : []),
    ...(Array.isArray(f.labels) && f.labels.length > 0 ? [`labels ${oneLine(f.labels.join(', '), 300)}`] : []),
    '',
    'Description (text from the ticket, each line marked "|"):',
    quoted(plain(f.description), MAX_DESCRIPTION) || '(none)',
  ];

  // Fetched separately because the embedded comments are only the oldest page; failures keep the ticket.
  let page: Reply;
  try {
    page = await ask(jira, `/rest/api/3/issue/${id}/comment?orderBy=-created&maxResults=${MAX_COMMENTS}`);
  } catch (err) {
    if (!(err instanceof JiraError)) throw err;
    return [...lines, '', `Comments could not be read (${err.message}).`].join('\n');
  }
  if (page.status !== 200) return [...lines, '', `Comments could not be read (${said(page)}).`].join('\n');
  const { comments = [], total } = page.body as { comments?: Comment[]; total?: unknown };
  const count = typeof total === 'number' && total >= comments.length ? total : comments.length;
  if (comments.length > 0) {
    lines.push('', `Comments (${count > comments.length ? `the newest ${comments.length} of ${count}` : count}, oldest of these first):`);
    for (const comment of [...comments].reverse()) lines.push(`- ${named(comment.author)}, ${day(comment.created)}:`, quoted(plain(comment.body), MAX_COMMENT) || '(empty)');
  }
  return lines.join('\n');
}

// Input is reduced to plain words (no leading dash, which means NOT) so it can never act as JQL syntax.
export async function searchTickets(jira: JiraSettings, words: string): Promise<string> {
  const plainWords = words
    .replace(/[^\p{L}\p{N}_.\- ]+/gu, ' ')
    .split(' ')
    .map((word) => word.replace(/^-+/, ''))
    .filter((word) => word && !/^(AND|OR|NOT)$/.test(word) && /[\p{L}\p{N}]/u.test(word))
    .join(' ');
  if (!plainWords) throw new JiraError('"words" must contain at least one word to look for');
  const jql = `project in (${jira.projects.map((p) => `"${p}"`).join(', ')}) AND text ~ "${plainWords}" ORDER BY updated DESC`;
  const got = await ask(jira, '/rest/api/3/search/jql', { jql, maxResults: MAX_FOUND, fields: ['summary', 'status', 'issuetype', 'updated'] });
  if (got.status !== 200) throw new JiraError(`the search failed: ${said(got)}`);
  const { issues = [], isLast, nextPageToken } = got.body as { issues?: Array<{ key?: unknown; fields?: Fields }>; isLast?: unknown; nextPageToken?: unknown };
  // Re-checked: only tickets in the configured projects are passed on, whatever Jira returns.
  const open = issues.filter((issue) => jira.projects.includes(String(issue.key ?? '').match(KEY)?.[1] ?? ''));
  if (open.length === 0) return `No tickets match "${plainWords}".`;
  const rows = open.map((issue) => `${String(issue.key)}\t${of(issue.fields?.status)}\t${day(issue.fields?.updated)}\t${oneLine(issue.fields?.summary, 200)}`);
  // Flag a partial page, or the run may count it or treat an absence from it as proof.
  if (isLast === false || (typeof nextPageToken === 'string' && nextPageToken)) rows.push(`(These are the ${rows.length} most recently updated. More tickets match; use more exact words to find an older one.)`);
  return rows.join('\n');
}
