// Spreadsheets attached in Slack become a text copy a run can read: every sheet as CSV.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';

const data = mkdtempSync(join(tmpdir(), 'trex-sheets-'));
process.env.TREX_DATA_DIR = data;
const { spreadsheetToText } = await import('../../src/slack/spreadsheet.mts');
const { keepAttachments, attachmentsOf } = await import('../../src/slack/attachments.mts');
test.after(() => rmSync(data, { recursive: true, force: true }));

const fixture = (name: string) => readFileSync(new URL(`../fixtures/spreadsheets/${name}`, import.meta.url));

// The same rows written by openpyxl (.xlsx) and xlwt (.xls).
const RUNS = [
  'Test,Status,Duration (s),Started,Flaky',
  '"login, happy path",passed,12.5,2026-12-04,FALSE,,far column',
  '"checkout ""guest""",failed,3,2026-12-04 09:30:15,TRUE',
];

test('an .xlsx reads as CSV: quoting, dates, booleans, gaps, hidden sheets and unicode kept', () => {
  const text = spreadsheetToText('runs.xlsx', fixture('runs.xlsx'));
  assert.match(text, /^Spreadsheet: runs\.xlsx, 3 sheets/);
  assert.ok(text.includes(['## Sheet 1: Runs · 7 rows × 7 columns', ...RUNS, '"multi\nline",skipped,0.3', '', '', 'after a gap'].join('\n')), text);
  assert.ok(text.includes('## Sheet 2: Secret (hidden) · 1 rows × 1 columns\nünïcödé ✓ 日本'));
  assert.ok(text.includes('## Sheet 3: Empty · 0 rows × 0 columns\n(empty)'));
});

test('an .xls (Excel 97-2003) reads the same way, numbers stored as RK or doubles alike', () => {
  const text = spreadsheetToText('runs.xls', fixture('runs.xls'));
  assert.ok(text.includes(['## Sheet 1: Runs · 7 rows × 9 columns', `${RUNS[0]}`, `${RUNS[1]},-42,0.001`, RUNS[2], '"multi\nline",skipped,123456789'].join('\n')), text);
  assert.ok(text.includes('## Sheet 2: Unicode · 1 rows × 1 columns\nünïcödé ✓ 日本'));
});

test('an .xls whose shared strings run on into CONTINUE records, mixing one- and two-byte text, reads whole', () => {
  const lines = spreadsheetToText('big.xls', fixture('big.xls')).split('\n');
  assert.equal(lines[2], '## Sheet 1: Big · 700 rows × 3 columns');
  for (const i of [0, 1, 350, 699]) {
    assert.equal(lines[3 + i], `row ${i} ${'x'.repeat(i % 37)},行 ${i} ✓ ${'é'.repeat(i % 23)},${i * 1.5}`);
  }
});

// A zip of the given parts, deflated, as an .xlsx is.
function zip(parts: Record<string, Buffer>, claimed?: number): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const packed = deflateRawSync(content);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(claimed ?? content.length, 22);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(claimed ?? content.length, 24);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    central.push(entry, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

test('a zip bomb, honest or lying about its size, is refused without being unpacked whole', () => {
  const huge = Buffer.alloc(100 * 1024 * 1024);
  assert.throws(() => spreadsheetToText('bomb.xlsx', zip({ 'xl/workbook.xml': huge })), /unpacks to more than I read/);
  assert.throws(() => spreadsheetToText('liar.xlsx', zip({ 'xl/workbook.xml': huge }, 100)), /unpacks to more than I read/);
});

test('what is not a spreadsheet is refused with a reason, and tab-separated text named .xls passes as it is', () => {
  assert.throws(() => spreadsheetToText('a.xlsx', Buffer.alloc(0)), /empty or damaged/);
  assert.throws(() => spreadsheetToText('a.xls', Buffer.from('<html><body>Sign in to Slack</body></html>')), /HTML page/);
  assert.throws(() => spreadsheetToText('a.xlsx', zip({ 'word/document.xml': Buffer.from('<w/>') })), /no workbook/);
  assert.throws(() => spreadsheetToText('a.xls', Buffer.concat([fixture('runs.xls').subarray(0, 512), Buffer.alloc(100)])), /damaged/);
  assert.match(spreadsheetToText('export.xls', Buffer.from('id\tname\n1\tAda\n')), /plain text with a spreadsheet name, kept as it is\)\n\nid\tname\n1\tAda/);
});

test('a kept spreadsheet comes with its text copy; one that cannot be read is refused and nothing is kept', async () => {
  const bytes = fixture('runs.xlsx');
  const got = await keepAttachments('t-sheets', [
    { id: 'F1', name: 'Q4 runs.xlsx', size: bytes.length, url: 'https://files.slack.com/1' },
    { id: 'F2', name: 'broken.xls', size: 10, url: 'https://files.slack.com/2' },
  ], async (url) => (url.endsWith('/1') ? bytes : Buffer.from('<html>nope</html>')));
  assert.deepEqual(got.kept, ['F1-Q4-runs.xlsx', 'F1-Q4-runs.xlsx.txt']);
  assert.equal(got.refused.length, 1);
  assert.equal(got.refused[0].name, 'broken.xls');
  const dir = attachmentsOf('t-sheets');
  assert.deepEqual(readdirSync(dir).sort(), ['F1-Q4-runs.xlsx', 'F1-Q4-runs.xlsx.txt']);
  assert.match(readFileSync(join(dir, 'F1-Q4-runs.xlsx.txt'), 'utf8'), /"login, happy path",passed/);
  assert.ok(!existsSync(join(dir, 'F2-broken.xls')));
  // Slack may deliver the message twice: the second time keeps the same two names.
  const again = await keepAttachments('t-sheets', [{ id: 'F1', name: 'Q4 runs.xlsx', size: bytes.length, url: 'https://files.slack.com/1' }], async () => assert.fail('downloaded twice'));
  assert.deepEqual(again.kept, ['F1-Q4-runs.xlsx', 'F1-Q4-runs.xlsx.txt']);
});
