# Contributing

Thank you for helping. Trex holds keys to a team's code, chat and data, so changes are judged first on
whether they keep its guards intact, then on whether they are small and clear.

## Set up

```bash
npm ci
npm run db:up        # MongoDB for the integration tests (127.0.0.1:6020)
npm run check        # typecheck, hygiene, unit tests
npm test             # everything; about three minutes
```

The full suite needs Docker (for MongoDB) but makes no model calls: it runs the real CLI against
stand-ins for Claude, Slack, GitHub and Docker (`tests/helpers/`). If Trex also runs on your machine,
give the tests a MongoDB of their own: `TREX_MONGO_URL=mongodb://127.0.0.1:<port> npm test`.

AI agents: read [`AGENTS.md`](AGENTS.md), which has the code map and the conventions as a checklist.

## Coding standards

- **TypeScript, strict, erasable only.** Node 24 runs `.mts` files directly, so no `enum`,
  `namespace`, parameter properties or decorators. Imports use explicit `.mts` extensions.
- **Small modules with one job**, each opening with a comment that says what it is for and why it
  exists. Comments explain *why* (a constraint, a threat, a past bug), not what the next line does.
- **Guards in code, not in prompts.** If code can refuse something, it must; the model is told the
  rule as well, never instead.
- **Fail closed.** On doubt (an unreadable file, an unclear answer from GitHub, a missing setting),
  refuse and say why. Never silently fall back to something less safe.
- **Errors name the fix**: say what was wrong and what to do ("Run chmod 600 on it").
- **Configuration** goes in `config/trex.json` with a `TREX_*` override and validation in
  `src/core/config.mts`, and in the README's Settings table.
- **Audit** every action that changes something or crosses a boundary (`src/core/audit.mts`).
- **Dependencies**: avoid new ones. If you must add one, pin the exact version and say why in the PR.
- **No to-do or fix-me markers** in code (`scripts/hygiene.py` refuses them): open an issue instead.
- **No real identifiers**: tokens, user ids, emails, hostnames, organisation names. Use
  `example.com`, `U0123ABCD`, `your-org`.

## Testing rules

- Deterministic behaviour only; every test names the failure it guards against. A test no plausible
  bug could fail is removed. No restated constants, no re-tested library guarantees, no duplicates.
- Integration tests use a real MongoDB, a throwaway `trex_test_*` database per test.
- Model judgement is not tested here: add it to [`docs/evals.md`](docs/evals.md).
- No test may take over three minutes. A test file cleans up only what it started.
- For a guard, consider a mutation check: `scripts/mutation_check.py` breaks the code on purpose and
  confirms a test notices.

## Pull requests

1. One change per pull request, with the reason in the description.
2. `npm run check` passes and the integration tests for what you touched pass.
3. Docs updated where behaviour, settings or setup changed (README, `docs/`, `AGENTS.md`).
4. A limitation you knowingly leave is added to [`docs/known-limitations.md`](docs/known-limitations.md).
5. Security-relevant changes (anything under `src/runtime/`, `src/tasks/changes.mts`, `ci.mts`,
   `publish.mts`, `src/mcp/`, `src/slack/access.mts`, `images/gateway/`) say in the description which
   guard they touch and how it is tested.

## Reporting a vulnerability

Not in a public issue: see [`SECURITY.md`](SECURITY.md).
