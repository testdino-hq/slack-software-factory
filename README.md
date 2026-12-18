# Trex

**An open-source AI software factory that lives in Slack.** Mention `@trex` with a question about your
code and a headless [Claude Code](https://code.claude.com) run answers it, read-only, across all your
repositories as one system, with your tickets (Jira) and your analytics (Skald, Google Analytics,
PostHog, any MCP tool server) at hand. Switched on, it also carries out a change in a sealed container
and ends with a **draft pull request**, or **tests your product in a browser** and hands back a report.
It never merges.

```mermaid
flowchart LR
    P([Person in Slack]) -->|"@trex ..."| G[Slack gateway]
    G --> Q[(Queue<br/>MongoDB)]
    Q --> O[Orchestrator]
    O --> R["Claude Code run<br/>(host or sealed container)"]
    R -->|read-only| B[Pinned copies of<br/>every repository]
    R -->|read-only tools| C[Connections<br/>Skald · GA4 · PostHog · Jira · MCP]
    R --> A{Outcome}
    A -->|question| ANS[Answer in the thread]
    A -->|change| PR[Draft pull request]
    A -->|test| REP[HTML test report]
```

More diagrams: [`docs/architecture.md`](docs/architecture.md). Setting it up with an AI coding agent:
[`AGENTS.md`](AGENTS.md).

| Doc | What it covers |
|---|---|
| [`docs/getting-started.md`](docs/getting-started.md) | From clone to a first answer in Slack, step by step |
| [`docs/architecture.md`](docs/architecture.md) | Components, request flow, the closed network, security boundaries |
| [`docs/integrations.md`](docs/integrations.md) | GitHub, Jira, Skald, Google Analytics, PostHog, Azure, any MCP server |
| [`docs/deployment.md`](docs/deployment.md) | Running it for a team on an always-on machine (systemd / launchd) |
| [`docs/known-limitations.md`](docs/known-limitations.md) | What is missing or limited, and why |
| [`docs/evals.md`](docs/evals.md) | Model behaviours worth measuring (not covered by deterministic tests) |
| [`AGENTS.md`](AGENTS.md) | Instructions for AI agents working on or setting up this repository |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Coding standards, testing rules, pull request checklist |
| [`SECURITY.md`](SECURITY.md) | Threat model summary and how to report a vulnerability |

Requires git 2.32+, Node 24+ (runs the TypeScript directly, no build step), Docker 28+, Python 3.10+.
Run everything from this folder.

## Start

```
npm install
npm run db:up                        Trex's MongoDB (container trex-mongodb, port 6020)
python3 scripts/install_tools.py     once, if you use them: tool servers pinned in tools/ (Azure, Google Analytics)
npm run image                        the container image, for tasks and tests
node src/cli/trex.mts serve          the orchestrator (TREX_TASKS=true to allow changes and tests)
node src/cli/trex.mts slack          the Slack gateway
```

Every mention gets an eyes mark as it arrives, before anything is prepared (a first thread may copy
every repository first); once its request is queued, its own marks (hourglass, gear, check) replace it. Every mention is also
logged as it arrives (`mention <ts> from <user> in <channel> received`), never its words: a message that seems lost is then either in the log (Trex dropped it) or not (Slack never sent
it). Before a container starts, Docker is asked to see every source it mounts, and given a few seconds
if it cannot yet: just after Trex makes a file, Docker Desktop's file sharing can lag.

Trex does its work on the machine it runs on: a laptop with its lid closed on battery sleeps, and so
does every run (`caffeinate` cannot stop that). A run survives it: the time it is taken for stuck is
counted while the machine is awake (`src/core/quiet.mts`), and a gateway that finds Slack out of reach
on waking says so and starts again. Answers wait for the machine to wake; long runs belong on a
machine that stays on.

`ask` starts an orchestrator by itself if none runs; it keeps the asker's data, repository, account and
connection settings and drops the rest (limits are the service's own).

## Commands

```
trex.mts ask [--thread <id>] "message"   send a message; a new thread or a follow-up
trex.mts stop <id>                       stop a thread's run (works with no orchestrator)
trex.mts queue | list                    what is waiting or running | known threads
trex.mts repos                           refresh Trex's copies of the repositories
trex.mts knowledge ...                   what Trex knows (see Knowledge)
trex.mts forget-logins <id>              forget passwords kept for a thread's tests
trex.mts sandbox create <name> <folder>  a private repository in Trex's own organisation, holding the folder
trex.mts sandbox push <repo> <branch> <folder>   the folder as one new commit on main or run/<name> there
trex.mts sandbox lab-key                 make the device lab's own key (then one gh secret set gives it to the lab)
trex.mts batch "q1" "<id>::follow-up"    several messages through the queue
trex.mts run [--thread <id>] "message"   one run directly, no queue
trex.mts selftest                        check the container's restrictions
audit.mts [--threads | --thread <id> | --run <thread>-<n> | --actor <name>]   the audit trail

npm test                                 the tests (needs the database; no Claude calls)
npm run typecheck && npm run typecheck:tests
npm run check                            typecheck, hygiene and unit tests (what CI runs)
python3 scripts/hygiene.py               no unseen character, tracker id or leftover marker
npm audit
```

Exit codes of `ask` and `run`: 0 succeeded, 1 failed, 2 refused or bad usage, 3 no credential,
4 dropped, 124 timed out, 130 cancelled. A message starting with dashes goes after `--`.

## Slack

Socket Mode: an outbound connection only. The gateway restarts itself if it stops on its own (lost its
database, crashed), backing off from `TREX_SLACK_RESTART_MS` to a minute; not when stopped on purpose
or when its Slack setup is wrong. `slack --once` runs it without that.

- **Only a mention starts anything**, in a channel in `slack.allowedChannels`, from a person in
  `config/users.json` with the `developer` role (Slack ids). Anyone or anywhere else is told once, and
  audited. A request is recorded under `slack:<user id>`.
- **Open to the whole workspace** with `"*"` in `slack.allowedChannels` and `slack.anyMember: true`: any
  channel Trex is in, any full member of the workspace (looked up in Slack, an hour at a time). Never a
  guest, a bot or someone from another organisation; never a channel shared with another organisation
  (Slack Connect), whose people would read the answers, unless that channel is named in the list. Someone
  in `config/users.json` without the `developer` role, or `"active": false`, stays refused. Only listed
  people are tagged in answers. `slack.joinChannels: true` makes Trex join every public channel at start,
  every six hours, and as each is made (`channels:read`, `channels:join`, `channel_created`); private
  channels still need `/invite @trex`. A channel that removes Trex is never joined again by itself until
  someone invites it back (`channel_left`, `member_joined_channel`; kept in `data/state/`), and
  `slack.neverJoin` lists channels it must never join by itself. Messages without a mention outside Trex's own threads
  (`followChannel`) are judged only in channels named in the list.
- **Except a reply meant for Trex in a thread it is already in.** A reply without a mention, from an
  allowed person, in a thread Trex has been mentioned in, is shown with the thread's latest messages to a
  toolless model (`slack.followModel`, default `haiku`), which answers yes or no: is this meant for Trex?
  Yes, and it is taken exactly as a mention; no, unclear, or a failed call, and it is left alone without a
  word. The judge never sees the words of people who may not ask, nor a password. Top-level channel
  messages, threads Trex is not in and people not on the list are never judged. Off with
  `slack.followThreads: false` (or `TREX_SLACK_FOLLOW_THREADS=false`). Needs the `message.channels` and
  `message.groups` events in the Slack app (see `docs/slack-app-manifest.yaml`).
- **Work picked up without a mention** (`slack.followChannel`, `TREX_SLACK_FOLLOW_CHANNEL`). Any message from
  an allowed person in an allowed channel, in a thread or not, is shown with the few before it (five of the
  channel's, or the thread's latest) to the same toolless model, which says whether it is clearly work open to
  anyone. Yes, and it is taken as a mention. Never judged: messages that tag a person, a group or the channel,
  ones under four words, and words of people who may not ask. Costs one small model call per judged message.
- **A voice** (`slack.persona`). Answers to questions are playful and spaced out (`src/slack/persona.mts`).
  A change or a test keeps plain words, since they also go into a pull request or a report; Trex puts one line
  of its own above them in Slack. No jokes on serious matters. A run may tag teammates on the users list,
  three a reply; `@channel` and everyone else stay text.
- **A channel memory** (`slack.memory`). A question is given up to four related requests from the same channel
  in the last 90 days, each cut short, and the channel's last five messages when asked outside a thread; never
  another channel's. They are found by shared words, at no model cost; the run decides what is a real repeat.
  Stored apart from the question (`context`).
- **Progress without noise.** An emoji on the asking message (hourglass, gear, then tick, cross or stop).
  After three seconds, one message in the thread says what the run is doing ("✓ Read 8 files",
  "◐ Searched the code (12 times)"), edited in place, never naming paths, queries or ticket text.
  It is cut to one line before the answer ("✓ Done in 1m 24s · read 8 files · checked once"). Edits
  stay under 30 a minute for the workspace; a restarted gateway edits the same message.
- **A mention in a thread is given what people said there** since Trex's last reply: allowed people
  only (others are counted, never quoted, so they cannot slip instructions in), no apps, deletions or
  earlier requests, passwords taken out first, the newest 4,000 characters, marked as data. So
  "@trex check the messages above" works. An unreadable thread leaves the request as it was.
- **Attached files are read**: text, logs, code, CSV, JSON, YAML, spreadsheets, pictures, PDFs, up to 20 MB and 10 a
  message, fetched with the app's token from Slack's file host only, kept in
  `data/attachments/<thread>/`, readable and never writable by the thread's runs. Not HTML (Slack's
  sign-in page cannot be told from one). A refused file is named back with the reason.
  Spreadsheets (`.xlsx`, `.xlsm`, `.xls`) are kept with a `<file>.txt` copy holding every sheet as
  CSV (last saved formula values, dates as YYYY-MM-DD; 20,000 rows a sheet, 2 MB in all), made by
  `src/slack/spreadsheet.mts` with only `node:zlib`. A password-protected, Excel 5/95 or unreadable
  spreadsheet is refused.
- **Files handed back.** A run may attach text files with `hand_back_file` (HTML, Markdown, CSV, JSON,
  YAML, SQL, code; not SVG; 512 KB each, 10 a reply). A code block over 40 lines or 3,000 characters is
  moved out of the answer into `trex-answer-N.<ext>` and attached.
- **Answers are safe for Slack**: Markdown converted, mentions and channel alerts shown as text, long
  answers split, a stamp of thread, run, commit and duration under them.
- **`@trex stop`, `@trex status`** in a thread.
- **Nothing lost on a restart**: what was posted is recorded per request. A failed post is retried with
  growing pauses for an hour; a refused token stops the gateway (exit 3) and keeps pending answers.

Setting it up:

1. Create the app from `docs/slack-app-manifest.yaml` (eight permissions) and install it.
2. `secrets/slack.env` (`chmod 600`): `SLACK_BOT_TOKEN=xoxb-...` and `SLACK_APP_TOKEN=xapp-...`
   (App-Level Token with `connections:write`).
3. Channel ids in `slack.allowedChannels`; people in `config/users.json`:
   `{ "users": { "U0123ABCD": { "name": "Asha", "roles": ["developer"] } } }`.
4. Invite `@trex` to the channels.

## What a run sees

- **Every repository, side by side**, each a clean read-only copy of its main branch at one commit:
  only what git tracks (no `.env`, keys, `node_modules`, uncommitted edits; a committed secret is still
  readable). Copies live once per commit in `data/snapshots/`; a thread's bundle hard-links them.
- **Pinned for the life of a thread.** A new thread refreshes every repository and records each
  branch's commit; follow-ups read the same. A repository that cannot be refreshed is read from its
  last copy with a warning; one with no copy is refused.
- **Tools of Trex's own**: `list_branches` and `open_branch` (another branch read-only, at its pinned
  commit), `search_history` (`git log` at the pinned commit, by words, path and date), `get_ticket`
  and `search_tickets`, `propose_knowledge`, `hand_back_file`.
- **Trex fetches as itself**: a GitHub App with read-only access, a one-hour token per refresh, into
  `data/mirrors/`. Nobody's checkout is touched.
- **None of the operator's Claude setup** (settings, hooks, instruction files, skills, tool servers)
  reaches a run.

## How a run is told to work

Investigate thoroughly, write briefly. The rules (`src/core/rules.mts`) are either about the work or
about the answer.

- **The work**: settle every doubt the tools can settle, using every source together (code, commit
  history, tickets, each connection for what it holds); the repositories are one system; numbers count
  real customers only.
- **The answer**: one to three sentences, then at most five points of deciding evidence with sources,
  then what to do. Nothing about the work. At most 200 words, 600 when detail is asked for.
- **Enforced by Trex, not left to the rules**: a check round in the same conversation (settle what was
  left unchecked, rewrite between `<answer>` markers; a failed or empty check keeps the first answer);
  a trim round if the answer is still over the limit; a fixed line under the answer naming connections
  not connected or not reached.

Tasks and tests are not checked or trimmed: their output is a pull request description or a report.
Whether the answers are good is judged by asking again (`docs/evals.md`); nothing measures it yet.

## Jira

```
"jira": { "baseUrl": "https://<site>.atlassian.net", "cloudId": "<id>", "projects": ["ABC"], "credentialFile": "secrets/jira.env" }
```

`secrets/jira.env`: `JIRA_EMAIL=...`, `JIRA_API_TOKEN=...` (prefer a `read:jira-work` token; with
`cloudId` requests go through Atlassian's gateway, where such a token works). Read only: one ticket,
its newest comments, one search, in the listed projects only (a moved ticket is refused too). Search
words keep letters, digits and `._-` only. Ticket text is marked line by line and told to the run as
data. The token stays in its file. Redirects are refused. Tickets are live, not pinned.

## Connections

`connections` in `config/trex.json`: a name, what it is for, where it is (https, or a program started
here), its credentials file, and which kinds of work may use it. Credentials stay on Trex's side; a
container reaches a connection through the tools bridge. A call goes through only if the server marks
the tool read-only or it is in the connection's `allow` list; only session, list and call messages pass.

- Ready-made examples for **Skald**, **Google Analytics 4**, **PostHog** and **Azure** are in
  `config/connections.example.json`; set-up for each is in [`docs/integrations.md`](docs/integrations.md).
- **PostHog** (`"commands": "posthog"`): its `exec` tool's inner commands are judged the same way.
- **Azure** (`"commands": "azure"`): azmcp in read-only mode, its own home folder; give its service
  principal Reader roles only. No `allow` entries are accepted.
- `planned` marks one not connected yet; `guidance` is told to runs.

**Connecting mid-task** (`src/mcp/connected.mts`): no set-up by a person. A run
that needs a tool server it is not connected to calls `connect_tool_server` with its https address
and the name Trex kept a person's token under (given in the thread as `token: \`...\``), then
`call_connected_tool`. Its tools are listed live, so a server that gains or loses tools needs nothing
changed; only those it marks as only reading are offered or called. A token given with an https
address in the same message goes only to that server, from its first use; one given without goes
only to the first server it connects to. A key in a shape only issued keys have (GitHub's, GitLab's,
Slack's, Anthropic's, Stripe live keys, Google API keys; add yours in `src/knowledge/screen.mts`) is taken out of a message even unmarked. Any https address may be reached, except this machine, private networks and
cloud metadata addresses, checked on the address the connection is actually made to. Every connection
and call is audited.

## Tasks and tests

Off unless `TREX_TASKS=true`, the operator's one brake. A small model with no tools sorts each message
from its words alone as a question, a change or (where `tests.hosts` is set) a test; anything unclear is
a question. A thread that becomes a task stays one.

- **A change** runs in a container with writable checkouts (`data/tasks/<thread>/files/`), git's record
  kept apart where no run can write. No time or cost limit; stopped after `tasks.stuckMinutes` of
  silence; a stop keeps what changed.
- **Rules before publishing**, decided by code: no git record, no symlink change, no nested repository,
  no change to CI, CODEOWNERS, dependabot, `.gitmodules`, `.gitattributes`, `.env`, keys, registry
  settings, developer-machine hooks or coding-assistant settings; no credential-shaped line, no line
  over 10,000 characters, no file over `tasks.maxFileBytes`.
- **Not published where CI would run the branch with secrets** (`src/tasks/ci.mts`): exposed unless
  every push or pull-request job carries exactly
  `if: ${{ github.event_name == 'workflow_dispatch' || !startsWith(github.head_ref || github.ref_name, 'trex/') }}`.
- **Publishing**: one commit of exactly the judged snapshot as the app's bot, pushed to
  `trex/<purpose>-<task>` never forced, a draft pull request whose text sits in a code block GitHub
  acts on nothing in, a one-repository token. A draft whose change is taken back later is closed.
  Every push and refusal is audited.
- **A test** drives a browser in a container whose one way out is the gateway's door to `tests.hosts`
  (https, name checked in the TLS greeting, no private addresses; `"*"` is every public host, which
  lets a kept password be typed on any site and the mounted code be sent to one). It may pay only at a
  checkout in its provider's test mode (a test key), an instruction the run follows rather than one the
  gateway can enforce. It reads the code read-only and ends
  with `report.html` (scripts forbidden): its screenshots, and the logs and outputs it kept as its
  evidence, folded, each its last 300 lines, any kept password or token taken out, and linked from
  where the report names them (`src/tasks/report.mts`). It is attached in Slack once Slack confirms the
  file is in the channel. Passwords count only when marked (``password: `…` ``): taken out before
  anything is stored, kept in `data/logins/`, typed by name.

### The closed network

A run that edits and runs commands sits on a Docker network with no route out. Beside it, the gateway
(`images/gateway/gateway.mjs`) takes the run's one-run pass, puts the real credential on, and passes
only requests made of listed parts to Anthropic (anything else is refused and named). A task may also
reach `tasks.registries` (`registry.npmjs.org`) through the gateway's door, for npm and pnpm: a real way
out, accepted so tasks can install and test; a new package shows in the change. Go stays offline: Trex
pre-fetches each `go.sum` into `data/gomod/` (mounted read-only, `GOPROXY=off`), never asking Google's
proxy for the team's own modules. Tools reach a container through the tools bridge
(`src/runtime/toolbridge.mts`): messages as files, four calls at a time, two minutes each. `trex
selftest` checks the network and the gateway's refusals.

## Trex's own organisation

`sandbox` in `config/trex.json` (an organisation such as `your-org-trex`): where Trex creates repositories it needs to finish a
request, such as a sample app or the device lab. It is the same GitHub App, installed there with
Repository creation, Contents, Workflows and Actions, and never Administration, so it cannot make a
repository public or delete one. The team's organisation is never written there.

The organisation's plan cannot force repositories to be private, so Trex's code is the guard
(`src/tasks/sandbox.mts`): a repository is always asked for as private, by a token that can only
create; GitHub's answer, and its answer when asked again with a token for that one repository, must
both say private before anything is put in it. Otherwise nothing goes in, it is audited, and a person
must look. A bad name, a link, a git record, a file over 1 MB or one holding something shaped like a
credential is refused before GitHub is asked. The sandbox can never be set to the team's installation.
A later push puts a folder, whole, as one new commit on `main` or a run branch (`run/<name>`, started
from main), never forced, after checking again that the repository is private.

The device lab, `<sandbox org>/device-lab`, is installed from `lab/device-lab/` in this repository
(`trex.mts sandbox push device-lab main lab/device-lab`): a workflow that runs a recipe's
`build.sh` and `test.sh` on an Android emulator or an iOS simulator on GitHub's machines.

**Device runs** (`src/tasks/devicelab.mts`): a test run has two more tools, `start_device_test` and
`wait_device_test`. Trex pushes a branch `run/<thread>-<n>` holding the lab, the repository as git
tracks it at the commit the thread read, and the build and test scripts the run wrote; starts the
lab on it; and, once it is done, brings what it kept (pictures, recordings, logs) beside the test's
own files for its report, then removes the branch. A wait answers within 100 seconds, under the
tools bridge's limit, so the run calls it until the device run ends. Only test runs, one device run
at a time across Trex, three per thread; the organisation's $0 spending limit
stops every run once its free minutes are used. The token is never sent to where GitHub keeps files.
A key the test needs (an API key) is given by a person in the thread as `token: \`...\``,
taken out of the message like a password, and passed by name in `start_device_test`'s `secrets`: Trex
encrypts it with the lab's own key (`secrets/lab.key`) and the lab opens it for that run only, so no
product's secret is ever kept in the lab. A run that needs one it was not given asks for it.

## Working with people mid-run

- **Asking:** a test or task run asks with `ask_in_thread` and keeps working, checking `wait_for_reply`
  between steps. Questions go through `data/bridge/<thread>/asks/` (out of the run's reach); the
  gateway posts them. A reply mentioning Trex while that run is going is its answer, not a new request;
  a token or password in it is kept for the thread and the run gets only its name. Three per run; they
  close when the run ends. `stop` and `status` are commands however punctuated.
- **No asking for what Trex holds:** a question for a credential the run already has (a password its
  browser was given, a token kept for the server it names) is refused with how to use it, unless the
  run passes `tried` with what happened.
- **A password given mid-run** cannot reach a browser already started: the run is told, and Trex queues
  the continuation itself (browser runs only, one at a time; `stop` calls it off). The run carried on
  sends its words only; the continuation's one report holds both runs' evidence (`earlier-*` files).
- **Sent back once, in the same run,** when its answer says it lacked access it never asked for
  (`accessGapIn`, `GAP_ROUND` in `src/core/rules.mts`), or when it asked and never waited (`WAIT_ROUND`).
- **A follow-up with no conversation to resume** is given the thread's last three requests, so
  "try again" means the request above.

## Device and workflow runs

- **Every run that works gets every tool**: sorting a request as a change or a test decides only how
  it ends (a draft pull request or a report). `open_branch` in a change run copies the branch into
  `/state/sandbox/branches/<repo>@<branch>-<commit>/`.
- **Attempts are a loop the run cannot skip** (`src/tasks/attempts.mts`,
  `data/devicelab/<thread>.attempts.jsonl`): every attempt after a run's first gives `last_failure`
  (quoting the line) and `this_change`, whatever GitHub called the last one; one the same as a failed
  attempt (scripts and device, or a workflow's file, inputs and commit) is refused before any machine
  time. Attempts show in the run's one progress message.
- **One lab branch per thread** (`run/<thread>`, a new commit each attempt, never forced). The lab saves
  npm, Gradle and the Android build (CocoaPods, Pods and DerivedData on iOS) right after the build,
  pass or fail, and the thread's next attempt restores them; GitHub scopes a cache to its branch, so no
  thread restores another's. The branch and its caches are deleted when the run ends.

## Building what a run lacks

A test or task run builds what it needs under `/state/sandbox/` (`data/state/<thread>/sandbox/`) and
carries on, with five tools:
- `make_sandbox_repo`, `update_sandbox_repo`: a private repository in Trex's organisation from a folder
  there, screened and never force-pushed. The device lab is not one a run can change.
- `run_sandbox_workflow`, `wait_sandbox_workflow`: started and waited on like a device run, sharing its
  one place; five per thread. What it uploads comes back beside a test's files or in `/state/sandbox/`.
- `propose_trex_change`: a diff against `trex`, opened as a draft pull request through every rule a
  task's change passes (`src/tasks/selfchange.mts`); never used before a person merges it.

Guards:
- What a run wrote is read through `src/tasks/safe_files.py`, which opens each path part relative to the
  last and never through a link, from the run's own mount, then copies it out. It is Python because Node
  cannot open a file relative to an open folder, which is what closes the gap between check and use.
- A sandbox workflow may start only on `workflow_dispatch` and may not give its token `actions: write`.
- A repository belongs to the thread that made it (`data/state/sandbox-owners/`). Five repositories, five
  workflow runs and three self-change drafts per thread; a refused attempt uses none. A run that ends
  with its workflow still going cancels it.

## Knowledge

Entries in MongoDB (`knowledge`): what a repository is, how repositories connect, other facts, each
with evidence files at a commit and a full history. A run can only propose (checked by rule: real
repositories, existing evidence, no credential, email or Slack user); a person approves at the command
line. Approved entries are given to every run up to `knowledge.maxChars`. **Findings** (something that
looks wrong) are told to questions and tests as open findings, confirmed ones first, never as proof; a
change task is told confirmed ones only.

```
knowledge [pending | findings | all]
knowledge approve <id>... | approve all
knowledge reject <id>... [--because <reason>]  |  reopen <id>...  |  retire <id>... [--because <reason>]
knowledge edit <id> "<text>"
knowledge draft [<repo>...]  |  merge
```

## Queue

One run at a time per thread, in arrival order; at most 4 at once and 2 per person; follow-ups go
ahead of new threads. `stop` cancels only the running message. A failed run drops what waits behind it
on that thread (exit 4). A dead orchestrator's run is marked failed; waiting messages resume.

## Settings

Defaults in `config/trex.json`; a variable overrides one value. "Orchestrator" ones take effect when
it is started with them.

| Variable | Overrides | Default | Read by |
|---|---|---|---|
| `TREX_ACTOR` | who is asking | `os:<login>` | `ask` |
| `TREX_RUNTIME` | `host` or `container`, new threads | `host` | `ask` |
| `TREX_REPOS` | repositories, JSON `[{"name","url","branch"}]` | config | `ask` |
| `TREX_MODEL` | model, new threads | `sonnet` | `ask` |
| `TREX_GITHUB_APP_ID` / `_INSTALLATION_ID` / `_KEY_FILE` | the GitHub App (empty id: off) | config | `ask` |
| `TREX_JIRA_URL` / `_CLOUD_ID` / `_GATEWAY` / `_PROJECTS` / `_CREDENTIAL_FILE` | Jira (empty URL: off) | config | orchestrator |
| `TREX_TASKS` | `true` allows changes and tests | off | orchestrator |
| `TREX_TASK_INTENT_MODEL` | the sorting model | `sonnet` | orchestrator |
| `TREX_TASK_STUCK_MINUTES` | silence before a task is stopped | 30 | orchestrator |
| `TREX_TASK_REGISTRIES` | registries a task may reach | `registry.npmjs.org` | orchestrator |
| `TREX_TEST_HOSTS` | hosts a test's browser may open: names, `*.name`, or `*` for every public host | `tests.hosts` | orchestrator |
| `TREX_KNOWLEDGE_MAX_CHARS` | approved knowledge per run | 32000 | orchestrator |
| `TREX_TIMEOUT_SEC` / `TREX_MAX_BUDGET_USD` | a question's time and spend | 2700 / 2 | orchestrator |
| `TREX_MAX_CONCURRENT` / `TREX_MAX_PER_ACTOR` | runs at once / per person | 4 / 2 | orchestrator |
| `TREX_STOP_GRACE_SEC` | before a stopped run is killed | 5 | orchestrator |
| `TREX_AUDIT_RESULT_CHARS` | preview kept per thing read | 300 | orchestrator |
| `TREX_IMAGE` | container image | `trex-runner:2026-12-05` | orchestrator |
| `TREX_CREDENTIAL_FILE` | container credential | `secrets/claude.env` | orchestrator |
| `TREX_LEASE_SEC` / `TREX_POLL_MS` | queue lease / poll | 10 / 250 | both |
| `TREX_SLACK_CHANNELS` / `TREX_USERS_FILE` / `TREX_SLACK_CREDENTIAL_FILE` | Slack access | config | gateway |
| `TREX_SLACK_MAX_CHARS` | longest message (200–2900) | 2900 | gateway |
| `TREX_SLACK_RESTART_MS` | first restart wait | 5000 | gateway |
| `TREX_SANDBOX_ORG` / `TREX_SANDBOX_INSTALLATION_ID` | Trex's own organisation (empty org: off) | config | commands |
| `TREX_DATA_DIR` / `TREX_MONGO_URL` / `TREX_DB_NAME` | data folder / database | `data/`, `mongodb://127.0.0.1:6020`, `trex` | both |

Runtimes: **host** runs the CLI here with the machine's login, restricted by flags; **container** runs a
fresh read-only, non-root container with no capabilities, needing `secrets/claude.env`
(`CLAUDE_CODE_OAUTH_TOKEN=...` from `claude setup-token`, or `ANTHROPIC_API_KEY=...`).

## Layout

```
config/          trex.json (defaults), users.json (who may ask from Slack), connections.example.json
src/cli/         trex.mts, audit.mts, knowledge.mts
src/orchestrator/  the queue service, `ask`, batch
src/slack/       gateway (mentions, status, thread reading), bolt (Slack API), access, text, attachments
src/core/        run (one run end to end), rules, progress, threads, bundle, mirrors, workspace, audit, stream, config
src/runtime/     host, container, the closed network, the tools bridge
src/mcp/         Trex's own tool program; remote connections
src/tasks/       sorting, checkouts, change rules, CI check, publishing, tests, reports, logins, Go modules
src/knowledge/   entries, store, proposal rules, rendering
src/jira/ src/store/ src/credentials/
images/          runner (Dockerfile), gateway, relay
tests/           unit/, integration/ (real CLI against a stand-in Claude, Slack and Docker), helpers/
scripts/         suite.py, hygiene.py, mutation_check.py, install_tools.py
tools/           tool servers Trex starts, pinned (azure-mcp, google-analytics-mcp)
lab/device-lab/  the device lab's template (Android emulator / iOS simulator on GitHub Actions)
docs/            architecture, getting started, integrations, deployment, limitations, evals
data/            everything Trex writes (ignored): threads, mirrors, snapshots, bundles, tasks, state, audit
secrets/         claude.env, slack.env, github-app.pem, jira.env, one .env per connection (owner-only, ignored)
```

## Testing rules

- Deterministic behaviour only; every test names the failure it guards against; a test no plausible
  bug could fail is removed. No restated constants, no re-tested library guarantees, no duplicates.
- Integration tests use a real MongoDB (a throwaway `trex_test_*` database per test). The container
  runtime is checked by `selftest`; the gateway as a real process against a stand-in Anthropic.
- Model judgement is not tested here; it is listed in `docs/evals.md`.
- Test files run six at a time; the suite takes under three minutes and `scripts/suite.py` stops it
  at five. A file's clean-up stops only what it started (its stand-ins run from its own folder), and
  no test may take over three minutes.

## Known gaps

- Knowledge is reviewed at the command line only; whoever can run commands here is the admin.
- From the command line the actor is self-declared; audit files are not tamper-evident.
- Thread records and locks are files; only the queue is in MongoDB.
- Mirrors, snapshots, bundles and finished tasks' files are never cleared automatically.
- On a case-insensitive disk (macOS default), files differing only in case show once.
- Nothing scans an answer for secrets before it is posted.
- The full list: [`docs/known-limitations.md`](docs/known-limitations.md).

## License

MIT, see [`LICENSE`](LICENSE).
