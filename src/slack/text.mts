// Slack message text to a question, and Markdown answers to Slack's mrkdwn.

export function questionFrom(text: string, botUserId: string): string {
  return text
    .replaceAll(`<@${botUserId}>`, ' ')
    .replace(/<(https?:[^|>]+)\|[^>]*>/g, '$1') // <url|label> -> url
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<mailto:([^|>]+)(?:\|[^>]*)?>/g, '$1') // <mailto:a@b|a@b> -> a@b
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function toSlackText(markdown: string): string {
  let inFence = false;
  // Stripped because formatLine uses two control characters as internal markers.
  return withoutTables(markdown.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').split('\n'))
    .map((line) => {
      if (line.trimStart().startsWith('```')) {
        inFence = !inFence;
        // Slack would show a fence's language name as part of the code.
        return '```';
      }
      return inFence ? escape(line) : formatLine(line);
    })
    .join('\n');
}

// Slack has no tables, so each row becomes a bullet of its first cell with "column: value" lines under it.
const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function withoutTables(lines: string[]): string[] {
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('```')) inFence = !inFence;
    if (inFence || !ROW.test(lines[i]) || !RULE.test(lines[i + 1] ?? '') || !lines[i + 1].includes('|')) {
      out.push(lines[i]);
      continue;
    }
    const headers = cells(lines[i]);
    i += 1;
    while (ROW.test(lines[i + 1] ?? '')) {
      i += 1;
      const [first = '', ...rest] = cells(lines[i]);
      out.push(`- ${/^\*\*.*\*\*$/.test(first) || !first ? first : `**${first}**`}`);
      const values = rest.map((value, n) => (value ? `${headers[n + 1] ? `${headers[n + 1]}: ` : ''}${value}` : '')).filter(Boolean);
      if (values.length > 0) out.push(`    ${values.join(' · ')}`);
    }
  }
  return out;
}

// A bar inside a code span, or escaped with a backslash, is part of the cell.
function cells(row: string): string[] {
  const found: string[] = [];
  let cell = '';
  let inCode = false;
  const text = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char === '`') inCode = !inCode;
    if (char === '\\' && text[at + 1] === '|') {
      cell += '|';
      at += 1;
    } else if (char === '|' && !inCode) {
      found.push(cell.trim());
      cell = '';
    } else cell += char;
  }
  return [...found, cell.trim()];
}

const HELD = '\u0000';
const BOLD = '\u0001';

// Code spans and links are held aside so emphasis spanning them (**see `file.ts` here**) still matches.
function formatLine(line: string): string {
  const held: string[] = [];
  const hold = (text: string): string => `${HELD}${held.push(text) - 1}${HELD}`;
  let out = line
    .replace(/`[^`]*`/g, (code) => hold(escape(code)))
    // A URL containing Slack link syntax or a held code span is not a link and is escaped with the rest.
    .replace(new RegExp(`\\[([^\\]]+)\\]\\((https?:[^)\\s<>|${HELD}]+)\\)`, 'g'), (_, label: string, url: string) => hold(`<${escape(url)}|${escape(label)}>`));
  out = escape(out)
    .replace(/\*\*(.+?)\*\*/g, `${BOLD}$1${BOLD}`)
    .replace(/__(.+?)__/g, `${BOLD}$1${BOLD}`)
    .replace(/~~(.+?)~~/g, '~$1~')
    // Single asterisks mean bold in Slack, so Markdown *italic* becomes _italic_.
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, '$1_$2_')
    .replace(/^(\s*)#{1,6}\s+(.*)$/, (_, indent: string, title: string) => `${indent}${BOLD}${title.replaceAll(BOLD, '')}${BOLD}`)
    // Slack does not render "- " as a bullet.
    .replace(/^(\s*)[-*]\s+/, '$1• ')
    .replaceAll(BOLD, '*');
  // Twice: a link's label can itself hold a code span.
  for (let pass = 0; pass < 2; pass += 1) out = out.replace(new RegExp(`${HELD}(\\d+)${HELD}`, 'g'), (_, i: string) => held[Number(i)] ?? '');
  return out;
}

// Slack parses these as markup even inside code, so an unescaped "<!channel>" would notify the channel.
export const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Splits at line ends; a code block cut in two is closed in one part and reopened in the next.
export function chunk(text: string, maxChars: number): string[] {
  // Leaves room for a closing and a reopening fence.
  const room = maxChars - 8;
  const parts: string[] = [];
  let current: string[] = [];
  let size = 0;
  let inFence = false;
  const flush = (): void => {
    if (current.length === 0) return;
    parts.push((inFence ? [...current, '```'] : current).join('\n'));
    current = inFence ? ['```'] : [];
    size = inFence ? 4 : 0;
  };
  for (const whole of text.split('\n')) {
    for (const line of whole.length > room ? (whole.match(new RegExp(`[\\s\\S]{1,${room}}`, 'g')) ?? []) : [whole]) {
      if (size + line.length + 1 > room) flush();
      current.push(line);
      size += line.length + 1;
    }
    if (whole.trimStart().startsWith('```')) inFence = !inFence;
  }
  inFence = false;
  flush();
  return parts.filter((part) => part.trim() !== '' && part.trim() !== '```');
}
