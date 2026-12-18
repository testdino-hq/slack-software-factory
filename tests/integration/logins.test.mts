// A password given in a message is taken out before storage, kept in its own file and typed by name.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { requests, send, startOrchestrator } from '../helpers/queue.mts';
import { auditLog, trex, ROOT, sandbox, thread, threadIds, type Sandbox } from '../helpers/sandbox.mts';

const box = sandbox();
Object.assign(process.env, box.env);
const { forgetLogins, keepLogins, loginsOf, withoutLogins, withoutLoginsIn, withoutPasswords } = await import('../../src/tasks/logins.mts');

test('a password is taken where it is marked as one, and what is left names it without holding it', () => {
  const marked: Array<[written: string, password: string]> = [
    ['login qa@product.example password: `Tr1cky!pass`', 'Tr1cky!pass'],
    ['password: "S3cret words?" for qa@product.example', 'S3cret words?'],
    ["pwd = 'ab12cd34'", 'ab12cd34'],
    ['*password*: `Bold-Key-77`', 'Bold-Key-77'],
    ['passcode:`no space 1`', 'no space 1'],
    ['pw: “Curly quoted 1” please', 'Curly quoted 1'],
    ['Password: `openopen`', 'openopen'], // no digit, an ordinary word: it is marked, so it is one
  ];
  marked.forEach(([written, password], n) => {
    const id = `000000${String(n).padStart(2, '0')}`;
    const { text, added } = keepLogins(id, written);
    assert.ok(!text.includes(password), `${written} -> ${text}`);
    assert.match(text, /\[password kept by Trex; to enter it, type TREX_PASSWORD\]/);
    assert.deepEqual([added, loginsOf(id).values], [['TREX_PASSWORD'], [password]], written);
  });
});

test('nothing is guessed: whatever is not marked is left exactly as it was written', () => {
  const unmarked = [
    // Each of these was once wrongly taken for a login.
    'should I pass oauth2 tokens in the header?', 'you can pass --workers=4 to playwright', 'does it pass base64 or raw bytes?', 'upgrade pw v1.49.0 in the cli', 'pw: 1.49.0-beta breaks traces',
    'ravi@team.example: WEBx873 needs review', 'cc ravi@team.example: PR1234 is ready', 'owner a@b.example/team-42', 'the password is base64-encoded', 'the password `reset_token` is not cleared after use',
    'the page shows password "Must contain 1 number"', 'sign in as qa@product.example and open the billing page', 'what if password is null, does it fail?', 'const password = req.body.password;',
    'clone git@github.example:acme/widgets.git', 'type { email: string, password: string } is not assignable', 'test the password reset flow', 'why does the pass `open_branch` step fail?',
    // Real but unmarked logins stay in the message: the price of never guessing, stated in the README.
    'login qa@product.example / Tr1cky!pass', 'password: hunter2-xyz', 'the password is: Tr1cky!pass', '{"email":"qa@product.example","password":"Secret123!"}', 'password: `short`',
  ];
  for (const written of unmarked) assert.deepEqual(keepLogins('aaaaaaaa', written), { text: written, added: [] }, written);
  assert.equal(loginsOf('aaaaaaaa').file, undefined);
  // Only the start of a very long message is searched at all.
  const far = `${'x '.repeat(4100)}password: \`Far-Away-1\``;
  assert.equal(keepLogins('aaaaaaab', far).text, far);
});

test('a kept password is put back by name in what a run says, and never in what names a thing', () => {
  const id = 'cccccccc';
  keepLogins(id, 'password: `open_branch`');
  const logins = loginsOf(id);
  const asItIs = new Set(['type', 'name', 'tools']);
  // As a run's own events: a tool is named with the same letters as the password.
  const event = { type: 'system', tools: ['mcp__trex__open_branch'], open_branch: 1, message: { content: [{ type: 'tool_use', name: 'mcp__trex__open_branch', input: { note: 'typed open_branch' } }, { type: 'text', text: 'I typed open_branch' }] }, n: null };
  const cleaned = withoutLoginsIn(logins, event, asItIs);
  assert.deepEqual(cleaned.tools, ['mcp__trex__open_branch'], 'what the run is checked against is what the run sent');
  assert.equal(cleaned.message.content[0].name, 'mcp__trex__open_branch');
  assert.deepEqual([cleaned.message.content[0].input.note, cleaned.message.content[1].text], ['typed [TREX_PASSWORD]', 'I typed [TREX_PASSWORD]']);
  assert.deepEqual([Object.keys(cleaned), cleaned.n], [Object.keys(event), null], 'keys and shape are not text');
  // Found in text however a run would have spelt it on the line: it is cleaned after being read.
  keepLogins('dddddddd', 'password: `Pa\\\\ss1word`');
  assert.equal(withoutLoginsIn(loginsOf('dddddddd'), JSON.parse(JSON.stringify({ text: 'saw Pa\\\\ss1word' }))).text, 'saw [TREX_PASSWORD]');
});

test('what the browser\'s tool program is given reads back as exactly the password, whatever marks are in it', () => {
  // The env format cuts a bare value at "#", trims and strips quotes, so each is quoted with one it lacks.
  const awkward: Array<[id: string, written: string, password: string]> = [
    ['eeeeeee1', 'password: `Abc#123x  trail `', 'Abc#123x  trail '],
    ['eeeeeee2', 'password: "it\'s 4 # words"', "it's 4 # words"],
    ['eeeeeee3', 'password: `both\' and " 1`', 'both\' and " 1'],
  ];
  for (const [id, written, password] of awkward) {
    keepLogins(id, written);
    assert.deepEqual(loginsOf(id).values, [password]);
    const [, quote, body] = /^TREX_PASSWORD=(['"`])(.*)\1$/.exec(readFileSync(loginsOf(id).file as string, 'utf8').trim()) ?? [];
    assert.ok(quote && !password.includes(quote), written);
    assert.equal(body, password);
  }
  // With every kind of quote in it there is nothing to write it inside, so it is removed and not kept.
  const none = keepLogins('eeeeeee4', 'password: \u201call \' three ` and " 1\u201d');
  assert.deepEqual([none.text, none.added, loginsOf('eeeeeee4').names], ['password: [password removed: it could not be kept]', [], []]);
});

test('the files are this user\'s alone; a second password gets a name of its own; one begun by another is found whole; a forgotten name is not reused', () => {
  const id = 'bbbbbbbb';
  keepLogins(id, 'password: `first-One1`');
  const second = keepLogins(id, 'now as admin, password: `first-One1-longer`, then again password: `first-One1`');
  assert.deepEqual(second.added, ['TREX_PASSWORD_2']);
  const kept = loginsOf(id);
  assert.deepEqual([kept.names, kept.values], [['TREX_PASSWORD', 'TREX_PASSWORD_2'], ['first-One1', 'first-One1-longer']]);
  for (const file of readdirSync(join(box.data, 'logins')).filter((name) => name.startsWith(id))) assert.equal(statSync(join(box.data, 'logins', file)).mode & 0o777, 0o600, file);
  // Stored again by a later step, a message that already names its password is not changed again.
  const once = keepLogins(id, 'password: `first-One1`').text;
  assert.equal(keepLogins(id, once).text, once);
  // The longer one first: replaced in the order they were kept, its tail would be left written down.
  assert.equal(withoutLogins(kept, 'typed first-One1-longer then first-One1'), 'typed [TREX_PASSWORD_2] then [TREX_PASSWORD]');
  assert.equal(withoutPasswords('password: `first-One1`'), 'password: [password removed]');
  // A forgotten name still stands in earlier messages, so it must not come to mean a new password.
  assert.equal(forgetLogins(id), true);
  assert.deepEqual(loginsOf(id).names, []);
  assert.deepEqual(keepLogins(id, 'password: `third-Three3`').added, ['TREX_PASSWORD_3']);
});

const PASSWORD = 'Zx9!never-stored';
// Every file Trex wrote for a sandbox, but the one place a password belongs.
function everythingWritten(at: Sandbox): string {
  const read = (dir: string): string => readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ['logins', 'mirrors', 'snapshots', 'bundles'].includes(entry.name) ? '' : read(path);
    return entry.isFile() ? readFileSync(path, 'latin1') : '';
  }).join('\n');
  return read(at.data) + read(at.env.HOME as string);
}

test('a marked password reaches the browser\'s tool program and nothing Trex keeps, whatever the run does with it', async () => {
  const at = sandbox();
  const credentialFile = join(at.env.HOME as string, 'claude.env');
  writeFileSync(credentialFile, 'CLAUDE_CODE_OAUTH_TOKEN=the-real-credential-of-the-test-0123456789\n');
  chmodSync(credentialFile, 0o600);
  await startOrchestrator(at, { TREX_TASKS: 'true', TREX_IMAGE: 'stub-image', TREX_CREDENTIAL_FILE: credentialFile, TREX_TEST_HOSTS: 'product.example', PATH: `${join(ROOT, 'tests', 'helpers', 'docker-stub')}:${at.env.PATH}` });
  // The stand-in run deliberately leaks the password: it says it and writes it into its notes.
  const asked = await send(at, [`test sign-in STUB:sort-test STUB:rules as qa@product.example password: \`${PASSWORD}\` and again ${PASSWORD} STUB:leak STUB:artifact notes.md`]);
  const done = await asked.done;
  assert.equal(done.code, 0, done.err);
  assert.match(done.err, /\[login\] kept the password you gave as TREX_PASSWORD/);
  const [request] = await requests(at);
  assert.match(request.question, /password: \[password kept by Trex; to enter it, type TREX_PASSWORD\] and again \[TREX_PASSWORD\]/);

  assert.equal(JSON.stringify(await requests(at)).includes(PASSWORD), false);
  assert.equal(JSON.stringify(auditLog(at)).includes(PASSWORD), false);
  assert.equal(JSON.stringify(thread(at, request.threadId)).includes(PASSWORD), false);
  assert.equal(done.out.includes(PASSWORD) || done.err.includes(PASSWORD), false);
  assert.match(done.out, /leaked: TREX_PASSWORD='\[TREX_PASSWORD\]'/, 'what the run said of it is written down by its name');
  const kept = join(at.data, 'files', request.threadId, `${request.threadId}-1`);
  assert.match(readFileSync(join(kept, 'notes.md'), 'utf8'), /\[TREX_PASSWORD\]/, 'a note the run wrote it into is kept with the name in its place');

  // The one place it is: the file handed to the browser's tool program, to read and not to change.
  const docker = readFileSync(join(at.env.HOME as string, 'docker.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const run = docker.find((call) => call.run && !call.detached);
  const mounted = run.mounts['/run/trex/logins.env'];
  assert.equal(mounted.readonly, true);
  assert.equal(readFileSync(mounted.source, 'utf8'), `TREX_PASSWORD='${PASSWORD}'\n`);
  const browser = JSON.parse(run.command[run.command.indexOf('--mcp-config') + 1]).mcpServers.browser;
  assert.equal(browser.args[browser.args.indexOf('--secrets') + 1], '/run/trex/logins.env');
  assert.match(done.out, /it is kept for you under a name \(TREX_PASSWORD\)/, 'and the run is told how to enter it');
  // Outside the run's own folder, which holds what the run itself wrote, no file has it.
  const outside = everythingWritten(at).split(PASSWORD).length - 1;
  const inRunFolder = readdirSync(join(at.data, 'state', request.threadId, 'out', `${request.threadId}-1`)).filter((name) => readFileSync(join(at.data, 'state', request.threadId, 'out', `${request.threadId}-1`, name), 'latin1').includes(PASSWORD)).map((name) => basename(name));
  assert.deepEqual([outside, inRunFolder], [inRunFolder.length, ['notes.md']], 'only the note as the run itself wrote it, in its own folder');

  assert.match(trex(at, ['forget-logins', request.threadId]).out, /forgot what was kept for thread/);
  assert.equal(existsSync(mounted.source) && readFileSync(mounted.source, 'utf8').includes(PASSWORD), false);
});

test('a message refused before it has a thread is recorded without its password, and nothing is kept', () => {
  const at = sandbox();
  const run = trex(at, ['run', '--thread', 'ffffffff', `sign in as qa@product.example password: \`${PASSWORD}\``]);
  assert.notEqual(run.code, 0);
  assert.equal(JSON.stringify(auditLog(at)).includes(PASSWORD), false);
  assert.equal(existsSync(join(at.data, 'logins')), false);
  assert.deepEqual(threadIds(at), []);
});

test('everything kept for a thread is taken out of what a run writes, tokens and passwords alike, whatever order they came in', () => {
  // A token kept first used to shift every password's name onto the wrong value, so neither was taken out.
  const id = 'fafa0001';
  keepLogins(id, 'token: `tok-first-kept-123`');
  keepLogins(id, 'password: `Pass-second-456`');
  const said = withoutLogins(loginsOf(id), 'used tok-first-kept-123 and Pass-second-456');
  assert.doesNotMatch(said, /tok-first-kept-123|Pass-second-456/);
  assert.match(said, /\[TREX_TOKEN\]/);
  assert.equal(JSON.stringify(withoutLoginsIn(loginsOf(id), { text: 'tok-first-kept-123' })), '{"text":"[TREX_TOKEN]"}');
});
