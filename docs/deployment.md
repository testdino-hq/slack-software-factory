# Deployment

Trex runs on one always-on machine: it needs Docker, a disk for repository copies, and outbound
internet only (Slack uses Socket Mode, so no port is opened).

## Three rules

1. **Only one gateway per Slack app.** Slack shares a Socket Mode app's events between every
   connected copy, so a second gateway (an old laptop, a test run) silently takes some mentions.
2. **The machine must not sleep.** A sleeping machine pauses every run and every answer.
3. **The machine is Trex's alone.** It holds keys to GitHub, Slack, your tracker and your analytics,
   and runs code from your repositories. Use a dedicated OS user and nothing else on it.

## Sizing

| | Recommended |
|---|---|
| CPU / memory | 8+ cores, 32 GB+ (each container run takes `container.cpus` and `container.memory`; `maxConcurrent` run at once) |
| Disk | 200 GB+ SSD. Mirrors, snapshots and task checkouts are never cleared automatically yet |
| Network | Wired, outbound only |
| OS | Linux (systemd) or macOS (Docker Desktop) |

## Linux with systemd

```bash
sudo useradd -m -s /bin/bash trex && sudo usermod -aG docker trex
sudo loginctl enable-linger trex          # user services keep running without a login
sudo -iu trex
git clone <this repository> ~/trex && cd ~/trex
npm ci && npm run db:up && npm run image
# secrets/ and config/ as in getting-started.md
mkdir -p ~/.config/systemd/user
cp infra/systemd/trex-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now trex-orchestrator trex-slack
node src/cli/trex.mts selftest
```

Logs: `data/orchestrator.log`, `data/slack-gateway.log`, and `journalctl --user -u trex-slack`.

## macOS

Use Docker Desktop and a dedicated standard user. Keep the machine awake and restarting after power
loss (`sudo pmset -a sleep 0 disksleep 0 autorestart 1`). Run `serve` and `slack` under `launchd`
(a LaunchAgent per command with `KeepAlive` true and `WorkingDirectory` set to the Trex folder).
Docker Desktop's file sharing can lag just after Trex makes a folder; Trex waits for it.

## Operating it

| When | Do |
|---|---|
| After pulling new Trex code | `npm ci`; if `images/runner/` changed, bump `container.image` and `npm run image`; restart both services. A running process keeps the code it started with |
| After changing `config/trex.json` or a secret | Restart both services |
| A run seems stuck | `node src/cli/trex.mts queue`, then `stop <thread>`, or `@trex stop` in the thread |
| What did Trex do? | `node src/cli/audit.mts --threads`, `--thread <id>`, `--actor slack:<user id>` |
| Review what runs learnt | `node src/cli/trex.mts knowledge pending`, then `approve` / `reject` |
| Disk filling up | Stop both services, then remove old folders under `data/bundles/`, `data/snapshots/` and `data/tasks/` |
| Back up | MongoDB (`trex` database) and `data/threads/`, `data/audit/` |

## Hardening checklist

- `secrets/` is `chmod 700`, every file in it `chmod 600`. Trex refuses group- or world-readable secrets.
- The GitHub App has only the permissions in [`integrations.md`](integrations.md), on only the
  repositories Trex should read.
- Every connection's key is read-only at its source (a viewer role, a read scope).
- Keep `TREX_TASKS` off until the CI guard is in every repository a change could reach.
- `tests.hosts` lists your hosts rather than `"*"`, unless you accept what
  [`known-limitations.md`](known-limitations.md) says about it.
- Run `node src/cli/trex.mts selftest` after every Docker or OS upgrade.
