# Architecture

Trex is three long-running pieces (a Slack gateway, an orchestrator and a MongoDB queue) and one
short-lived piece per request: a headless Claude Code run. Everything a run reads is pinned, and
everything it can do is decided by code outside it, not by its instructions.

## Components

```mermaid
flowchart TB
    subgraph Slack
        U([Team member])
    end

    subgraph Host["Trex host (one always-on machine)"]
        GW["Slack gateway<br/><code>src/slack/</code><br/>Socket Mode, outbound only"]
        ORC["Orchestrator<br/><code>src/orchestrator/service.mts</code><br/>queue worker, limits, leases"]
        DB[("MongoDB<br/>requests · knowledge")]
        RUN["Run<br/><code>src/core/run.mts</code><br/>one process per run"]
        MIR["Mirrors &amp; snapshots<br/><code>data/mirrors</code>, <code>data/snapshots</code>"]
        TOOLS["Trex's tool program<br/><code>src/mcp/branches.mts</code>"]
        REM["Connection proxies<br/><code>src/mcp/remote.mts</code>"]
        AUD["Audit trail<br/><code>data/audit/</code>"]
    end

    subgraph Sealed["Per-run container (tasks and tests)"]
        CC["Claude Code CLI"]
        BR["Browser (Playwright)"]
    end

    GH[(GitHub<br/>via GitHub App)]
    EXT[(Tool servers<br/>Skald · GA4 · PostHog · Azure · Jira)]
    ANT[(Anthropic API)]

    U <-->|mention / answer| GW
    GW -->|enqueue| DB
    ORC -->|claim| DB
    ORC --> RUN
    RUN --> CC
    RUN --> AUD
    MIR -->|read-only bundle| CC
    GH -->|fetch, 1-hour token| MIR
    CC -->|"MCP (stdio on host,<br/>tools bridge in a container)"| TOOLS
    CC -->|MCP| REM
    REM -->|read-only calls only| EXT
    CC -->|via gateway proxy| ANT
    RUN -->|draft PR| GH
```

| Piece | Where | Job |
|---|---|---|
| Slack gateway | `src/slack/gateway.mts`, `bolt.mts` | Admits a mention (who, where), queues it, shows progress, posts the answer |
| Orchestrator | `src/orchestrator/service.mts` | The single queue worker: one run per thread, global and per-person limits |
| Store | `src/store/mongo.mts` | Durable queue; its invariants are enforced by database indexes |
| Run | `src/core/run.mts` | One request end to end: bundle, rules, CLI, check round, answer |
| Runtimes | `src/runtime/` | Where the CLI executes: `host` (this machine) or `container` (sealed) |
| Bundles | `src/core/bundle.mts`, `mirrors.mts`, `workspace.mts` | Every repository pinned at one commit, tracked files only |
| Tool program | `src/mcp/branches.mts` | Trex's own tools: branches, history, tickets, knowledge, files, sandbox, device lab |
| Connections | `src/mcp/remote.mts`, `connected.mts` | Proxies to tool servers that forward only read-only calls |
| Tasks | `src/tasks/` | Changes (rules, CI check, publish as draft PR) and browser tests (report) |
| Knowledge | `src/knowledge/` | Facts runs propose and a person approves, given to later runs |

## Life of a request

```mermaid
sequenceDiagram
    autonumber
    actor P as Person
    participant S as Slack
    participant G as Gateway
    participant Q as Queue (MongoDB)
    participant O as Orchestrator
    participant R as Run
    participant C as Claude Code

    P->>S: @trex why does sign-up fail for SSO users?
    S->>G: app_mention (Socket Mode)
    G->>G: allowed person? allowed channel?
    G->>S: 👀 reaction
    G->>Q: enqueue (thread, actor, text)
    O->>Q: claim next (limits, one per thread)
    O->>R: start run process
    R->>R: refresh mirrors, pin bundle (first message of a thread)
    R->>R: sort: question, change or test (toolless model)
    R->>C: rules + request + read-only bundle + tools
    loop investigation
        C->>C: read code, history, tickets, analytics
        R-->>G: progress ("✓ Read 8 files")
        G-->>S: edit status message
    end
    C->>R: answer
    R->>C: check round (settle what was left unchecked)
    C->>R: checked answer
    R->>Q: outcome
    G->>Q: poll outcome
    G->>S: answer in thread, ✅
```

Follow-ups in the same thread resume the same Claude session and read the same pinned commits.

## Three kinds of work

```mermaid
flowchart LR
    M[Message] --> I{"Sort<br/><code>src/tasks/intent.mts</code>"}
    I -->|question| Q["Read-only run<br/>Read, Grep, Glob + tools"]
    I -->|"change<br/>(TREX_TASKS=true)"| T["Task run in sealed container<br/>writable checkout"]
    I -->|"test<br/>(tests.hosts set)"| B["Test run in sealed container<br/>browser via gateway"]
    Q --> A1[Answer, checked and trimmed]
    T --> R1{"Change rules<br/><code>changes.mts</code>, <code>ci.mts</code>"}
    R1 -->|pass| PR[One commit, draft PR as the GitHub App]
    R1 -->|refuse| X[Explained refusal]
    B --> REP["report.html + screenshots<br/><code>report.mts</code>"]
```

Anything unclear is a question. Changes and tests are off unless the operator turns them on.

## The closed network

A run that edits files or drives a browser has no route to the internet. Its only exit is a gateway
container that holds the real credential and lets through only requests it recognises.

```mermaid
flowchart LR
    subgraph net["Docker network: internal, no route out"]
        RUN["Run container<br/>read-only root, non-root,<br/>no capabilities"]
        GWY["Gateway<br/><code>images/gateway/gateway.mjs</code>"]
    end
    RUN -->|"one-run pass,<br/>never the real key"| GWY
    GWY -->|real credential,<br/>listed request shapes only| ANT[(Anthropic API)]
    GWY -->|"CONNECT, TLS name checked,<br/>public addresses only"| HOSTS[("tests.hosts<br/>tasks.registries")]
    RUN -.->|"files only<br/>(tools bridge)"| HOST["Host: Trex's tools<br/>and connections"]
```

- The run never holds the Anthropic key, the GitHub token, Slack's token or any connection key.
- Tools reach the container through files (`src/runtime/toolbridge.mts`), four calls at a time.
- `trex selftest` checks the network and the gateway's refusals on your machine.

## Security boundaries

| Boundary | Enforced by |
|---|---|
| Who may ask | Slack user id on the event (`src/slack/access.mts`), never a display name |
| What a question run may do | Tool allowlist frozen in code (`src/core/rules.mts`) and CLI flags |
| What a connection may do | Only tools the server marks read-only, or listed in `allow` (`src/mcp/remote.mts`) |
| Where a run may connect | Public https only; private, loopback and metadata addresses refused at connect time (`src/mcp/guarded-http.mts`) |
| What a change may contain | Path and line rules on a frozen tree (`src/tasks/changes.mts`) |
| Where a change may be pushed | Never where CI would run it with secrets (`src/tasks/ci.mts`); draft PR only, never merged |
| Passwords and tokens in Slack | Taken out on arrival, kept by name (`src/tasks/logins.mts`) |
| What runs learn | Proposals only; a person approves (`src/cli/knowledge.mts`) |
| Everything | Append-only audit trail (`src/core/audit.mts`) |

The full list of what these do not cover is in [`known-limitations.md`](known-limitations.md).

## Data on disk

All of it under `data/` (ignored by git):

```
data/
  threads/      one JSON record per thread, plus its lock
  mirrors/      bare git mirrors, fetched as the GitHub App
  snapshots/    one read-only copy per repository commit (tracked files only)
  bundles/      a thread's pinned view: hard links into snapshots
  tasks/        writable checkouts for changes; git's record kept apart
  state/        per-thread scratch: test output, sandbox folders
  bridge/       tools-bridge messages and mid-run questions
  attachments/  files people attached in Slack
  logins/       passwords given for tests, by name
  audit/        audit.jsonl and per-run event files
  tools/        tool servers installed by scripts/install_tools.py
```
