# Trex runner: toolchain only. No product code, no docs, no credentials.
FROM node:22-slim

ARG CLAUDE_CODE_VERSION=2.1.311
# The browser a test run drives, and the tool program that drives it: Playwright's own, in a stable
# release (`playwright mcp`). Only stable and LTS releases are used, all the way down: the separate
# @playwright/mcp package, whatever its own number, has in every release so far carried a
# pre-release Playwright inside it. The browser is the one this Playwright asks for.
ARG PLAYWRIGHT_VERSION=1.65.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
# The package managers a change task needs to install what a repository's lock files name, and to
# build and test it: pnpm at a recent stable version (match it to your repositories' packageManager field), and Go at the
# version its modules ask for, checked against go.dev's published checksums. Both stable releases.
ARG PNPM_VERSION=11.15.1
# OpenCode, which every test run executes its cases with (free models through the run's way out),
# at the version the team uses, with @playwright/test beside it so a spec runs without installing.
ARG OPENCODE_VERSION=1.19.6
ARG GO_VERSION=1.26.11
ARG GO_SHA256_AMD64=9849f4e04ee35303714e34fbc3ac8ab44ea3e448a95aa182f91e3b9b79c710ec
ARG GO_SHA256_ARM64=6c2f29b458b5add0835f18b776f69c8881a6d88428f1484a6da55755e620757e
ARG TARGETARCH
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} playwright@${PLAYWRIGHT_VERSION} @playwright/test@${PLAYWRIGHT_VERSION} pnpm@${PNPM_VERSION} opencode-ai@${OPENCODE_VERSION} \
    && opencode --version \
    && playwright install --with-deps chromium \
    && chmod -R a+rX /opt/browsers \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$arch" in amd64) sum="$GO_SHA256_AMD64";; arm64) sum="$GO_SHA256_ARM64";; *) echo "no Go for $arch" >&2; exit 1;; esac \
    && curl -fsSL -o /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-${arch}.tar.gz" \
    && echo "${sum}  /tmp/go.tgz" | sha256sum -c - \
    && tar -C /usr/local -xzf /tmp/go.tgz \
    && rm /tmp/go.tgz \
    && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
# Go uses the toolchain it was given, and never downloads another.
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local
# A spec outside a repository still finds @playwright/test.
ENV NODE_PATH=/usr/local/lib/node_modules
COPY --chmod=755 trex-opencode.mjs /usr/local/bin/trex-opencode

USER node
WORKDIR /workspace
ENTRYPOINT ["claude"]
