// Who may use Trex, by the Slack user id on the event, never a display name or anything typed.
import { readFileSync } from 'node:fs';
import { readSecrets } from '../credentials/provider.mts';

export class UsersFileError extends Error {}

type UserEntry = { name?: string; roles?: string[]; active?: boolean };

// Read on every request, so a change to the file takes effect without a restart.
export function mayAsk(usersFile: string, slackUserId: string): boolean {
  return listing(usersFile, slackUserId) === 'allowed';
}

// unlisted: the file says nothing about this person; blocked: it names them and does not let them ask.
export function listing(usersFile: string, slackUserId: string): 'allowed' | 'blocked' | 'unlisted' {
  const entry = readUsers(usersFile)[slackUserId];
  if (entry === undefined) return 'unlisted';
  return entry.active !== false && (entry.roles ?? []).includes('developer') ? 'allowed' : 'blocked';
}

// A malformed entry is an error, never a grant, so "roles": "ex-developer" cannot pass a loose check.
export function readUsers(usersFile: string): Record<string, UserEntry> {
  let parsed: { users?: unknown };
  try {
    parsed = JSON.parse(readFileSync(usersFile, 'utf8'));
  } catch (err) {
    throw new UsersFileError(`${usersFile} cannot be read: ${(err as Error).message}`);
  }
  if (!parsed.users || typeof parsed.users !== 'object' || Array.isArray(parsed.users)) throw new UsersFileError(`${usersFile} has no "users" object`);
  for (const [id, entry] of Object.entries(parsed.users as Record<string, UserEntry>)) {
    const rolesOk = entry?.roles === undefined || (Array.isArray(entry.roles) && entry.roles.every((role) => typeof role === 'string'));
    const activeOk = entry?.active === undefined || typeof entry.active === 'boolean';
    if (!entry || typeof entry !== 'object' || !rolesOk || !activeOk) {
      throw new UsersFileError(`${usersFile}: the entry for ${id} is not valid ("roles" must be a list of words, "active" true or false)`);
    }
  }
  return parsed.users as Record<string, UserEntry>;
}

type SlackCredentials = { botToken: string; appToken: string };

// SLACK_BOT_TOKEN=xoxb-... and SLACK_APP_TOKEN=xapp-... in an owner-only file.
export function slackCredentialsFromFile(file: string): SlackCredentials {
  const found = readSecrets(file, ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'] as const, 'Slack credential file');
  return { botToken: found.SLACK_BOT_TOKEN, appToken: found.SLACK_APP_TOKEN };
}
