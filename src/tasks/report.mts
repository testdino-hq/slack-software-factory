// Self-contained HTML test report; run text is always escaped, never passed as HTML, and the CSP forbids scripts.
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

// content must already be cleaned of passwords.
export type Evidence = { name: string; content: string };

type ReportParts = {
  title: string;
  markdown: string;
  pictures: string[];
  evidence?: Evidence[];
  details: string[]; // short facts for the page header: thread, run, when
  leftOut: number; // files the run kept that are not in the page
};

// Only the tail of each text is shown, since that is where a failure is said.
const EVIDENCE_LINES = 300;
const EVIDENCE_CHARS = 60_000;
const EVIDENCE_TOTAL = 600_000;

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const anchorOf = (name: string): string => `picture-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
const evidenceAnchorOf = (name: string): string => `file-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

// Escapes first, then adds only code/strong/em and links to in-page files; web addresses stay text.
function inline(text: string, pictures: Set<string>, files: Map<string, string> = new Map()): string {
  let out = escape(text);
  out = out.replace(/`([^`]+)`/g, (_, code: string) => `<code>${code}</code>`);
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  for (const name of pictures) {
    const shown = escape(name);
    out = out.split(shown).join(`<a href="#${anchorOf(name)}">${shown}</a>`);
  }
  // Longest whole names first, so a name inside another links as the longer one.
  for (const [name, anchor] of [...files].sort(([a], [b]) => b.length - a.length)) {
    const shown = escape(name);
    const whole = new RegExp(`(?<![\\w.-])${shown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w|</a>)`, 'g');
    out = out.replace(whole, `<a href="#${anchor}">${shown}</a>`);
  }
  return out;
}

function layOut(markdown: string, pictures: Set<string>, files: Map<string, string> = new Map()): string {
  const lines = markdown.replace(/\r/g, '').split('\n');
  const html: string[] = [];
  let i = 0;
  const isRow = (line: string): boolean => /^\s*\|.*\|\s*$/.test(line);
  const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
    } else if (/^```/.test(line)) {
      const body: string[] = [];
      for (i += 1; i < lines.length && !/^```/.test(lines[i]); i += 1) body.push(lines[i]);
      i += 1;
      html.push(`<pre>${escape(body.join('\n'))}</pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min((line.match(/^#+/) ?? ['#'])[0].length + 1, 4);
      html.push(`<h${level}>${inline(line.replace(/^#+\s*/, ''), pictures, files)}</h${level}>`);
      i += 1;
    } else if (isRow(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && isRow(lines[i]); i += 1) rows.push(cells(lines[i]));
      html.push(`<table><thead><tr>${head.map((cell) => `<th>${inline(cell, pictures, files)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell, pictures, files)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      for (; i < lines.length && (/^\s*([-*•]|\d+[.)])\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length > 0)); i += 1) {
        if (/^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) items.push(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, ''));
        else items[items.length - 1] += ` ${lines[i].trim()}`;
      }
      html.push(`<${ordered ? 'ol' : 'ul'}>${items.map((item) => `<li>${inline(item, pictures, files)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`);
    } else {
      const text: string[] = [];
      for (; i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s|\s*([-*•]|\d+[.)])\s+)/.test(lines[i]) && !isRow(lines[i]); i += 1) text.push(lines[i].trim());
      if (text.length === 0) text.push(lines[i++]);
      html.push(`<p>${inline(text.join(' '), pictures, files)}</p>`);
    }
  }
  return html.join('\n');
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; color: #1c1c1c; background: #fafaf8; }
  h1 { font-size: 26px; margin: 0 0 4px; } h2 { font-size: 21px; margin-top: 34px; border-bottom: 1px solid #ddd; padding-bottom: 6px; } h3 { font-size: 18px; margin-top: 26px; } h4 { font-size: 16px; }
  .made { color: #666; font-size: 13px; margin-bottom: 28px; }
  table { border-collapse: collapse; width: 100%; margin: 14px 0; font-size: 15px; } th, td { border: 1px solid #d8d8d4; padding: 8px 10px; text-align: left; vertical-align: top; } th { background: #efefea; }
  code, pre { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: #eeeee8; border-radius: 4px; } code { padding: 1px 5px; } pre { padding: 12px; overflow-x: auto; }
  a { color: #1a5fb4; }
  figure { margin: 28px 0; } figure img { max-width: 100%; border: 1px solid #ccc; border-radius: 6px; display: block; } figcaption { font: 13px ui-monospace, Menlo, monospace; color: #555; margin-bottom: 6px; }
  .note { color: #8a5a00; font-size: 14px; }
  @media (prefers-color-scheme: dark) { body { color: #e6e6e6; background: #161616; } th { background: #262626; } th, td { border-color: #3a3a3a; } code, pre { background: #262626; } h2 { border-color: #3a3a3a; } .made, figcaption { color: #9a9a9a; } a { color: #78aeed; } figure img { border-color: #444; } }
details { margin: 10px 0; border: 1px solid #d8d8d4; border-radius: 6px; padding: 6px 12px; }
details > summary { cursor: pointer; }
details > pre { white-space: pre-wrap; word-break: break-word; font-size: 12px; max-height: 600px; overflow: auto; padding: 8px; }
`;

export function reportPage(parts: ReportParts): string {
  const shown = parts.pictures.filter((path) => MIME[extname(path).toLowerCase()] !== undefined);
  const names = new Set(shown.map((path) => basename(path)));
  // Anchors are deduplicated, since two names can slug alike.
  const anchors = new Map<string, string>();
  for (const file of parts.evidence ?? []) {
    const base = evidenceAnchorOf(file.name);
    let anchor = base;
    for (let n = 2; [...anchors.values()].includes(anchor); n += 1) anchor = `${base}-${n}`;
    anchors.set(file.name, anchor);
  }
  let budget = EVIDENCE_TOTAL;
  const sections: string[] = [];
  let unshown = 0;
  for (const file of parts.evidence ?? []) {
    const text = file.content.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const lines = text.split('\n');
    let tail = lines.slice(-EVIDENCE_LINES).join('\n');
    // Never cut through a surrogate pair.
    if (tail.length > EVIDENCE_CHARS) tail = tail.slice(-EVIDENCE_CHARS).replace(/^[\udc00-\udfff]/, '');
    if (tail.length > budget) {
      unshown += 1;
      continue;
    }
    budget -= tail.length;
    const cut = tail.length < text.length ? (tail.includes('\n') || lines.length > 1 ? ` · its last ${tail.split('\n').length} of ${lines.length} lines` : ' · its end') : ` · ${lines.length} line${lines.length === 1 ? '' : 's'}`;
    sections.push(`<details id="${anchors.get(file.name)}"><summary><code>${escape(file.name)}</code>${cut}</summary><pre>${escape(tail)}</pre></details>`);
  }
  const figures = shown.map((path) => {
    const name = basename(path);
    return `<figure id="${anchorOf(name)}"><figcaption>${escape(name)}</figcaption><img alt="${escape(name)}" src="data:${MIME[extname(path).toLowerCase()]};base64,${readFileSync(path).toString('base64')}"></figure>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(parts.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${escape(parts.title)}</h1>
<div class="made">${parts.details.map(escape).join(' · ')}</div>
${layOut(parts.markdown, names, anchors)}
${figures.length > 0 ? `<h2>Screenshots</h2>\n${figures.join('\n')}` : ''}
${sections.length > 0 ? `<h2>Evidence</h2>\n<p class="note">What the run kept, as it was written (passwords and tokens taken out). Open one to read it.</p>\n${sections.join('\n')}` : ''}
${parts.leftOut + unshown > 0 ? `<p class="note">${parts.leftOut + unshown} more file${parts.leftOut + unshown === 1 ? ' was' : 's were'} kept by the run and ${parts.leftOut + unshown === 1 ? 'is' : 'are'} not in this page.</p>` : ''}
</body>
</html>
`;
}

// First sentence, minus a greeting and the space a removed mention leaves ("Hey , can you test…").
export function titleOf(request: string): string {
  const plain = request.replace(/^(?:hey|hi|hello)(?![\w-])[\s,!.:]*/i, '').replace(/\s+([,.!?;:])/g, '$1').trim() || request.trim() || 'a test of the product';
  // A sentence ends where the next begins with a capital, so "e.g. with" and "U.S. flow" do not end it.
  const first = /^.+?[.?!](?=\s+[A-Z]|$)/.exec(plain)?.[0] ?? plain;
  const title = first.charAt(0).toUpperCase() + first.slice(1);
  return [...title].length > 90 ? `${[...title].slice(0, 90).join('')}…` : title;
}
