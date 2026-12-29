FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go
FROM node:26.14.0-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a AS node
FROM ubuntu:24.04@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486 AS base

FROM base AS downloads
ARG DOCKER_APT_GPG_SHA256=1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570
ARG TASK_VERSION=3.54.0
ARG TASK_SHA256=680859dbb4d881a9c72d4d9a8f510825450849af8567deacd7302c01124416fb
ARG PLAYWRIGHT_VERSION=1.66.1
ARG PLAYWRIGHT_SHA512=94fe5e7c097e8185a29c0c58e7bc3d366af1f38286e714f1c0d90ca7ec328041555c72cb8d222856a46a5b40e02652dc4ddaf8a8e2a3ca2c8c6f7b4b1f124102
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
RUN set -eux; \
    curl -fsSL -o /docker.asc https://download.docker.com/linux/ubuntu/gpg; \
    echo "$DOCKER_APT_GPG_SHA256  /docker.asc" | sha256sum -c -; \
    curl -fsSL -o /task.tar.gz "https://github.com/go-task/task/releases/download/v$TASK_VERSION/task_linux_amd64.tar.gz"; \
    echo "$TASK_SHA256  /task.tar.gz" | sha256sum -c -; \
    tar -xzf /task.tar.gz -C /usr/local/bin task; \
    curl -fsSL -o /playwright.tgz "https://registry.npmjs.org/playwright-core/-/playwright-core-$PLAYWRIGHT_VERSION.tgz"; \
    echo "$PLAYWRIGHT_SHA512  /playwright.tgz" | sha512sum -c -; \
    mkdir -p /app/node_modules/playwright-core; \
    tar -xzf /playwright.tgz -C /app/node_modules/playwright-core --strip-components=1

FROM base AS tools
ARG DOCKER_VERSION=5:29.10.1-1~ubuntu.24.04~noble
ARG CONTAINERD_VERSION=2.4.2-4~ubuntu.24.04~noble
ARG COMPOSE_VERSION=5.8.1-1~ubuntu.24.04~noble
ARG BUILDX_VERSION=0.39.1-1~ubuntu.24.04~noble
COPY --from=downloads /docker.asc /etc/apt/keyrings/docker.asc
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl ffmpeg git iproute2 jq libatomic1 make mount \
      patch procps python3 python3-venv ripgrep tini unzip util-linux xz-utils; \
    echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends "docker-ce=$DOCKER_VERSION" "docker-ce-cli=$DOCKER_VERSION" \
      "containerd.io=$CONTAINERD_VERSION" "docker-compose-plugin=$COMPOSE_VERSION" "docker-buildx-plugin=$BUILDX_VERSION"; \
    rm -rf /var/lib/apt/lists/*; \
    groupmod -n sandbox ubuntu; \
    usermod -l sandbox -d /workspace/.home ubuntu; \
    rm -rf /home/ubuntu
COPY --from=downloads /usr/local/bin/task /usr/local/bin/task
COPY --from=downloads /app /app
COPY --from=go /usr/local/go /usr/local/go
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright PATH=/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN set -eux; \
    ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm; \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx; \
    npm install --global --no-audit --no-fund pnpm@10.34.10 yarn@1.22.22; \
    node /app/node_modules/playwright-core/cli.js install --with-deps --only-shell chromium; \
    ln -s "$(find /ms-playwright -type f -name chrome-headless-shell)" /usr/local/bin/chromium; \
    rm -rf /var/lib/apt/lists/* /root/.npm; \
    if command -v ssh; then exit 1; fi; \
    test "$(id -u sandbox):$(id -g sandbox)" = 1000:1000; \
    chromium --version; node --version; go version; task --version; docker --version; docker compose version; \
    ffmpeg -hide_banner -encoders | grep -q libx264
EXPOSE 17080

FROM go AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /lumi ./cmd/lumi

FROM tools AS sandbox
COPY --from=build /lumi /usr/local/bin/lumi
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/lumi", "sandbox"]

FROM base AS lumi
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y; \
    apt-get install -y --no-install-recommends ca-certificates git tini; \
    rm -rf /var/lib/apt/lists/*
COPY --from=build /lumi /usr/local/bin/lumi
ENV HOME=/tmp
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/lumi"]
CMD ["serve"]
