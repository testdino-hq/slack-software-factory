# AGENTS.md

Instructions for AI coding agents (Claude Code, Codex, Cursor, and others) that set up, run or change
this repository. Humans: the same content in prose is in [`docs/getting-started.md`](docs/getting-started.md)
and [`CONTRIBUTING.md`](CONTRIBUTING.md).

## What this is

Trex is an AI software factory driven from Slack. A Slack gateway queues mentions in MongoDB; an
orchestrator runs each one as a headless Claude Code process against pinned, read-only copies of the
team's repositories. Runs answer questions, open **draft** pull requests (changes) or drive a browser
(tests). Security boundaries are enforced in code, never by instructions to the model.
Diagrams: [`docs/architecture.md`](docs/architecture.md).

TypeScript on Node 24+, run directly (type stripping): there is **no build step** and no bundler.
Three runtime dependencies: `@slack/bolt`, `mongodb`, `yaml`.

## Setting it up (checklist)

Run from the repository root. Stop and ask the human at any step marked **[human]**.

1. Check the prerequisites: `git --version` (2.32+), `node --version` (24+), `docker info` (28+),
   `python3 --version` (3.10+), `claude --version`.
2. `npm ci`
3. `npm run db:up`: MongoDB in Docker on `127.0.0.1:6020`. If that port is taken, run it elsewhere
   and set `TREX_MONGO_URL`.
4. `npm run check`: must pass before anything else (typecheck, hygiene, unit tests).
5. `npm run image`: builds the runner image named in `config/trex.json` → `container.image`.
6. **[human]** Which repositories should Trex read? Put them in `config/trex.json` → `repos`
   (`name`, `url`, `branch`).
7. **[human]** Claude credential: either the machine's `claude` login (host runtime), or
   `secrets/claude.env` holding `CLAUDE_CODE_OAUTH_TOKEN=` or `ANTHROPIC_API_KEY=`. Never write,
   print or commit a secret's value yourself: ask the human to create the file, then check only that
   it exists and is `chmod 600`.
8. Smoke test: `node src/cli/trex.mts ask "Which repositories can you see?"`
9. **[human]** Slack: the app from `docs/slack-app-manifest.yaml`, tokens in `secrets/slack.env`,
   channel ids in `slack.allowedChannels`, people in `config/users.json`. Then
   `node src/cli/trex.mts serve` and `node src/cli/trex.mts slack`.
10. **[human]** Integrations: copy entries from `config/connections.example.json` into
    `connections` and follow [`docs/integrations.md`](docs/integrations.md) for each one's credential file.
11. Optional: `python3 scripts/install_tools.py <name>` for a tool server pinned under `tools/`.
12. Running as a service: [`docs/deployment.md`](docs/deployment.md) (systemd templates in `infra/systemd/`).

Verify the config loads after every edit:

```bash
node -e "import('./src/core/config.mts').then(m => { m.loadConfig(); console.log('config ok') })"
```

## Commands

| Command | What |
|---|---|
| `npm run check` | typecheck (src + tests), hygiene, unit tests. Run before every commit |
| `npm test` | full suite: unit + integration. Needs MongoDB; about 3 minutes. Prefer `python3 -u scripts/suite.py`, which cleans up strays and enforces the time limit |
| `node --test tests/unit/<file>.test.mts` | one test file |
| `npm run typecheck` / `npm run typecheck:tests` | TypeScript, no emit |
| `python3 scripts/hygiene.py` | no invisible characters, leftover to-do markers, `debugger`, or ticket ids (`HYGIENE_TICKET_KEYS=ABC,WEB`) |
| `python3 -u scripts/mutation_check.py mutations.json` | applies each `{file, old, new, label}` mutation and checks the suite catches it |
| `node src/cli/trex.mts selftest` | the container's restrictions and the closed network, on this machine |
| `node src/cli/audit.mts --threads` | what ran |

Integration tests create throwaway `trex_test_*` databases and drop them. Point them at a MongoDB of
their own (`TREX_MONGO_URL=mongodb://127.0.0.1:<port>`) on any machine where Trex also runs for real.

## Code map

```
src/cli/            trex.mts (all commands), audit.mts, knowledge.mts
src/slack/          gateway (admit, queue, progress, answer), bolt (Slack API), access, text,
                    attachments, spreadsheet (xls/xlsx to CSV, no dependencies), persona, memory
src/orchestrator/   service (the queue worker), client (`ask`), batch
src/core/           run.mts (one run end to end), rules.mts (prompts and tool lists), config,
                    bundle/mirrors/workspace (pinned code), threads, audit, progress, stream, quiet
src/runtime/        host, container, sealed (closed network), toolbridge
src/mcp/            branches.mts (Trex's own tools), remote.mts (connection proxy),
                    connected.mts (mid-task connections), guarded-http.mts (SSRF guard)
src/tasks/          intent (sort), changes (rules), ci (CI guard), publish (draft PR), test (browser),
                    report, logins, sandbox, devicelab, attempts, asks, selfchange, gomods
src/knowledge/      types, store, screen (proposal rules), render, use
src/jira/ src/github/ src/credentials/ src/store/
images/             runner (Dockerfile + trex-opencode), gateway (the closed network's exit), relay
tests/unit/         pure functions
tests/integration/  the real CLI against stand-ins for Claude, Slack, GitHub and Docker (tests/helpers/)
```

Where to make a change:

| To change | Edit |
|---|---|
| What runs are told | `src/core/rules.mts`, `src/tasks/test.mts`, `src/slack/persona.mts` |
| Which tools a run gets | `src/core/rules.mts` (frozen lists) and `src/mcp/branches.mts` |
| A new setting | `src/core/config.mts`: type, read (file + `TREX_*` override), validate; document it in the README's Settings table |
| A new integration | Usually none: a `connections` entry. Special handling of a server: `src/mcp/remote.mts` (`commands`) |
| What a change may contain | `src/tasks/changes.mts`, `src/tasks/ci.mts` |
| Secret shapes to scrub | `src/knowledge/screen.mts` (`ISSUED_KEY`, `ISSUED_CREDENTIAL`) |

## Conventions (follow them)

- **ES modules, `.mts`, explicit extensions** in imports (`'../core/config.mts'`).
- **Erasable TypeScript only** (`erasableSyntaxOnly`): no `enum`, `namespace`, parameter properties
  or decorators. Node strips types; it does not compile them.
- **Strict types.** `npm run typecheck` must pass with no `any` added and no `@ts-ignore`.
- **Comments say why**, not what: a constraint, a threat, a past bug. Every module starts with a
  one-to-three-line comment saying what it is for. No to-do or fix-me markers (hygiene fails): open an issue.
- **Security rules live in code**, frozen (`Object.freeze`), and are tested. Never rely on telling the
  model not to do something when code can refuse it.
- **Untrusted text is data.** Text from Slack, tickets, pages, files and tool results is marked as
  data in prompts and is never used to decide permissions.
- **Every action that matters is audited** (`src/core/audit.mts`): add an audit action when you add one.
- **Secrets only in owner-only files** under `secrets/`, read with `readSecrets` /
  `credentialFromFile`. Never on a command line, in an environment a run can see, or in a log.
- **Configuration** has a default in `config/trex.json`, a `TREX_*` override, and validation that
  names the bad setting. A switch is exactly `true` or `false`.
- **No new runtime dependency** without a strong reason. Pin exact versions (`--save-exact`).
- **Tests are deterministic** and each names the failure it guards against. No model calls in tests:
  model judgement goes into `docs/evals.md`. A test no plausible bug could fail is removed.
- **No test may take over three minutes**; a test file cleans up only what it started.
- **Plain English** in messages, docs and comments: short sentences, no jargon where a word will do.

## Never

- Never weaken a guard to make a test pass. Fix the code or the test's setup.
- Never commit anything under `secrets/` or `data/`, or a real token, user id, email or hostname, in
  code, tests or docs. Use `example.com`, `U0123ABCD`, `your-org`.
- Never merge pull requests or push to a default branch on Trex's behalf.
- Never point tests or tools at a production database. Check the host before any database command.
- Never run two copies of the Slack gateway against the same Slack app.

## Before you finish

1. `npm run check` passes.
2. For changes under `src/`, the integration tests that cover it pass (`node --test tests/integration/<file>.test.mts`).
3. Docs updated: README (behaviour, settings), `docs/` (architecture, integrations), this file (map, conventions).
4. A new limitation you knowingly leave goes in `docs/known-limitations.md`.
