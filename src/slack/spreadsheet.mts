// Spreadsheets attached in Slack, turned into text a run can read: every sheet as CSV.
// Reads .xlsx/.xlsm (zipped XML) and .xls (Excel 97-2003, BIFF8) with nothing but node:zlib, so
// no parser of untrusted files is added as a dependency. Formulas show their last saved values.
import { inflateRawSync } from 'node:zlib';

export const SPREADSHEETS = new Set(['.xlsx', '.xlsm', '.xls']);

const MAX_ENTRY_BYTES = 64 * 1024 * 1024; // one unzipped part; also the zip-bomb guard
const MAX_TOTAL_BYTES = 160 * 1024 * 1024; // every unzipped part together
const MAX_ROWS = 20_000; // per sheet
const MAX_COLS = 200;
const MAX_TEXT_CHARS = 2 * 1024 * 1024; // the whole text copy

type Cell = string | number | boolean | { date: number };
type Sheet = { name: string; hidden: boolean; rows: Map<number, Map<number, Cell>> };
type Book = { sheets: Sheet[]; date1904: boolean };

// Throws with a reason fit to show the person.
export function spreadsheetToText(fileName: string, bytes: Uint8Array): string {
  try {
    return convert(fileName, bytes);
  } catch (err) {
    // A read past the end of a cut-short file says nothing a person can use.
    if (err instanceof RangeError || err instanceof TypeError) throw new Error('the spreadsheet is damaged or cut short');
    throw err;
  }
}

function convert(fileName: string, bytes: Uint8Array): string {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < 8) throw new Error('the spreadsheet is empty or damaged');
  let book: Book;
  if (data.subarray(0, 8).equals(CFB_MAGIC)) {
    // A password-protected .xlsx is an OLE file holding an encrypted package.
    if (cfbStreams(data).has('encryptedpackage')) throw new Error('the spreadsheet is password-protected');
    book = readXls(data);
  } else if (data.readUInt32LE(0) === 0x04034b50) {
    book = readXlsx(data);
  } else if (!data.includes(0) && !/^\s*</.test(data.subarray(0, 512).toString('utf8'))) {
    // Some systems export tab- or comma-separated text with an .xls name; it is already text.
    return `Spreadsheet: ${fileName} (plain text with a spreadsheet name, kept as it is)\n\n${data.toString('utf8').slice(0, MAX_TEXT_CHARS)}`;
  } else {
    throw new Error('not a spreadsheet Excel or I can read (an HTML page with a spreadsheet name, or a damaged file)');
  }
  return render(fileName, book);
}

function render(fileName: string, book: Book): string {
  const out: string[] = [`Spreadsheet: ${fileName}, ${book.sheets.length} sheet${book.sheets.length === 1 ? '' : 's'}, each below as CSV (formulas show their last saved values; dates as YYYY-MM-DD).`];
  let size = out[0].length;
  for (const [n, sheet] of book.sheets.entries()) {
    const rowNumbers = [...sheet.rows.keys()].sort((a, b) => a - b);
    let width = 0;
    for (const row of sheet.rows.values()) for (const col of row.keys()) width = Math.max(width, col + 1);
    width = Math.min(width, MAX_COLS);
    const shown = rowNumbers.slice(0, MAX_ROWS);
    const lines: string[] = [];
    let last = rowNumbers.length > 0 ? -1 : 0;
    for (const r of shown) {
      // Blank rows between filled ones are kept, so row positions still line up with Excel's.
      for (let gap = last + 1; gap < r && gap - last < 50; gap++) lines.push('');
      last = r;
      const row = sheet.rows.get(r)!;
      const cells: string[] = [];
      for (let c = 0; c < width; c++) cells.push(csvField(formatCell(row.get(c), book.date1904)));
      while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
      lines.push(cells.join(','));
    }
    const head = `\n## Sheet ${n + 1}: ${sheet.name}${sheet.hidden ? ' (hidden)' : ''} · ${rowNumbers.length > 0 ? rowNumbers[rowNumbers.length - 1] + 1 : 0} rows × ${width} columns`;
    const note = rowNumbers.length > MAX_ROWS ? `\n[cut: only the first ${MAX_ROWS} filled rows of ${rowNumbers.length} are shown]` : '';
    const body = lines.length > 0 ? lines.join('\n') : '(empty)';
    const block = `${head}\n${body}${note}`;
    if (size + block.length > MAX_TEXT_CHARS) {
      out.push(`${head}\n${body.slice(0, Math.max(0, MAX_TEXT_CHARS - size - head.length))}\n[cut: the text copy stops at ${MAX_TEXT_CHARS / (1024 * 1024)} MB; ${book.sheets.length - n - 1} more sheet(s) not shown]`);
      break;
    }
    out.push(block);
    size += block.length;
  }
  return `${out.join('\n')}\n`;
}

function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function formatCell(cell: Cell | undefined, date1904: boolean): string {
  if (cell === undefined) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE';
  if (typeof cell === 'number') return Number.isFinite(cell) ? String(Number(cell.toPrecision(15))) : '';
  return excelDate(cell.date, date1904);
}

function excelDate(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return String(serial);
  // Excel counts 1900 as a leap year: serials from 61 on are one day ahead of the calendar.
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : serial < 61 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const ms = Math.round(serial * 86400) * 1000;
  const iso = new Date(epoch + ms).toISOString();
  const day = Math.floor(serial);
  const time = iso.slice(11, 19);
  if (day === 0 && !date1904) return time;
  return serial === day ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time}`;
}

// Built-in number formats that are dates or times.
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);
function isDateFormat(id: number, code: string | undefined): boolean {
  if (code === undefined) return DATE_FORMATS.has(id);
  // Quoted text, escapes and [colour]/[$-locale] parts say nothing about dates.
  const bare = code.replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/\[[^\]]*\]/g, '').split(';')[0];
  return /[dmyhs]/i.test(bare) && !/^[#0.,%\s]*$/.test(bare);
}

// ---------- .xlsx: a zip of XML parts ----------

function unzip(data: Buffer): Map<string, () => Buffer> {
  // The end-of-directory record sits in the last 64 KB + 22 bytes.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('the spreadsheet is damaged (no zip directory)');
  const count = data.readUInt16LE(eocd + 10);
  let at = data.readUInt32LE(eocd + 16);
  const entries = new Map<string, () => Buffer>();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw new Error('the spreadsheet is damaged (bad zip directory)');
    const method = data.readUInt16LE(at + 10);
    const packed = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extra = data.readUInt16LE(at + 30);
    const comment = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42);
    const name = data.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extra + comment;
    entries.set(name.replace(/^\/+/, ''), () => {
      if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new Error('the spreadsheet is damaged (bad zip entry)');
      const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
      const raw = data.subarray(start, start + packed);
      if (size > MAX_ENTRY_BYTES || (total += size) > MAX_TOTAL_BYTES) throw new Error('the spreadsheet unpacks to more than I read');
      if (method === 0) return raw;
      if (method !== 8) throw new Error('the spreadsheet uses a zip compression I cannot read');
      // The size check above trusts the directory; this cap holds whatever the data says.
      try {
        return inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch (err) {
        throw new Error((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? 'the spreadsheet unpacks to more than I read' : 'the spreadsheet is damaged (a part will not unpack)');
      }
    });
  }
  return entries;
}

function unescapeXml(text: string): string {
  return text
    .replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => {
      if (e === 'lt') return '<';
      if (e === 'gt') return '>';
      if (e === 'amp') return '&';
      if (e === 'quot') return '"';
      if (e === 'apos') return "'";
      const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    // OOXML writes control characters as _xHHHH_.
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1]) : undefined;
};

// The text of every <t> in a string item, leaving out phonetic guides.
const itemText = (xml: string): string =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)].map((m) => unescapeXml(m[1] ?? '')).join('');

function colIndex(ref: string): number {
  let col = 0;
  for (const ch of ref) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) break;
    col = col * 26 + (code - 64);
  }
  return col - 1;
}

function readXlsx(data: Buffer): Book {
  const parts = unzip(data);
  const text = (name: string): string | undefined => parts.get(name)?.().toString('utf8');
  const workbook = text('xl/workbook.xml');
  if (workbook === undefined) throw new Error('not a spreadsheet (no workbook inside the zip)');
  const date1904 = /<workbookPr\b[^>]*\bdate1904="(1|true)"/.test(workbook);

  const targets = new Map<string, string>();
  for (const m of (text('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`.replace(/\/\.\//g, '/'));
  }
  const shared = [...(text('xl/sharedStrings.xml') ?? '').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => itemText(m[1] ?? ''));

  const styles = text('xl/styles.xml') ?? '';
  const codes = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\b[^>]*>/g)) codes.set(Number(attr(m[0], 'numFmtId')), attr(m[0], 'formatCode') ?? '');
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '';
  const dateStyle = [...xfs.matchAll(/<xf\b[^>]*>/g)].map((m) => {
    const id = Number(attr(m[0], 'numFmtId') ?? 0);
    return isDateFormat(id, codes.get(id));
  });

  const sheets: Sheet[] = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const rid = attr(m[0], 'r:id') ?? [...m[0].matchAll(/\s[\w]+:id="([^"]*)"/g)][0]?.[1];
    const path = rid ? targets.get(rid) : undefined;
    const xml = path ? text(path.replace(/\/[^/]+\/\.\.\//g, '/')) : undefined;
    // Chart sheets and dialog sheets have no cells.
    if (xml === undefined || !/<sheetData\b/.test(xml)) continue;
    const rows = new Map<number, Map<number, Cell>>();
    let nextRow = 0;
    for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const r = Number(attr(row[1], 'r') ?? nextRow + 1) - 1;
      nextRow = r + 1;
      let nextCol = 0;
      for (const c of (row[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(c[1], 'r');
        const col = ref ? colIndex(ref) : nextCol;
        nextCol = col + 1;
        const inner = c[2] ?? '';
        const type = attr(c[1], 't') ?? 'n';
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let cell: Cell | undefined;
        if (type === 'inlineStr') cell = itemText(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '');
        else if (v === undefined) cell = undefined;
        else if (type === 's') cell = shared[Number(v)] ?? '';
        else if (type === 'b') cell = v.trim() === '1';
        else if (type === 'str' || type === 'e' || type === 'd') cell = unescapeXml(v);
        else {
          const num = Number(v);
          cell = Number.isNaN(num) ? unescapeXml(v) : dateStyle[Number(attr(c[1], 's') ?? 0)] ? { date: num } : num;
        }
        if (cell === undefined || cell === '') continue;
        if (!rows.has(r)) rows.set(r, new Map());
        rows.get(r)!.set(col, cell);
      }
    }
    sheets.push({ name: attr(m[0], 'name') ?? `Sheet${sheets.length + 1}`, hidden: /state="(hidden|veryHidden)"/.test(m[0]), rows });
  }
  return { sheets, date1904 };
}

// ---------- .xls: BIFF8 records in an OLE compound file ----------

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const END_OF_CHAIN = 0xfffffffe;

// Every stream of an OLE compound file by lower-cased name, read on demand.
function cfbStreams(data: Buffer): Map<string, () => Buffer> {
  if (data.length < 512) throw new Error('the spreadsheet is damaged (too short)');
  const shift = data.readUInt16LE(0x1e);
  const miniShift = data.readUInt16LE(0x20);
  if ((shift !== 9 && shift !== 12) || miniShift !== 6) throw new Error('the spreadsheet is damaged (bad header)');
  const sectorSize = 1 << shift;
  const sectors = Math.ceil((data.length - sectorSize) / sectorSize);
  const sector = (n: number): Buffer => {
    if (n < 0 || n >= sectors) throw new Error('the spreadsheet is damaged (sector out of range)');
    return data.subarray((n + 1) * sectorSize, (n + 2) * sectorSize);
  };
  const perSector = sectorSize / 4;

  // Where the allocation table lives: 109 places in the header, the rest in a chain of DIFAT sectors.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) fatSectors.push(data.readUInt32LE(0x4c + i * 4));
  for (let next = data.readUInt32LE(0x44), guard = 0; next < END_OF_CHAIN && guard < sectors; guard++) {
    const s = sector(next);
    for (let i = 0; i < perSector - 1; i++) fatSectors.push(s.readUInt32LE(i * 4));
    next = s.readUInt32LE((perSector - 1) * 4);
  }
  const fat: number[] = [];
  for (const n of fatSectors.slice(0, data.readUInt32LE(0x2c))) {
    if (n >= END_OF_CHAIN) continue;
    const s = sector(n);
    for (let i = 0; i < perSector; i++) fat.push(s.readUInt32LE(i * 4));
  }
  const chain = (start: number, table: number[], read: (n: number) => Buffer): Buffer => {
    const out: Buffer[] = [];
    // A loop in the table would never end; no chain is longer than the table.
    for (let n = start, guard = 0; n < END_OF_CHAIN; n = table[n] ?? END_OF_CHAIN) {
      if (++guard > table.length) throw new Error('the spreadsheet is damaged (sector loop)');
      out.push(read(n));
    }
    return Buffer.concat(out);
  };

  const directory = chain(data.readUInt32LE(0x30), fat, sector);
  type Entry = { name: string; type: number; start: number; size: number };
  const entries: Entry[] = [];
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const nameBytes = Math.min(64, directory.readUInt16LE(at + 0x40));
    entries.push({
      name: directory.subarray(at, at + Math.max(0, nameBytes - 2)).toString('utf16le'),
      type: directory[at + 0x42],
      start: directory.readUInt32LE(at + 0x74),
      size: directory.readUInt32LE(at + 0x78),
    });
  }
  const root = entries.find((e) => e.type === 5);
  const cutoff = data.readUInt32LE(0x38);
  let mini: { stream: Buffer; fat: number[] } | undefined;
  const miniOf = () => {
    if (!mini) {
      const miniFat: number[] = [];
      const table = data.readUInt32LE(0x3c) < END_OF_CHAIN ? chain(data.readUInt32LE(0x3c), fat, sector) : Buffer.alloc(0);
      for (let i = 0; i + 4 <= table.length; i += 4) miniFat.push(table.readUInt32LE(i));
      mini = { stream: root ? chain(root.start, fat, sector) : Buffer.alloc(0), fat: miniFat };
    }
    return mini;
  };
  const streams = new Map<string, () => Buffer>();
  for (const e of entries) {
    if (e.type !== 2) continue;
    streams.set(e.name.toLowerCase(), () => {
      if (e.size > MAX_ENTRY_BYTES) throw new Error('the spreadsheet is larger than I read');
      if (e.size >= cutoff) return chain(e.start, fat, sector).subarray(0, e.size);
      const m = miniOf();
      return chain(e.start, m.fat, (n) => m.stream.subarray(n * 64, n * 64 + 64)).subarray(0, e.size);
    });
  }
  return streams;
}

// Reads a BIFF8 string whose characters may run on into CONTINUE records, each of which starts
// with a fresh flags byte saying whether the rest is one or two bytes a character.
class Reader {
  pos = 0;
  readonly data: Buffer;
  readonly breaks: number[];
  constructor(data: Buffer, breaks: number[]) {
    this.data = data;
    this.breaks = breaks;
  }
  u8(): number { return this.data[this.pos++]; }
  u16(): number { const v = this.data.readUInt16LE(this.pos); this.pos += 2; return v; }
  u32(): number { const v = this.data.readUInt32LE(this.pos); this.pos += 4; return v; }
  private nextBreak(): number { return this.breaks.find((b) => b > this.pos) ?? this.data.length; }
  // XLUnicodeRichExtendedString (rich = true) or XLUnicodeString.
  string(rich: boolean): string {
    const count = this.u16();
    const flags = this.u8();
    let wide = (flags & 1) !== 0;
    const runs = rich && flags & 8 ? this.u16() : 0;
    const ext = rich && flags & 4 ? this.u32() : 0;
    let out = '';
    let left = count;
    while (left > 0) {
      if (this.pos >= this.data.length) throw new Error('the spreadsheet is damaged (string runs past the end)');
      const room = this.nextBreak() - this.pos;
      const take = Math.min(left, Math.floor(room / (wide ? 2 : 1)));
      if (take > 0) {
        const bytes = this.data.subarray(this.pos, this.pos + take * (wide ? 2 : 1));
        out += wide ? bytes.toString('utf16le') : bytes.toString('latin1');
        this.pos += bytes.length;
        left -= take;
      }
      if (left > 0) wide = (this.u8() & 1) !== 0;
    }
    this.pos += runs * 4 + ext;
    return out;
  }
}

function rk(value: number): number {
  let num: number;
  if (value & 2) num = value >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(value & 0xfffffffc, 4);
    num = b.readDoubleLE(0);
  }
  return value & 1 ? num / 100 : num;
}

function readXls(data: Buffer): Book {
  const streams = cfbStreams(data);
  const workbook = streams.get('workbook')?.();
  if (!workbook) {
    if (streams.has('book')) throw new Error('the spreadsheet is in the Excel 5/95 format, which I cannot read (save it as .xlsx)');
    throw new Error('not a spreadsheet (no workbook inside)');
  }
  type Rec = { type: number; at: number; body: Buffer };
  const records: Rec[] = [];
  for (let at = 0; at + 4 <= workbook.length;) {
    const type = workbook.readUInt16LE(at);
    const length = workbook.readUInt16LE(at + 2);
    records.push({ type, at, body: workbook.subarray(at + 4, at + 4 + length) });
    at += 4 + length;
  }
  // A record with its CONTINUE records joined, and where each one began.
  const joined = (i: number): Reader => {
    const parts = [records[i].body];
    const breaks: number[] = [];
    let size = records[i].body.length;
    for (let j = i + 1; j < records.length && records[j].type === 0x003c; j++) {
      breaks.push(size);
      parts.push(records[j].body);
      size += records[j].body.length;
    }
    return new Reader(Buffer.concat(parts), breaks);
  };

  const shared: string[] = [];
  const formats = new Map<number, string>();
  const xfFormat: number[] = [];
  const bound: Array<{ name: string; offset: number; hidden: boolean; kind: number }> = [];
  let date1904 = false;
  for (const [i, rec] of records.entries()) {
    const b = rec.body;
    if (rec.type === 0x0809 && i > 0 && b.readUInt16LE(2) !== 0x0005) break; // the globals end at the first sheet
    if (rec.type === 0x002f) throw new Error('the spreadsheet is password-protected');
    if (rec.type === 0x0809 && b.readUInt16LE(0) !== 0x0600) throw new Error('the spreadsheet is in an old Excel format I cannot read (save it as .xlsx)');
    if (rec.type === 0x0022) date1904 = b.readUInt16LE(0) === 1;
    if (rec.type === 0x041e) {
      const r = new Reader(b, []);
      const id = r.u16();
      formats.set(id, r.string(false));
    }
    if (rec.type === 0x00e0) xfFormat.push(b.readUInt16LE(2));
    if (rec.type === 0x0085) {
      const r = new Reader(b, []);
      const offset = r.u32();
      const state = r.u8();
      const kind = r.u8();
      const count = r.u8();
      const wide = (r.u8() & 1) !== 0;
      const name = b.subarray(r.pos, r.pos + count * (wide ? 2 : 1)).toString(wide ? 'utf16le' : 'latin1');
      bound.push({ name, offset, hidden: (state & 3) !== 0, kind });
    }
    if (rec.type === 0x00fc) {
      const r = joined(i);
      r.u32();
      const unique = r.u32();
      for (let n = 0; n < unique && r.pos < r.data.length; n++) shared.push(r.string(true));
    }
  }
  const isDate = xfFormat.map((fmt) => isDateFormat(fmt, formats.get(fmt)));
  const value = (xf: number, num: number): Cell => (isDate[xf] ? { date: num } : num);

  const sheets: Sheet[] = [];
  for (const sheet of bound) {
    if (sheet.kind !== 0) continue; // charts, macros and dialogs have no cells
    let i = records.findIndex((rec) => rec.at === sheet.offset);
    if (i < 0) continue;
    const rows = new Map<number, Map<number, Cell>>();
    const put = (r: number, c: number, cell: Cell) => {
      if (cell === '') return;
      if (!rows.has(r)) rows.set(r, new Map());
      rows.get(r)!.set(c, cell);
    };
    let formulaAt: [number, number] | undefined;
    for (i++; i < records.length && records[i].type !== 0x000a; i++) {
      const { type, body: b } = records[i];
      if (b.length < 6 && type !== 0x0207) continue;
      if (type === 0x00fd) put(b.readUInt16LE(0), b.readUInt16LE(2), shared[b.readUInt32LE(6)] ?? '');
      else if (type === 0x0203) put(b.readUInt16LE(0), b.readUInt16LE(2), value(b.readUInt16LE(4), b.readDoubleLE(6)));
      else if (type === 0x027e) put(b.readUInt16LE(0), b.readUInt16LE(2), value(b.readUInt16LE(4), rk(b.readInt32LE(6))));
      else if (type === 0x00bd) {
        const r = b.readUInt16LE(0);
        const first = b.readUInt16LE(2);
        for (let k = 0; 4 + k * 6 + 6 <= b.length - 2; k++) put(r, first + k, value(b.readUInt16LE(4 + k * 6), rk(b.readInt32LE(6 + k * 6))));
      } else if (type === 0x0204) {
        const r = new Reader(b, []);
        r.pos = 6;
        put(b.readUInt16LE(0), b.readUInt16LE(2), r.string(false));
      } else if (type === 0x0205) put(b.readUInt16LE(0), b.readUInt16LE(2), b[7] ? ERRORS[b[6]] ?? '#ERROR' : b[6] !== 0);
      else if (type === 0x0006) {
        const r = b.readUInt16LE(0);
        const c = b.readUInt16LE(2);
        if (b.readUInt16LE(12) !== 0xffff) put(r, c, value(b.readUInt16LE(4), b.readDoubleLE(6)));
        else if (b[6] === 0) formulaAt = [r, c]; // its text is in the STRING record that follows
        else if (b[6] === 1) put(r, c, b[8] !== 0);
        else if (b[6] === 2) put(r, c, ERRORS[b[8]] ?? '#ERROR');
      } else if (type === 0x0207 && formulaAt) {
        put(formulaAt[0], formulaAt[1], joined(i).string(false));
        formulaAt = undefined;
      }
    }
    sheets.push({ name: sheet.name, hidden: sheet.hidden, rows });
  }
  return { sheets, date1904 };
}

const ERRORS: Record<number, string> = { 0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!', 0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A' };
