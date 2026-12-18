#!/usr/bin/env node
// Runs one test case with OpenCode on a free model, for a Trex test run, and records its result.
//
//   trex-opencode run --case <id> --prompt-file <file> --dir <work folder> --results <results.jsonl>
//                     [--evidence <folder>] [--timeout <seconds>]
//   trex-opencode models            the free models, in the order they are tried, and those used up
//   trex-opencode pw-config <repo>  writes <repo>/trex.config.ts: the repository's own Playwright config
//                                   with video, trace and screenshots on, results kept as JSON, no
//                                   reporter that sends results away, and the run's way out as proxy
//
// OpenCode exits 0 even when its model fails, so success and failure are read from its JSON events.
// A model that answers with a limit is marked used up for the rest of the run and the next is tried;
// one that errors otherwise is tried once more on the next model. Every attempt is appended to the
// results file before this exits, so a run that is stopped keeps every finished case.
// Exit: 0 the case ran (pass or fail is in the result), 75 every free model is used up, 1 OpenCode
// could not run the case, 2 bad usage.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const STATE = join(process.env.HOME || '/state', 'opencode');
const MODELS_FILE = join(STATE, 'models.json');
const USED_UP_FILE = join(STATE, 'used-up.json');
const SLOW_FILE = join(STATE, 'slow.json');
// What the run learnt once about the repository (sign-in, fixtures, page objects, settings), read by every case.
const NOTES = 'TREX-NOTES.md';
// Tried first, in this order, when OpenCode offers them; any other free model it lists comes after.
const PREFERRED = ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free', 'opencode/mimo-v2.6-flash-free', 'opencode/nemotron-3.5-super-vl-free', 'opencode/hy4-flash-free', 'opencode/flint-40b-free', 'opencode/nemotron-3.5-lightning-free', 'opencode/iceman-free'];
const FREE = /^opencode\/(big-pickle|.+-free)$/;
const LIMIT = /rate.?limit|too many requests|\b429\b|quota|limit (reached|exceeded)|usage limit|free (tier|usage)|exhausted|credits?|insufficient|payment required|\b402\b/i;
const LIMIT_EXIT = 75;
const LOGINS = '/run/trex/logins.env';

// Passwords the teammate gave, by name only, for specs to read from process.env; tokens are never passed.
function kept() {
  const out = {};
  try {
    for (const line of readFileSync(LOGINS, 'utf8').split('\n')) {
      const at = line.indexOf('=');
      const name = line.slice(0, at).trim();
      if (at > 0 && /^TREX_PASSWORD(_\d+)?$/.test(name)) out[name] = line.slice(at + 1).trim();
      const quoted = out[name]?.match(/^(['`"])(.*)\1$/);
      // Written by Trex as '...', `...` or "...", each only when the value holds no such quote: nothing is escaped.
      if (quoted) out[name] = quoted[2];
    }
  } catch {}
  return out;
}

mkdirSync(STATE, { recursive: true });
const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
};
const usedUp = () => new Set(readJson(USED_UP_FILE, []));
const markUsedUp = (model) => writeFileSync(USED_UP_FILE, JSON.stringify([...usedUp(), model]));
// A model that gave no answer in time is tried after the others for the rest of the run.
const slow = () => readJson(SLOW_FILE, {});
const markSlow = (model) => writeFileSync(SLOW_FILE, JSON.stringify({ ...slow(), [model]: (slow()[model] ?? 0) + 1 }));

function freeModels() {
  if (process.env.TREX_OPENCODE_MODELS) return process.env.TREX_OPENCODE_MODELS.split(',').map((m) => m.trim()).filter(Boolean);
  let listed = readJson(MODELS_FILE, undefined);
  if (!listed) {
    const got = spawnSync('opencode', ['models', 'opencode'], { encoding: 'utf8', timeout: 90_000 });
    listed = (got.stdout || '').split('\n').map((line) => line.trim()).filter((m) => FREE.test(m));
    if (listed.length > 0) writeFileSync(MODELS_FILE, JSON.stringify(listed));
  }
  if (!listed || listed.length === 0) listed = PREFERRED; // the list could not be fetched: try the known ones
  const ordered = [...PREFERRED.filter((m) => listed.includes(m)), ...listed.filter((m) => !PREFERRED.includes(m))];
  const late = slow();
  return ordered.map((m, i) => [m, i]).sort((a, b) => (late[a[0]] ?? 0) - (late[b[0]] ?? 0) || a[1] - b[1]).map(([m]) => m);
}

function args(list) {
  const out = { _: [] };
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].startsWith('--')) out[list[i].slice(2)] = list[i + 1]?.startsWith('--') || list[i + 1] === undefined ? 'true' : list[(i += 1)];
    else out._.push(list[i]);
  }
  return out;
}

// OpenCode's settings for the work folder: everything allowed (the container is the boundary), no
// updates, no sharing, and Playwright's browser tools through the run's way out.
function settingsFor(dir, evidence) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = ['playwright', 'mcp', '--headless', '--isolated', '--output-dir', evidence, ...(proxy ? ['--proxy-server', proxy] : [])];
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    permission: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
    mcp: { playwright: { type: 'local', command: browser, enabled: true } },
  }, null, 2));
}

const INSTRUCTIONS = (id, notes) => `You are executing one test case, ${id}, for a QA teammate. Do not ask questions: decide and carry on. Be quick: read only what this case needs.
${notes ? `- Read ${NOTES} in the repository first: it says how to sign in and where the fixtures, page objects and settings are. Trust it instead of exploring the repository again.\n` : ''}- If the repository already has a spec for this case, run that one. Otherwise write one in a trex/ folder inside the repository's test folder (the testDir in its playwright config), named ${id}.spec.ts, using its page objects and fixtures, with every step of the case inside test.step('<step>', ...) so the recording and trace show each step.
- Run it with: npx playwright test -c trex.config.ts <spec file> (add -g "<test title>" to run one test of a file). If there is no trex.config.ts, run: trex-opencode pw-config . first.
- If no spec can be written, carry the case out with the playwright browser tools instead.
- Passwords are in environment variables (TREX_PASSWORD, TREX_PASSWORD_2, ...) named in the case: a spec reads them with process.env.<name>. Never print, log, echo or write a password anywhere, and never put one in a file.
- A failure of the product is a result, not something to fix: never change the product's code to make a case pass. Fix only mistakes in your own spec, at most twice.
- Do not look for, unpack or copy recordings, traces or screenshots: they are collected for you from test-results/ after you finish.
- End your reply with exactly one line: RESULT {"status":"pass|fail|blocked","error":"<the error, one line, empty on pass>","failing_step":"<the test.step that failed, empty on pass>","how":"spec|browser"}
  Use "blocked" only when the case could not be carried out at all (no login given, page unreachable), and say why in error.

The case:
`;

function runOnce(model, dir, prompt, timeoutSec, log) {
  return new Promise((done) => {
    const child = spawn('opencode', ['run', '--format', 'json', '--auto', '--pure', '-m', model, '--dir', dir, prompt], { cwd: dir, env: { ...process.env, ...kept(), OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_SHARE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let text = '';
    let error = '';
    let buffer = '';
    const timer = setTimeout(() => {
      error = error || `no result within ${timeoutSec}s`;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutSec * 1000);
    child.stdout.on('data', (chunk) => {
      appendFileSync(log, chunk);
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === 'text' && event.part?.text) text += `${event.part.text}\n`;
        if (event.type === 'error') error = event.error?.data?.message || event.error?.message || event.error?.name || 'OpenCode reported an error';
      }
    });
    child.stderr.on('data', (chunk) => {
      appendFileSync(log, chunk);
      const said = chunk.toString('utf8');
      if (LIMIT.test(said)) error = error || said.trim().split('\n').pop();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, text, error });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      done({ code: 127, text, error: `OpenCode could not be started: ${err.message}` });
    });
  });
}

// The recording, trace and screenshot of the case's last Playwright run, newest first, from test-results/.
function collect(dir, id, since, evidence) {
  const found = [];
  const walk = (folder, depth) => {
    let names = [];
    try {
      names = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth < 4) walk(path, depth + 1);
      else if (entry.isFile() && /\.(webm|zip|png)$/.test(entry.name)) {
        const at = statSync(path).mtimeMs;
        if (at >= since) found.push({ path, at, mine: path.toLowerCase().includes(id.toLowerCase()) });
      }
    }
  };
  walk(join(dir, 'test-results'), 0);
  // Files of a folder named after the case come first, then the newest.
  found.sort((a, b) => Number(b.mine) - Number(a.mine) || b.at - a.at);
  const pick = (test, name) => {
    const target = join(evidence, name);
    const file = found.find((f) => test(basename(f.path)));
    if (file && !(existsSync(target) && statSync(target).mtimeMs >= since)) copyFileSync(file.path, target);
    return existsSync(target) && statSync(target).mtimeMs >= since ? name : undefined;
  };
  return [pick((n) => n.endsWith('.webm'), `${id}.webm`), pick((n) => n === 'trace.zip', `${id}-trace.zip`), pick((n) => n.endsWith('.png'), `${id}.png`)].filter(Boolean);
}

const resultIn = (text) => {
  const line = text.split('\n').reverse().find((l) => l.trim().startsWith('RESULT '));
  if (!line) return undefined;
  try {
    return JSON.parse(line.trim().slice('RESULT '.length));
  } catch {
    return undefined;
  }
};

async function run(opts) {
  const id = opts.case;
  if (!id || !/^[\w.-]+$/.test(id) || !opts['prompt-file'] || !opts.dir || !opts.results) {
    console.error('usage: trex-opencode run --case <id> --prompt-file <file> --dir <work folder> --results <results.jsonl> [--evidence <folder>] [--timeout <seconds>]');
    process.exit(2);
  }
  const dir = resolve(opts.dir);
  const evidence = resolve(opts.evidence || join(dir, 'evidence'));
  const timeoutSec = Number(opts.timeout) > 0 ? Number(opts.timeout) : 900;
  mkdirSync(evidence, { recursive: true });
  mkdirSync(join(STATE, 'logs'), { recursive: true });
  settingsFor(dir, evidence);
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersFor(dir);
  process.env.NODE_USE_ENV_PROXY = process.env.NODE_USE_ENV_PROXY || '1';
  const prompt = INSTRUCTIONS(id, existsSync(join(dir, NOTES))) + readFileSync(opts['prompt-file'], 'utf8');
  const log = join(STATE, 'logs', `${id}.log`);
  const record = (fields) => {
    const line = { case: id, at: new Date().toISOString(), ...fields };
    appendFileSync(opts.results, `${JSON.stringify(line)}\n`);
    console.log(JSON.stringify(line));
  };

  const tried = [];
  let otherErrors = 0;
  for (const model of freeModels()) {
    if (usedUp().has(model)) continue;
    const started = Date.now();
    const got = await runOnce(model, dir, prompt, timeoutSec, log);
    const seconds = Math.round((Date.now() - started) / 1000);
    tried.push(model);
    const result = resultIn(got.text);
    if (result) {
      const evidenceFiles = collect(dir, id, started, evidence);
      record({ status: result.status || 'blocked', error: result.error || '', failing_step: result.failing_step || '', how: result.how || '', model, seconds, evidence: evidenceFiles, log: basename(log) });
      return 0;
    }
    if (got.error && LIMIT.test(got.error)) {
      markUsedUp(model);
      console.error(`${model}: limit reached (${got.error.slice(0, 200)}); trying the next free model`);
      continue;
    }
    if (/no result within/.test(got.error)) markSlow(model);
    otherErrors += 1;
    console.error(`${model}: ${got.error || 'finished without a RESULT line'}; trying the next free model`);
    if (otherErrors >= 2) {
      record({ status: 'not run', error: `OpenCode could not run it: ${(got.error || 'no RESULT line').slice(0, 300)}`, models: tried, log: basename(log) });
      return 1;
    }
  }
  record({ status: 'not run', error: 'every OpenCode free model has reached its limit', models: tried, log: basename(log) });
  return LIMIT_EXIT;
}

// The image's browsers fit its own Playwright. A repository that pins another version gets the browser
// and ffmpeg that version wants, downloaded once into /state (the image's folder is read-only).
const OWN_BROWSERS = '/opt/browsers';
const PINNED_BROWSERS = join(process.env.HOME || '/state', 'pw-browsers');
function versionOf(path) {
  return readJson(path, {}).version;
}
function browsersFor(dir) {
  const theirs = versionOf(join(dir, 'node_modules', 'playwright-core', 'package.json'));
  const ours = versionOf('/usr/local/lib/node_modules/playwright-core/package.json') ?? versionOf('/usr/local/lib/node_modules/playwright/node_modules/playwright-core/package.json') ?? versionOf('/usr/local/lib/node_modules/@playwright/test/node_modules/playwright-core/package.json');
  if (!theirs || theirs === ours) return OWN_BROWSERS;
  const done = join(PINNED_BROWSERS, `.installed-${theirs}`);
  if (!existsSync(done)) {
    mkdirSync(PINNED_BROWSERS, { recursive: true });
    const got = spawnSync('npx', ['playwright', 'install', 'chromium'], { cwd: dir, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: PINNED_BROWSERS }, encoding: 'utf8', timeout: 600_000 });
    if (got.status !== 0) {
      console.error(`Playwright ${theirs}'s browser could not be downloaded: ${(got.stderr || got.stdout || '').trim().split('\n').slice(-3).join(' ')}`);
      return OWN_BROWSERS;
    }
    writeFileSync(done, theirs);
  }
  return PINNED_BROWSERS;
}

function pwConfig(repo) {
  const dir = resolve(repo);
  const browsers = browsersFor(dir);
  if (browsers !== OWN_BROWSERS) console.error(`this repository's Playwright uses its own browser: run its tests with PLAYWRIGHT_BROWSERS_PATH=${browsers} (trex-opencode run sets it)`);
  const own = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs'].find((name) => existsSync(join(dir, name)));
  const importLine = own ? `import base from './${own.replace(/\.(ts|mts|js|mjs)$/, '')}';` : 'const base = {};';
  writeFileSync(join(dir, 'trex.config.ts'), `// Written by trex-opencode: the repository's own config, recorded step by step and kept here.
import { defineConfig } from '@playwright/test';
${importLine}
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const own = (base as any) ?? {};
const keepRecording = { video: 'on', trace: 'on', screenshot: 'on', ...(proxy ? { proxy: { server: proxy } } : {}) } as const;
export default defineConfig({
  ...own,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  // Only local reporters: nothing is sent to an outside service.
  reporter: [['line'], ['json', { outputFile: 'test-results/trex-results.json' }]],
  outputDir: 'test-results',
  use: { ...(own.use ?? {}), ...keepRecording },
  // Projects keep their own matching, so setup projects (sign-in first) still run as the repository means.
  projects: (own.projects ?? [{ name: 'chromium' }]).map((project: any) => ({ ...project, use: { ...(project.use ?? {}), ...keepRecording } })),
});
`);
  console.log(join(dir, 'trex.config.ts'));
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'run') process.exit(await run(args(rest)));
else if (command === 'models') {
  const gone = usedUp();
  for (const model of freeModels()) console.log(`${model}${gone.has(model) ? '  (limit reached)' : ''}`);
} else if (command === 'pw-config' && rest[0]) pwConfig(rest[0]);
else {
  console.error('usage: trex-opencode run ... | models | pw-config <repo folder>');
  process.exit(2);
}
