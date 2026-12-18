# Getting started

From a fresh clone to a first answer, first at the command line, then in Slack. About 30 minutes,
most of it downloads. AI coding agents: follow [`AGENTS.md`](../AGENTS.md), which covers the same
ground as a checklist.

## 1. Prerequisites

| Tool | Version | Check |
|---|---|---|
| git | 2.32+ | `git --version` |
| Node.js | 24+ (Trex runs `.mts` files directly) | `node --version` |
| Docker | 28+ (Engine on Linux, Desktop on macOS) | `docker info` |
| Python | 3.10+ (helper scripts, tool installs) | `python3 --version` |
| Claude Code CLI | current | `claude --version` |

You also need a Claude credential: a Claude subscription login (`claude setup-token` gives a token)
or an Anthropic API key.

## 2. Install

```bash
git clone <this repository> trex && cd trex
npm install
npm run db:up          # Trex's MongoDB in Docker, on 127.0.0.1:6020
npm run image          # the runner image for containers (tasks, tests, selftest)
npm run check          # typecheck, hygiene, unit tests
```

## 3. Point it at your code

Edit `config/trex.json` → `repos`. Each entry is a repository Trex reads, at the branch given:

```json
"repos": [
  { "name": "api", "url": "https://github.com/your-org/api.git", "branch": "main" },
  { "name": "web", "url": "https://github.com/your-org/web.git", "branch": "main" }
]
```

A `url` that is not a web or ssh address is a local folder, relative to the Trex folder, which is
handy for a first try. Without a `github` section, git uses the machine's own login. For a team, set
up the GitHub App ([`integrations.md`](integrations.md#github-code-pull-requests)).

## 4. Give it a Claude credential

For the `host` runtime (the default), Trex uses the machine's Claude Code login: run `claude` once
and sign in. For the `container` runtime, and for tasks and tests:

```bash
mkdir -p secrets && chmod 700 secrets
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "<token from claude setup-token>" > secrets/claude.env
# or: ANTHROPIC_API_KEY=sk-ant-...
chmod 600 secrets/claude.env
```

## 5. First question

```bash
node src/cli/trex.mts ask "What does this system do, and how do its repositories fit together?"
```

`ask` starts an orchestrator if none runs. The first message copies every repository, so it takes
longer. Follow up in the same thread with `--thread <id>` (the id is printed).

```bash
node src/cli/trex.mts selftest      # checks the container's restrictions and the closed network
node src/cli/audit.mts --threads    # what was asked, by whom, and what it cost
```

## 6. Slack

1. Create the app at https://api.slack.com/apps → *From a manifest* → paste
   [`slack-app-manifest.yaml`](slack-app-manifest.yaml). Install it to the workspace.
2. Create an App-Level Token with `connections:write`.
3. `secrets/slack.env` (`chmod 600`):

   ```
   SLACK_BOT_TOKEN=xoxb-...
   SLACK_APP_TOKEN=xapp-...
   ```

4. Channel ids (channel → *View channel details* → bottom) in `slack.allowedChannels`. People's
   member ids (profile → ⋮ → *Copy member ID*) in `config/users.json`:

   ```json
   { "users": { "U0123ABCD": { "name": "Asha", "roles": ["developer"] } } }
   ```

   Or open it to the whole workspace with `"*"` and `"anyMember": true` (see the README's Slack section).
5. Start both pieces, then `/invite @trex` in the channel:

   ```bash
   node src/cli/trex.mts serve     # orchestrator
   node src/cli/trex.mts slack     # gateway
   ```

6. Mention `@trex` with a question. Run only **one** gateway per Slack app: Slack splits events
   between every connected copy.

## 7. Add your data

- Tickets: Jira, see [`integrations.md`](integrations.md#jira-tickets).
- Analytics and more: copy entries from `config/connections.example.json` into `connections` (Skald,
  Google Analytics, PostHog, Azure, or any MCP server). See [`integrations.md`](integrations.md#connections-mcp-tool-servers).

## 8. Turn on changes and tests (optional)

```bash
TREX_TASKS=true node src/cli/trex.mts serve
```

- **Changes** need the GitHub App with Contents and Pull requests write, and a CI guard in each
  target repository ([`integrations.md`](integrations.md#github-code-pull-requests)).
- **Tests** need `tests.hosts` (the hosts the browser may open) and, for production, the
  organisations it may act in (`tests.productionOrganisations`).

## 9. Run it for a team

See [`deployment.md`](deployment.md).
