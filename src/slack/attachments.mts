// Slack attachments, kept per thread in a folder every run there may read and none may write.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { extname, join } from 'node:path';
import { PATHS } from '../core/config.mts';
import { SPREADSHEETS, spreadsheetToText } from './spreadsheet.mts';

export type SlackFile = { id: string; name: string; mimetype?: string; size?: number; url?: string };
// Throws with a reason fit to show the person.
export type Download = (url: string, maxBytes: number) => Promise<Uint8Array>;

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILES = 10;
// No HTML: a real HTML file could not be told apart from Slack's sign-in page for a refused download.
const TEXT = new Set(['.txt', '.log', '.md', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.xml', '.sql', '.ini', '.toml', '.conf', '.cfg', '.properties', '.har',
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.go', '.py', '.rb', '.java', '.kt', '.cs', '.php', '.rs', '.sh', '.css', '.scss', '.graphql', '.proto', '.diff', '.patch']);
const PICTURES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const readable = (file: SlackFile): boolean => {
  const ext = extname(file.name).toLowerCase();
  return TEXT.has(ext) || PICTURES.has(ext) || SPREADSHEETS.has(ext) || ext === '.pdf' || (!ext && (file.mimetype ?? '').startsWith('text/'));
};

// A spreadsheet is kept beside a text copy of its sheets, the one a run can read.
export const textCopyOf = (kept: string): string => `${kept}.txt`;

export const attachmentsOf = (threadId: string): string => join(PATHS.attachments, threadId);

// Prefixed with the Slack id so two files never collide; unusual characters become dashes.
function keptName(file: SlackFile): string {
  const ext = extname(file.name).toLowerCase().replace(/[^a-z0-9.]/g, '');
  const stem = file.name.slice(0, file.name.length - extname(file.name).length).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 80) || 'file';
  return `${file.id.replace(/[^A-Za-z0-9]/g, '')}-${stem}${ext}`;
}

export function attachedTo(threadId: string): string[] {
  const dir = attachmentsOf(threadId);
  return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith('.')).sort() : [];
}

// Written under a hidden name and renamed when whole, so a half-written file is never listed.
export async function keepAttachments(threadId: string, files: SlackFile[], download: Download): Promise<{ kept: string[]; refused: Array<{ name: string; why: string }> }> {
  const write = (path: string, bytes: Uint8Array) => {
    const part = `${path}.part-${process.pid}`.replace(/([^/]+)$/, '.$1');
    try {
      const fd = openSync(part, 'wx', 0o600);
      try {
        writeSync(fd, bytes);
      } finally {
        closeSync(fd);
      }
      renameSync(part, path);
    } finally {
      rmSync(part, { force: true });
    }
  };
  const dir = attachmentsOf(threadId);
  const outcomes = await Promise.all(files.map(async (file, n): Promise<{ kept: string[] } | { name: string; why: string }> => {
    const name = String(file.name || 'file');
    if (n >= MAX_FILES) return { name, why: `only the first ${MAX_FILES} files of a message are read` };
    if (!readable(file)) return { name, why: 'not a kind of file I can read (text, code, logs, CSV, JSON, spreadsheets, pictures and PDFs are)' };
    if ((file.size ?? 0) > MAX_FILE_BYTES) return { name, why: `larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB` };
    if (!file.url) return { name, why: 'Slack gave no way to download it' };
    const kept = keptName(file);
    const target = join(dir, kept);
    const spreadsheet = SPREADSHEETS.has(extname(kept));
    const names = spreadsheet ? [kept, textCopyOf(kept)] : [kept];
    // Slack may deliver a message twice.
    if (existsSync(target)) return { kept: names };
    try {
      const bytes = await download(file.url, MAX_FILE_BYTES);
      // Read before anything is kept, so a spreadsheet that cannot be read is refused whole.
      const text = spreadsheet ? spreadsheetToText(name, bytes) : undefined;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // The copy first: the original being there is what says the file was taken.
      if (text !== undefined) write(join(dir, textCopyOf(kept)), Buffer.from(text, 'utf8'));
      write(target, bytes);
      return { kept: names };
    } catch (err) {
      return { name, why: (err as Error).message.split('\n')[0].slice(0, 160) };
    }
  }));
  return {
    kept: outcomes.flatMap((outcome) => ('kept' in outcome ? outcome.kept : [])),
    refused: outcomes.flatMap((outcome) => ('why' in outcome ? [outcome] : [])),
  };
}
