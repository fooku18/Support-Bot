# syntax=docker/dockerfile:1
# Native application targets: native-answer and adapter.
# Existing external infrastructure targets: admin, egress, cli-runtime.
# Code Mode worker target: code-mode. Only it and the unified runtime image's
# code-mode role load isolated-vm.
# Coding sandbox target: sandbox (its own Ubuntu base; published next to runtime).
# Test target: model-stub (test:stack:up --model-mode stub only).
# All dependencies are locked; no credentials enter images.

# Node 26.14.0, Debian 12 (bookworm) slim, pinned to the linux/amd64 manifest.
FROM node:26.14.0-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a AS base

# Marks every Support Agent image, prod and test, for deploy/docker/docker-gc.sh,
# which removes them once they are dangling (untagged). Every target must
# derive from base to carry it; an image without it is never cleaned.
LABEL org.support-agent.image=1

# --------------------------------------------------------------------------
# Shared build stage for the adapter and runner TypeScript packages.
# --------------------------------------------------------------------------
FROM base AS workspace-manifests
WORKDIR /build
COPY package.json package-lock.json ./
COPY apps/agent/package.json ./apps/agent/package.json
COPY apps/slack/package.json ./apps/slack/package.json
COPY apps/admin/package.json ./apps/admin/package.json
COPY apps/egress/package.json ./apps/egress/package.json
COPY apps/tool-runtime/package.json ./apps/tool-runtime/package.json
COPY apps/code-mode/package.json ./apps/code-mode/package.json
COPY apps/model-stub/package.json ./apps/model-stub/package.json

FROM workspace-manifests AS node-build

# --------------------------------------------------------------------------
# adapter: authenticated native Socket Mode transport.
# --------------------------------------------------------------------------
FROM node-build AS adapter-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/slack --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/slack/tsconfig.json ./apps/slack/
COPY apps/slack/src ./apps/slack/src
COPY apps/slack/scripts ./apps/slack/scripts
RUN npm run build --workspace @support-agent/slack

FROM workspace-manifests AS adapter-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @support-agent/slack --include-workspace-root=false --ignore-scripts --no-audit --no-fund

FROM base AS adapter
ENV NODE_ENV=production
WORKDIR /app
COPY --from=adapter-deps /build/node_modules ./node_modules
COPY --from=adapter-deps /build/apps/slack ./apps/slack
COPY --from=adapter-build /build/apps/slack/dist/index.js ./apps/slack/dist/index.js
USER node
ENTRYPOINT ["node", "apps/slack/dist/index.js"]

# --------------------------------------------------------------------------
# egress: per-instance CONNECT proxy, the only container with a route out.
# No runtime dependencies, no credentials.
# --------------------------------------------------------------------------
FROM node-build AS egress-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/egress --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/egress/tsconfig.json apps/egress/tsconfig.build.json ./apps/egress/
COPY apps/egress/src ./apps/egress/src
RUN npm run build --workspace @support-agent/egress

FROM base AS egress
ENV NODE_ENV=production
WORKDIR /app
COPY apps/egress/package.json ./apps/egress/package.json
COPY --from=egress-build /build/apps/egress/dist ./apps/egress/dist
USER node
ENTRYPOINT ["node", "apps/egress/dist/index.js"]

# --------------------------------------------------------------------------
# model-stub: scripted Messages API for the stub model mode. Test only; no
# runtime dependencies, no credentials, no route out.
# --------------------------------------------------------------------------
FROM node-build AS model-stub-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/model-stub --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/model-stub/tsconfig.json apps/model-stub/tsconfig.build.json ./apps/model-stub/
COPY apps/model-stub/src ./apps/model-stub/src
RUN npm run build --workspace @support-agent/model-stub

FROM base AS model-stub
ENV NODE_ENV=production
WORKDIR /app
COPY apps/model-stub/package.json ./apps/model-stub/package.json
COPY --from=model-stub-build /build/apps/model-stub/dist ./apps/model-stub/dist
USER node
ENTRYPOINT ["node", "apps/model-stub/dist/index.js"]

# --------------------------------------------------------------------------
# admin: admin UI, Slack workspace pairing and the compiled configuration.
# Runtime dependencies:
# undici (outbound Slack calls through the egress proxy) and ws (the
# authenticated /live WebSocket of the realtime admin views);
# pg connects to production PostgreSQL; local SQLite uses node:sqlite.
# --------------------------------------------------------------------------
FROM node-build AS admin-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/admin --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/admin/tsconfig.json apps/admin/tsconfig.build.json ./apps/admin/
COPY apps/admin/src ./apps/admin/src
RUN npm run build --workspace @support-agent/admin

FROM workspace-manifests AS admin-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @support-agent/admin --include-workspace-root=false --ignore-scripts --no-audit --no-fund

FROM base AS admin
ENV NODE_ENV=production
WORKDIR /app
COPY --from=admin-deps /build/node_modules ./node_modules
COPY --from=admin-deps /build/apps/admin ./apps/admin
COPY --from=admin-build /build/apps/admin/dist ./apps/admin/dist
# The admin-store volume takes this directory's ownership on first use.
RUN mkdir -p /var/lib/support-agent-admin && chown node:node /var/lib/support-agent-admin
USER node
ENTRYPOINT ["node", "apps/admin/dist/index.js"]

# --------------------------------------------------------------------------
# Shared domain-tool build; no execution owner entrypoint.
# --------------------------------------------------------------------------
FROM node-build AS tools-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/tool-runtime --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/egress/src ./apps/egress/src
COPY apps/tool-runtime ./apps/tool-runtime
COPY apps/agent/src ./apps/agent/src
COPY apps/agent/tsconfig.json ./apps/agent/
RUN npm run build --workspace @support-agent/tool-runtime

FROM workspace-manifests AS tools-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @support-agent/tool-runtime --include-workspace-root=false --ignore-scripts --no-audit --no-fund

# --------------------------------------------------------------------------
# cli-runtime: the isolated, credential-scoped tool runtime. Every service is
# reached over HTTPS from Node. Controller/Slack/Gateway credentials never enter this image.
# --------------------------------------------------------------------------
FROM base AS cli-runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=tools-deps /build/node_modules ./node_modules
COPY --from=tools-deps /build/apps/tool-runtime ./apps/tool-runtime
COPY --from=tools-build /build/apps/tool-runtime/dist ./apps/tool-runtime/dist
USER node
ENTRYPOINT ["node", "apps/tool-runtime/dist/cli-runtime-service.js", "--serve"]

# Native application build inputs. Framework state is owned by Mastra.
FROM node-build AS agent-source
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/agent --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/agent ./apps/agent
# sandbox-check imports the daemon's wire contract and the tree transfer module.
COPY apps/sandbox/src/protocol.ts ./apps/sandbox/src/protocol.ts
COPY apps/tree-transfer/src ./apps/tree-transfer/src
# The Code Mode transport imports the worker's wire contract.
COPY apps/code-mode/src/protocol.ts ./apps/code-mode/src/protocol.ts
# Production dependencies are projected from the same root workspace lock.
# The agent runs no script itself: its install holds no isolated-vm.
FROM workspace-manifests AS agent-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @support-agent/agent --include-workspace-root=false --ignore-scripts --no-audit --no-fund \
    && test ! -e node_modules/isolated-vm

# build the shared agent.
FROM agent-source AS native-answer-build
RUN npm run build:native --workspace @support-agent/agent

FROM base AS native-answer
# Explore mode clones repositories with the system git over HTTPS.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=agent-deps /build/node_modules ./node_modules
COPY --from=agent-deps /build/apps/agent ./apps/agent
COPY --from=native-answer-build /build/apps/agent/dist/native ./apps/agent/dist/native
COPY --chmod=755 deploy/docker/native-answer-entrypoint.sh /usr/local/bin/
# The Compose stack's coding store (NATIVE_CODING_STORE); a new volume takes this owner.
RUN install -d -o node -g node /var/lib/native-coding
ARG REVISION=
ENV SUPPORT_AGENT_REVISION=${REVISION}
LABEL org.opencontainers.image.revision=${REVISION}
USER node
ENTRYPOINT ["/usr/local/bin/native-answer-entrypoint.sh"]

# --------------------------------------------------------------------------
# code-mode: the Code Mode worker. Runs model-written scripts in isolated-vm;
# no credentials, no route out (docs/code-mode.md).
# --------------------------------------------------------------------------
FROM node-build AS code-mode-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/code-mode --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/code-mode/tsconfig.json ./apps/code-mode/
COPY apps/code-mode/scripts ./apps/code-mode/scripts
COPY apps/code-mode/src ./apps/code-mode/src
# The startup guard refuses the credential names the CLI runtime refuses.
COPY apps/tool-runtime/src/forbidden-env.ts ./apps/tool-runtime/src/forbidden-env.ts
COPY apps/tool-runtime/src/generated/model-catalog.ts ./apps/tool-runtime/src/generated/model-catalog.ts
RUN npm run build --workspace @support-agent/code-mode

FROM workspace-manifests AS code-mode-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @support-agent/code-mode --include-workspace-root=false --ignore-scripts --no-audit --no-fund
# isolated-vm is a native addon. Its package ships prebuilt binaries per Node
# ABI and platform, so install scripts stay off and no compiler enters any
# stage. Keep only the binary for this image's Node and architecture; the
# build fails if there is none or it cannot run a script.
RUN set -eux; \
    ivm=node_modules/isolated-vm; \
    addon="$(node -p "require('node-gyp-build').resolve('$ivm')")"; \
    mv "$addon" /tmp/isolated-vm.node; \
    rm -rf "$ivm/prebuilds" "$ivm/src" "$ivm/vendor" "$ivm/native-example" "$ivm"/*.tgz; \
    mkdir -p "$(dirname "$addon")"; \
    mv /tmp/isolated-vm.node "$addon"; \
    node --no-node-snapshot -e " \
      const ivm = require('isolated-vm'); \
      const context = new ivm.Isolate({ memoryLimit: 8 }).createContextSync(); \
      if (context.evalSync('6 * 7') !== 42) process.exit(1); \
    "

FROM base AS code-mode
ENV NODE_ENV=production
WORKDIR /app
COPY --from=code-mode-deps /build/node_modules ./node_modules
COPY --from=code-mode-deps /build/apps/code-mode ./apps/code-mode
COPY --from=code-mode-build /build/apps/code-mode/dist ./apps/code-mode/dist
USER node
EXPOSE 9885
ENTRYPOINT ["node", "--no-node-snapshot", "apps/code-mode/dist/main.js"]

# Install the runtime workspaces together so npm resolves hoisting and
# workspace-local dependency versions consistently. isolated-vm comes from
# code-mode-deps, trimmed to this image's binary.
FROM workspace-manifests AS runtime-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --include-workspace-root=false --ignore-scripts --no-audit --no-fund \
    --workspace @support-agent/agent --workspace @support-agent/admin \
    --workspace @support-agent/slack --workspace @support-agent/tool-runtime \
    --workspace @support-agent/code-mode \
    && rm -rf node_modules/isolated-vm

FROM base AS runtime
# Explore mode clones repositories with the system git over HTTPS.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=runtime-deps /build/node_modules ./node_modules
COPY --from=code-mode-deps /build/node_modules/isolated-vm ./node_modules/isolated-vm
COPY --from=runtime-deps /build/apps/agent ./apps/agent
COPY --from=runtime-deps /build/apps/admin ./apps/admin
COPY --from=runtime-deps /build/apps/slack ./apps/slack
COPY --from=runtime-deps /build/apps/tool-runtime ./apps/tool-runtime
COPY --from=runtime-deps /build/apps/code-mode ./apps/code-mode
COPY --from=native-answer-build /build/apps/agent/dist/native ./apps/agent/dist/native
COPY --from=admin-build /build/apps/admin/dist ./apps/admin/dist
COPY --from=adapter-build /build/apps/slack/dist ./apps/slack/dist
COPY --from=tools-build /build/apps/tool-runtime/dist ./apps/tool-runtime/dist
COPY --from=code-mode-build /build/apps/code-mode/dist ./apps/code-mode/dist
# The egress role (the sandboxes' proxy) has no runtime dependencies.
COPY apps/egress/package.json ./apps/egress/package.json
COPY --from=egress-build /build/apps/egress/dist ./apps/egress/dist
COPY --chmod=755 deploy/docker/support-agent /usr/local/bin/support-agent
RUN install -d -o node -g node /var/lib/support-agent-admin
# The source commit (empty for a local build: `unknown`); sandbox-check
# reports it next to the sandbox's. Last, so a new commit reuses every layer.
ARG REVISION=
ENV SUPPORT_AGENT_REVISION=${REVISION}
LABEL org.opencontainers.image.revision=${REVISION}
USER node
ENTRYPOINT ["/usr/local/bin/support-agent"]

# --------------------------------------------------------------------------
# sandbox: the coding sandbox pod (docs/sandbox.md). The daemon runs under
# tini as PID 1, which reaps orphans (Node does not) and passes SIGTERM on.
# The daemon runs as root inside gVisor to supervise dockerd and runs
# commands as uid/gid 1000. Ubuntu 24.04 LTS (noble), pinned to the
# linux/amd64 manifest; Node comes from base. It does not derive from base,
# so its root stage sets the cleanup label itself.
# --------------------------------------------------------------------------
FROM ubuntu:24.04@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486 AS sandbox-base
LABEL org.support-agent.image=1

# The sentinel image (apps/sandbox/README.md): a static C binary, packed as a
# `docker save` archive without Docker.
FROM sandbox-base AS sandbox-sentinel
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev jq \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/sandbox/sentinel.c deploy/sandbox/sentinel-image.sh /src/
RUN set -eux; \
    gcc -static -Os -s -o /src/sentinel /src/sentinel.c; \
    /src/sentinel --exit; \
    sh /src/sentinel-image.sh /src/sentinel /sentinel.tar

# Downloads, each verified against a pinned checksum: Docker's apt signing
# key and go-task.
FROM sandbox-base AS sandbox-downloads
ARG DOCKER_APT_GPG_SHA256=1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570
ARG TASK_VERSION=3.54.0
ARG TASK_SHA256=680859dbb4d881a9c72d4d9a8f510825450849af8567deacd7302c01124416fb
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    curl -fsSL -o /docker.asc https://download.docker.com/linux/ubuntu/gpg; \
    echo "$DOCKER_APT_GPG_SHA256  /docker.asc" | sha256sum -c -; \
    curl -fsSL -o /task.tar.gz "https://github.com/go-task/task/releases/download/v$TASK_VERSION/task_linux_amd64.tar.gz"; \
    echo "$TASK_SHA256  /task.tar.gz" | sha256sum -c -; \
    tar -xzf /task.tar.gz -C /usr/local/bin task; \
    /usr/local/bin/task --version | grep -Fq "$TASK_VERSION"

# The daemon bundle and its one runtime dependency, playwright-core.
FROM base AS sandbox-manifests
WORKDIR /build
COPY package.json package-lock.json ./
COPY apps/sandbox/package.json ./apps/sandbox/package.json
COPY apps/tree-transfer/package.json ./apps/tree-transfer/package.json

FROM sandbox-manifests AS sandbox-build
RUN --mount=type=cache,target=/root/.npm npm ci --workspace @support-agent/sandbox --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY apps/sandbox/scripts ./apps/sandbox/scripts
COPY apps/sandbox/src ./apps/sandbox/src
COPY apps/tree-transfer/src ./apps/tree-transfer/src
RUN npm run build --workspace @support-agent/sandbox

FROM sandbox-manifests AS sandbox-deps
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @support-agent/sandbox --include-workspace-root=false --ignore-scripts --no-audit --no-fund

FROM sandbox-base AS sandbox
# Docker Engine, CLI, Compose v2 and buildx from Docker's apt repository,
# pinned; Ubuntu's own packages follow the pinned base. No ssh client: port
# 22 is dropped, so an SSH clone must fail at once (the build asserts it).
ARG DOCKER_VERSION=5:29.10.1-1~ubuntu.24.04~noble
ARG CONTAINERD_VERSION=2.4.2-4~ubuntu.24.04~noble
ARG COMPOSE_VERSION=5.8.1-1~ubuntu.24.04~noble
ARG BUILDX_VERSION=0.39.1-1~ubuntu.24.04~noble
COPY --from=sandbox-downloads /docker.asc /etc/apt/keyrings/docker.asc
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git jq iproute2 util-linux mount \
      procps tini ffmpeg libatomic1; \
    echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends "docker-ce=$DOCKER_VERSION" "docker-ce-cli=$DOCKER_VERSION" \
      "containerd.io=$CONTAINERD_VERSION" "docker-compose-plugin=$COMPOSE_VERSION" \
      "docker-buildx-plugin=$BUILDX_VERSION"; \
    rm -rf /var/lib/apt/lists/*; \
    groupmod -n sandbox ubuntu; \
    usermod -l sandbox -d /workspace/.home ubuntu; \
    rm -rf /home/ubuntu
COPY --from=sandbox-downloads /usr/local/bin/task /usr/local/bin/task
# Node and npm from the pinned Node base (Debian-built; needs libatomic1).
COPY --from=base /usr/local/bin/node /usr/local/bin/node
COPY --from=base /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
WORKDIR /app
COPY --from=sandbox-deps /build/node_modules ./node_modules
COPY --from=sandbox-deps /build/apps/sandbox ./apps/sandbox
# Chromium only (the headless shell the daemon's screenshots use, plus
# Playwright's ffmpeg for recordVideo) at the version playwright-core pins,
# with its system packages. Commands find it through PLAYWRIGHT_BROWSERS_PATH.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN set -eux; \
    node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium; \
    rm -rf /var/lib/apt/lists/*; \
    ls -d /ms-playwright/chromium_headless_shell-*; \
    if ls -d /ms-playwright/chromium-* /ms-playwright/firefox* /ms-playwright/webkit* 2>/dev/null; then exit 1; fi
COPY --from=sandbox-sentinel /sentinel.tar /sentinel.tar.id /usr/local/share/sandbox/
COPY --from=sandbox-build /build/apps/sandbox/dist/main.js ./apps/sandbox/dist/main.js
COPY --chmod=755 deploy/sandbox/entrypoint.sh /usr/local/bin/sandbox-entrypoint
# /tmp stays a plain directory: a template may mount the claim's .tmp (which
# the daemon empties in place, so the mount stays valid) or a disk-backed
# volume there; otherwise runsc mounts its own memory-backed tmpfs at /tmp.
# Commands get TMPDIR=/workspace/.tmp on the claim.
RUN set -eux; \
    if command -v ssh; then exit 1; fi; \
    test "$(id -u sandbox):$(id -g sandbox)" = 1000:1000; \
    node --version; npm --version; git --version; jq --version; task --version; \
    docker --version; docker compose version; docker buildx version; dockerd --version; \
    containerd --version; tini --version; ip -V; umount --version; \
    ffmpeg -hide_banner -encoders | grep -q libx264; ffprobe -version > /dev/null; \
    test -d /tmp && test ! -L /tmp
ENV NODE_ENV=production
EXPOSE 8080
# The source commit (empty for a local build: `unknown`), reported by
# /v1/health. Last, so a new commit reuses every layer.
ARG REVISION=
ENV SANDBOX_REVISION=${REVISION}
LABEL org.opencontainers.image.revision=${REVISION}
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sandbox-entrypoint"]
