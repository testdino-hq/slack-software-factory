// Files handed back through hand_back_file, and long code blocks moved out of answers into files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { trex, ROOT, sandbox, type Sandbox } from '../helpers/sandbox.mts';

const STUB = (text: string): string => `STUB64:${Buffer.from(text).toString('base64')}`;
const handing = (input: object): string => `STUB:tool hand_back_file ${STUB(JSON.stringify(input))}`;
const toolSaid = (out: string): string => out.match(/tool: ([^;]*)/)?.[1] ?? '';
const filesOf = (err: string): string[] => [...err.matchAll(/^\[file\] (.+)$/gm)].map((m) => m[1]);

test('a file a question hands back is attached to its answer, and only text kinds under a plain name are taken', () => {
  const box = sandbox();
  const run = trex(box, ['run', `make the email ${handing({ name: 'email.html', content: '<html><body>Hello</body></html>' })}`]);
  assert.equal(run.code, 0, run.err);
  assert.match(toolSaid(run.out), /email\.html will be attached to your reply/);
  const [file, ...more] = filesOf(run.err);
  assert.equal(more.length, 0);
  assert.equal(basename(file), 'email.html');
  assert.equal(readFileSync(file, 'utf8'), '<html><body>Hello</body></html>');
  assert.ok(file.startsWith(join(box.data, 'files')), 'in the folder the Slack gateway sends files from, which runs cannot write');

  const refusedFor = (input: object): string => toolSaid(trex(box, ['run', handing(input)]).out);
  assert.match(refusedFor({ name: '../escape.html', content: 'x' }), /must be a plain file name/);
  assert.match(refusedFor({ name: 'picture.svg', content: '<svg/>' }), /a \.svg cannot be handed back/, 'a picture that can hold a script');
  assert.match(refusedFor({ name: 'tool.exe', content: 'MZ' }), /a \.exe cannot be handed back/);
  assert.match(refusedFor({ name: 'empty.md', content: '' }), /must be the whole file/);
});

test('a reply holds a bounded number of files, and the same name replaces a file rather than adding one', () => {
  // The stand-in CLI makes one call a run, so the tool program is spoken to directly, as the CLI would.
  const box = sandbox();
  const program = join(ROOT, 'src', 'mcp', 'branches.mts');
  const folder = join(box.data, 'files', 'manual-1');
  const first = trex(box, ['run', 'a first question']);
  const bundle = first.err.match(/bundle=([0-9a-f]+)/)?.[1] as string;
  const said = callProgram(box, program, ['--bundle', bundle, '--handback', folder], [
    ...Array.from({ length: 10 }, (_, n) => ({ name: `part-${n}.txt`, content: `part ${n}` })),
    { name: 'part-10.txt', content: 'one too many' },
    { name: 'part-3.txt', content: 'part 3, again' },
    { name: 'huge.csv', content: 'x'.repeat(3 * 1024 * 1024) },
  ]);
  assert.match(said[10], /at most \d+ files can be handed back in one reply/);
  assert.match(said[11], /part-3\.txt will be attached/);
  assert.equal(readFileSync(join(folder, 'part-3.txt'), 'utf8'), 'part 3, again');
  assert.match(said[12], /may be at most \d+ KB: split a larger one into parts/);
});

test('a test run is not offered hand_back_file: a test hands back its report', () => {
  const box = sandbox();
  const credentialFile = join(box.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, 'CLAUDE_CODE_OAUTH_TOKEN=the-credential-of-the-test-0123456789\n');
  chmodSync(credentialFile, 0o600);
  const env = { TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, TREX_TEST_HOSTS: 'product.example', PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${box.env.PATH}` };
  const run = trex(box, ['run', `try the page STUB:sort-test ${handing({ name: 'notes.md', content: 'x' })}`], env);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /\[init\] .* test, stopped if quiet/, 'precondition: it ran as a test');
  assert.match(toolSaid(run.out), /there is no tool named hand_back_file here/);
});

test('Trex moves a long block of code out of an answer into an attached file, and leaves a short one', () => {
  const box = sandbox();
  const long = `\`\`\`html\n${Array.from({ length: 60 }, (_, n) => `<p>line ${n}</p>`).join('\n')}\n\`\`\``;
  const short = '```sh\nnpm test\n```';
  // Fences on lines of their own, as an answer writes them.
  const run = trex(box, ['run', `here is the page ${STUB(`\n${long}\n`)} and the command ${STUB(`\n${short}\n`)}`]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /_\(trex-answer-1\.html is attached\)_/);
  assert.doesNotMatch(run.out, /<p>line 30<\/p>/, 'the page is not in the words');
  assert.match(run.out, /```sh\nnpm test\n```/, 'a short block stays where it is');
  const moved = filesOf(run.err).find((file) => basename(file) === 'trex-answer-1.html') as string;
  assert.match(readFileSync(moved, 'utf8'), /^<p>line 0<\/p>\n[\s\S]*<p>line 59<\/p>\n$/);
});

function callProgram(box: Sandbox, program: string, args: string[], files: Array<{ name: string; content: string }>): string[] {
  const messages = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    ...files.map((file, n) => ({ jsonrpc: '2.0', id: n + 1, method: 'tools/call', params: { name: 'hand_back_file', arguments: file } })),
  ];
  const done = spawnSyncNode(box, program, args, messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
  const answers = done.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { id: number; result?: { content?: Array<{ text: string }> }; error?: { message: string } });
  return files.map((_, n) => {
    const answer = answers.find((a) => a.id === n + 1);
    return answer?.result?.content?.[0]?.text ?? answer?.error?.message ?? 'no answer';
  });
}

function spawnSyncNode(box: Sandbox, program: string, args: string[], input: string): string {
  return spawnSync(process.execPath, [program, ...args], { input, encoding: 'utf8', env: { ...box.env }, timeout: 20_000 }).stdout;
}

test('a file Trex moves out never replaces one the run made, a block that holds shorter fences moves whole, and an unclosed fence stays', () => {
  const box = sandbox();
  const page = Array.from({ length: 50 }, (_, n) => `line ${n}`).join('\n');
  const nested = `\`\`\`\`markdown\n# Guide\n\`\`\`js\nrun()\n\`\`\`\n${page}\n\`\`\`\``;
  // The stand-in makes the tool call it finds at the end of the message.
  const run = trex(box, ['run', `${STUB(`\n${nested}\n`)} and an open fence ${STUB('\n```\nnever closed\n')} ${handing({ name: 'trex-answer-1.md', content: 'the run made this' })}`]);
  assert.equal(run.code, 0, run.err);
  const files = filesOf(run.err);
  assert.equal(readFileSync(files.find((file) => basename(file) === 'trex-answer-1.md') as string, 'utf8'), 'the run made this', 'the run\'s own file is kept');
  const moved = files.find((file) => basename(file) === 'trex-answer-2.md') as string;
  assert.match(readFileSync(moved, 'utf8'), /^# Guide\n```js\nrun\(\)\n```\nline 0[\s\S]*line 49\n$/, 'the outer block, with the inner fence inside it');
  assert.match(run.out, /an open fence \n```\nnever closed\n/);
});

test('a folder a dead run left under the same number is emptied before the next run uses it', () => {
  const box = sandbox();
  const first = trex(box, ['run', 'a first question']);
  const id = first.err.match(/thread=([0-9a-f]{8})/)?.[1] as string;
  // As if a second run had died after handing back a file, before being recorded.
  const left = join(box.data, 'files', `${id}-2`);
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, 'stale.md'), 'from a run that died');
  const second = trex(box, ['ask', '--thread', id, 'a second question']);
  assert.equal(second.code, 0, second.err);
  assert.doesNotMatch(second.err, /stale\.md/);
});
