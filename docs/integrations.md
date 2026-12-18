# Integrations

Trex reads three kinds of outside systems:

1. **Your code**: through a GitHub App (or the machine's own git login, for trying it out).
2. **Your tickets**: Jira, built in.
3. **Everything else** (analytics, cloud, monitoring): *connections*, which are MCP tool servers.

Every credential lives in its own owner-only file under `secrets/` (`chmod 600`), is read only by
Trex's side, and never reaches a run. Every integration is read-only unless stated otherwise.

## GitHub (code, pull requests)

Without `github` in `config/trex.json`, Trex fetches with whatever git login the machine has. That is
enough to try it. For a team, create a **GitHub App** so Trex acts as itself with short-lived tokens:

1. GitHub → Settings → Developer settings → GitHub Apps → New. No webhook, no callback URL.
2. Repository permissions:

   | Permission | Level | Used for |
   |---|---|---|
   | Metadata | Read | always required |
   | Contents | Read and write | fetching (read); publishing a change's branch (write, only with `TREX_TASKS=true`) |
   | Pull requests | Read and write | `read_pull_request`; draft pull requests and comments |

   Read-only Trex (questions only) needs Contents: Read and Pull requests: Read.
3. Install it on your organisation, on the repositories Trex may read.
4. Generate a private key and save it as `secrets/github-app.pem` (`chmod 600`).
5. In `config/trex.json`:

   ```json
   "github": {
     "appId": "123456", "installationId": "7890123", "keyFile": "secrets/github-app.pem",
     "botName": "your-app-name[bot]", "botEmail": "<bot user id>+your-app-name[bot]@users.noreply.github.com"
   }
   ```

   The bot user id is `id` from `https://api.github.com/users/your-app-name%5Bbot%5D`.
6. List repositories as `https://github.com/<owner>/<name>.git` in `repos`.

Every token Trex mints lasts an hour and is scoped to the one repository and the permissions needed
for that call (`src/credentials/github.mts`).

**CI safety.** Trex refuses to push a change where CI would run the branch with secrets. Every
`push` or `pull_request` job in the target repository must carry exactly:

```yaml
if: ${{ github.event_name == 'workflow_dispatch' || !startsWith(github.head_ref || github.ref_name, 'trex/') }}
```

### Trex's own organisation (optional)

For the device lab and for repositories a run builds (a sample app, a fixture), create a **separate**
GitHub organisation, install the same app there with Repository creation, Contents, Workflows and
Actions (never Administration), and set:

```json
"sandbox": { "org": "your-org-trex", "installationId": "<that installation's id>" }
```

Trex checks every repository there is private before anything is pushed. It refuses a sandbox that
points at your main installation. Create the device lab with
`node src/cli/trex.mts sandbox create device-lab lab/device-lab` (later updates:
`sandbox push device-lab main lab/device-lab`), then
`node src/cli/trex.mts sandbox lab-key` and the `gh secret set` it prints.

## Jira (tickets)

```json
"jira": { "baseUrl": "https://<site>.atlassian.net", "cloudId": "<id>", "projects": ["ABC"], "credentialFile": "secrets/jira.env" }
```

- `cloudId`: from `https://<site>.atlassian.net/_edge/tenant_info`. With it, requests go through
  Atlassian's gateway, where a scoped `read:jira-work` token works.
- `secrets/jira.env`: `JIRA_EMAIL=...` and `JIRA_API_TOKEN=...`.
- Runs get `get_ticket` and `search_tickets`, in the listed projects only. Ticket text is marked as data.

## Connections (MCP tool servers)

A connection is an entry in `connections` in `config/trex.json`. Copy one from
[`config/connections.example.json`](../config/connections.example.json) and adjust it.

| Field | Meaning |
|---|---|
| `name` | Lower-case, no `__`. Tools appear to runs as `mcp__<name>__<tool>` |
| `about` | One line runs are told: what this holds |
| `url` *or* `run` | An https MCP endpoint, or a program started here (stdio) |
| `credentialFile` | Owner-only file under `secrets/` |
| `credentialName` | Variable name(s) in that file, comma-separated. For `url`, the first is sent as the bearer token; for `run`, all are given to the program as its environment |
| `allow` | Tools callable even though the server does not mark them read-only. Keep empty |
| `for` | Which kinds of work may use it: `question`, `change`, `test` |
| `guidance` | How to use it well, told to runs (600 characters at most) |
| `planned` | Set to say why it is not usable yet. Runs then say "not connected" instead of guessing |
| `commands` | `posthog` or `azure`, for those servers' special shapes (below) |

**The read-only rule.** A call goes through only if the server marks the tool `readOnlyHint: true`
or it is listed in `allow`. Only session, list and call messages pass. Each call is audited. A
`run` program gets an empty, throwaway `HOME` and only `PATH` plus its credentials, so no sign-in on
the machine can stand in for them.

After changing connections, restart the orchestrator. Check one by asking
`node src/cli/trex.mts ask "which connections do you have, and what does each hold?"`.

### Skald (web analytics from server logs)

Skald reads your website's own server log, so it counts every visit (cookie banners and blockers
do not lower it), plus AI assistants and crawlers.

1. In Skald, create an API token for the site with the scopes for reading figures and the AI
   assistant (MCP). A token reads one site, so give each site its own connection (`skald`,
   `skald_docs`, ...).
2. `secrets/skald.env`: `SKALD_API_KEY=...`
3. Copy the `skald` entry and set `url` to your Skald host: `https://<your-skald-host>/traffic-mcp`.

### Google Analytics 4

Uses Google's own server, [`analytics-mcp`](https://github.com/googleanalytics/google-analytics-mcp).
Its read tools are marked read-only, and it has no write tools unless started with `--allow-write`
(do not add that).

1. In a Google Cloud project, enable the **Google Analytics Admin API** and **Google Analytics Data API**.
2. Create a service account and a JSON key for it. Store the key outside the repository, owner-only
   (`chmod 600`), for example `secrets/ga-service-account.json`.
3. In Google Analytics → Admin → Property access management, add the service account's email as a
   **Viewer** on each property Trex may read.
4. Install the server once: `python3 scripts/install_tools.py google-analytics-mcp` (needs
   `python3-venv`; it installs the version pinned in `tools/google-analytics-mcp/requirements.txt`).
5. `secrets/google-analytics.env`:

   ```
   GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/trex/secrets/ga-service-account.json
   GOOGLE_CLOUD_PROJECT=your-gcp-project-id
   ```

6. Copy the `google_analytics` entry.

### PostHog (product analytics)

1. In PostHog, create a personal API key with read scopes only (and the MCP scope).
2. `secrets/posthog.env`: `API_KEY=...`
3. Copy the `posthog` entry. `"commands": "posthog"` makes Trex look inside PostHog's single `exec`
   tool and apply the read-only rule to each inner command. To pin one project, use
   `https://mcp.posthog.com/mcp?project_id=<id>`. For PostHog EU, use the EU host.

### Azure (cloud resources, logs)

1. `python3 scripts/install_tools.py azure-mcp`.
2. Create a service principal with **Reader** on the subscription and **Log Analytics Reader** on
   the workspaces runs may query. Nothing more.
3. `secrets/azure.env`: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SUBSCRIPTION_ID`.
4. Copy the `azure` entry. Trex always starts it with `--read-only` and refuses any `allow` entry.

### Any other MCP server

Most vendors now publish one (Sentry, Grafana, Datadog, Linear, Stripe, Cloudflare, ...):

- **Hosted (https)**: `url` plus a token in `credentialFile`, sent as `Authorization: Bearer`.
- **Local program (stdio)**: pin it under `tools/<name>/` (a `package.json` + `package-lock.json`,
  or a `requirements.txt`), install with `scripts/install_tools.py`, and point `run` at
  `data/tools/<name>/...`.
- Start with `allow: []`. If a tool you need is not marked read-only but only reads, add it to
  `allow` by name, after reading its source.
- Write `guidance` for what a run must know to use it well: which ids to start from, which time zone
  dates are in, which numbers are people and which are requests.

### Connecting mid-task, without configuration

A run that needs a server it is not connected to can call `connect_tool_server` with an https
address. A person gives the token in the thread as ``token: `...` ``. Trex takes it out of the
message, keeps it by name, and binds it to that one server (`src/mcp/connected.mts`). Only tools
marked read-only are offered, and private network addresses are refused.
