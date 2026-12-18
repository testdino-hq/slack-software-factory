# Security

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this repository
(Security → Report a vulnerability). Include what an attacker controls (a Slack message, a ticket, a
web page, a file in a repository), what they gain, and steps to reproduce. You will get an answer
within a week.

## What Trex defends against

Trex treats everything a run reads as possibly hostile: Slack messages from people who may not ask,
tickets, web pages, attached files, repository contents and tool results. The design goal is that
such text can at worst produce a wrong answer, never a leaked credential, a write outside a draft
pull request, or a request to a private network.

The boundaries, and the code that enforces each, are listed in
[`docs/architecture.md`](docs/architecture.md#security-boundaries). What they do not cover is listed
in [`docs/known-limitations.md`](docs/known-limitations.md#security-relevant): read it before turning
on changes or tests.

## Operator responsibilities

- Keep `secrets/` owner-only and give every key the least access at its source (read scopes,
  viewer roles, a GitHub App limited to the repositories Trex should read).
- Keep `TREX_TASKS` off until every repository a change could reach has the CI guard.
- Review every draft pull request Trex opens as you would a stranger's.
- Run `node src/cli/trex.mts selftest` after Docker, OS or Claude Code upgrades.
