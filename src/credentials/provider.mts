// The only place a run's Claude credential is obtained.
import { existsSync, readFileSync, statSync } from 'node:fs';

export type Lease = {
  env: Record<string, string>; // variables handed to the run; never logged
  source: string; // what kind of credential this is, safe to log
};

export class CredentialError extends Error {}

const FILE_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
// Redaction replaces every occurrence of the value, so a short one would blank out ordinary text.
const MIN_CREDENTIAL_CHARS = 16;

// The CLI on this machine finds its own login in the keychain; nothing is passed.
export function machineLogin(): Lease {
  return { env: {}, source: 'machine login' };
}

// CLAUDE_CODE_OAUTH_TOKEN=... or ANTHROPIC_API_KEY=... in an owner-only file.
export function credentialFromFile(file: string): Lease {
  if (!existsSync(file)) {
    throw new CredentialError(`credential file missing: ${file}. Create it with one line, ${FILE_KEYS.join('=... or ')}=..., then chmod 600 it`);
  }
  if (!isOwnerOnly(file)) {
    throw new CredentialError(`credential file is readable by other users: ${file}. Run chmod 600 on it`);
  }
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = line.trim().match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!match || !FILE_KEYS.includes(match[1])) continue;
    const value = match[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    if (value.length < MIN_CREDENTIAL_CHARS) {
      throw new CredentialError(`the ${match[1]} value in ${file} is empty or too short to be a real credential`);
    }
    return { env: { [match[1]]: value }, source: match[1] };
  }
  throw new CredentialError(`credential file has no ${FILE_KEYS.join(' or ')} line: ${file}`);
}

// Every name must be present; `what` labels the file in operator-facing errors.
export function readSecrets<Name extends string>(file: string, names: readonly Name[], what: string): Record<Name, string> {
  if (!existsSync(file)) throw new CredentialError(`${what} missing: ${file}. Create it with ${names.join('=... and ')}=... on separate lines, then chmod 600 it`);
  if (!isOwnerOnly(file)) throw new CredentialError(`${what} is readable by other users: ${file}. Run chmod 600 on it`);
  const found: Partial<Record<Name, string>> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = line.trim().match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (match && (names as readonly string[]).includes(match[1])) found[match[1] as Name] = match[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  const absent = names.filter((name) => !found[name]);
  if (absent.length > 0) throw new CredentialError(`${what} needs ${names.length > 1 ? 'both ' : ''}${names.join(' and ')}: ${file}`);
  return found as Record<Name, string>;
}

// A secret in a file that other users of the machine can read is treated as no secret at all.
export function isOwnerOnly(file: string): boolean {
  return (statSync(file).mode & 0o077) === 0;
}

export function redactLease(text: string, lease: Lease): string {
  let out = text;
  for (const value of Object.values(lease.env)) {
    if (value) out = out.split(value).join('[redacted]');
  }
  return out;
}
