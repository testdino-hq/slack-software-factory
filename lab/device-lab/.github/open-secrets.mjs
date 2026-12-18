// Opens a run's secrets; runs before any run code, so the lab key is held only by an untouched step.
import { createDecipheriv, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
// Names that change how programs start or run, or that the lab and GitHub use, are refused.
const NOT_A_NAME = /^(GITHUB_|RUNNER_|ACTIONS_|INPUT_|LD_|DYLD_|BASH|SHELL|GIT_|NODE_|NPM_|PYTHON|JAVA_|GRADLE_|ANDROID_|XDG_|TMP|TEMP)|(PATH|_HOME|_OPTS|_OPTIONS|_DIR)$|^(CI|HOME|USER|LANG|PS4|ENV|IFS|PROMPT_COMMAND|CDPATH|LAB_KEY|RESULTS|PLATFORM|SIMULATOR|SIMULATOR_UDID|XCODE_VERSION|RUN_SECRETS|RUN_SECRET_NAMES)$/;
// What GitHub reads a command's text as: % and line breaks are written escaped.
const escaped = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

const sealed = process.env.RUN_SECRETS ?? '';
if (!sealed) process.exit(0);
const key = Buffer.from(process.env.LAB_KEY ?? '', 'base64');
if (key.length !== 32) {
  console.error("this repository has no LAB_KEY secret, so the run's secrets cannot be opened");
  process.exit(1);
}
const raw = Buffer.from(sealed, 'base64');
const opening = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
opening.setAuthTag(raw.subarray(12, 28));
const given = JSON.parse(Buffer.concat([opening.update(raw.subarray(28)), opening.final()]).toString('utf8'));
const lines = [];
for (const [name, value] of Object.entries(given)) {
  if (!NAME.test(name) || NOT_A_NAME.test(name) || name in process.env || typeof value !== 'string' || value.length < 8 || /[\r\n]/.test(value)) {
    console.error('a secret with an unusable name or value was refused');
    process.exit(1);
  }
  console.log(`::add-mask::${escaped(value)}`);
  const mark = `END_${randomBytes(16).toString('hex')}`;
  lines.push(`${name}<<${mark}`, value, mark);
}
lines.push(`RUN_SECRET_NAMES=${Object.keys(given).join(' ')}`);
appendFileSync(process.env.GITHUB_ENV, `${lines.join('\n')}\n`);
