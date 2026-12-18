# Known limitations

What is known to be missing or limited, and why. Fixed items are not listed: the code and the tests
record those. Concerns about the model's judgement are in [`evals.md`](evals.md). Contributions
that close any of these are welcome; see [`CONTRIBUTING.md`](../CONTRIBUTING.md).

## Security-relevant

Read these before turning on changes (`TREX_TASKS=true`) or setting `tests.hosts` to `"*"`.

- **With `tests.hosts` set to `"*"`, a kept password can be typed on any site.** Playwright's
  `--secrets` fills the real value wherever the run types its name. The run is told to type it only
  on the product's sign-in page, and text planted on a page could talk it out of that. Fix: tie each
  kept password to the origin it was given for.
- **With `tests.hosts` set to `"*"`, a test run can send what it reads to any public site.** Anything
  in the container can use the gateway's door. Fix: give only the browser process the door, or list
  named hosts.
- **Paying only in a payment provider's test mode is an instruction, not a check.** The gateway cannot
  read encrypted traffic. Test against an environment that holds only test keys.
- **The change rules look at paths and added lines only.** A harmful but ordinary-looking change
  passes. `CLAUDE.md` and `AGENTS.md` can be changed (instructions planted for the next assistant). The
  credential search knows issued token shapes only. Human review of the draft pull request is the control.
- **npm's registry is a way out for tasks**: a misled task could encode what it read in requests, and
  install scripts of new packages run in the container. New packages show in the change.
- **No scan of outgoing Slack text for secrets.** A secret committed to a repository could be repeated
  into a channel.
- **An attached file is guarded only by being called data.** Planted instructions reach a run as any
  repository file does.
- **A run may connect to any public https tool server** a person names. A misled run could send what
  it has read to a server of its choosing, through read-only tools. Tokens stay bound to the server
  they were first used with. Giving the address together with the token closes the first-use window.
- **A server's own "read-only" marking is trusted**, for configured connections and mid-task ones.
- **Run isolation on the host runtime rests on CLI flags** (`--setting-sources ''`,
  `--disable-slash-commands`, `--strict-mcp-config`) and the CLI refusing reads outside the run's
  folder. Re-check after every Claude Code upgrade.
- **Sandbox repositories are kept private by Trex's code only**, on organisation plans that cannot
  force privacy. The code asks for private and checks twice before pushing.
- **A token given in Slack stays in Slack's history.** Trex removes it from everything it keeps, but
  the message stays in the thread and in workspace exports. Post only test-project keys.
- **A device run's secrets can be read by its own code** (build and test steps, the code under test).
  Pass only test projects' keys. One lab key opens every run's stored secrets: rotate it if exposure is
  ever suspected (`trex sandbox lab-key`, then `gh secret set`).
- **From the command line the actor is self-declared**; audit files are not tamper-evident.

## Orchestrator and queue

- A run started in the instant before an orchestrator is killed can be left unsupervised.
- Thread records and locks are files; only the queue is in MongoDB.
- Follow-ups always go ahead of new threads, so a steady stream can starve a new one.
- Tasks share the question limits (`maxConcurrent`, `maxPerActor`).
- **Nothing is cleared away automatically**: mirrors, snapshots, bundles, task checkouts, Go modules,
  attachments, test files and kept passwords. Plan disk space, or clear old folders while stopped.

## Slack

- Not built: direct messages, approval buttons. A long answer is cut after six messages.
- A part of an answer can arrive twice if Slack accepts a message and the reply is lost (Slack has
  no idempotent post).
- Tables become bullet lists; a few other Markdown edges render as typed.
- A reply is taken as the answer to a run's question only if it mentions Trex.

## Repositories

- Code is refreshed only when a thread starts (60 seconds for a question). `trex repos` refreshes all.
- A thread never moves to newer code: it is pinned by design.
- Committed secrets are readable by runs. On a case-insensitive disk, one of two files differing only
  in case is missing (logged).
- A question run in the `container` runtime gets none of Trex's own tools.

## Tasks and tests

- A thread that becomes a task or a test starts a new conversation, given the thread's last three requests.
- No limit on a change's total size, run time or cost: only per file (`tasks.maxFileBytes`).
- The CI guard is accepted in one exact form only; CI outside GitHub workflows is not seen.
- What a test may do on production is an instruction, not a barrier.
- Only marked passwords (``password: `...` ``) are taken out of messages.
- Each task installs npm dependencies afresh.

## Connections and Jira

- Tool descriptions count against each run's context (PostHog's is large).
- What a connection returns is text others wrote, and can mislead a run.
- Jira: attachments, links, sprints, history and custom fields are not read; ten comments; search
  returns at most twenty.

## Knowledge

- Whoever has a shell on the machine approves knowledge; there is no admin role or Slack review.
- Only identical wording is recognised as the same claim; `knowledge merge` reduces overlap.
- Approved knowledge is given oldest first up to a size limit, and nothing rechecks it.
- An unconfirmed finding reaches every later question and test until dismissed.

## Machine

- A sleeping machine pauses every run. Runs survive sleep and carry on when it wakes.
- On Docker Desktop, removing folders under `data/` while it runs can leave its file sharing stale
  until it restarts: empty folders instead of removing them.
- The test suite is checked on one Linux and one macOS machine; under heavy load a few timing-bound
  tests can fail. Rerun the failing file alone.
