#!/usr/bin/env bash
# The sandbox image's contract test (docs/sandbox.md#the-image-contract-test).
#
#   tests/integration/sandbox-image.sh [--runtime runc|runsc] [--revision <commit>]
#                                      [--prebuilt <image> | <tag>]
#
# Builds the `sandbox` target (or takes a prebuilt image), then runs
# tests/integration/sandbox-image/contract.ts against it under the runtime:
# the image started with the pod's 17 capabilities, not privileged, Docker's
# default seccomp profile, a named volume at /workspace and its `.tmp` at /tmp
# (`volume-subpath`, Docker Engine 26 or later), a token and a CONNECT proxy.
# `runsc` is gVisor, registered with Docker (`--platform=systrap`).
# The health check must report --revision (default: the build's revision,
# or the image's org.opencontainers.image.revision label). Needs Docker, git,
# Node 26 and `npm ci` (esbuild bundles the driver). Exits non-zero on any
# failed check; removes its containers, volumes and network.
set -euo pipefail
cd "$(dirname "$0")/../.."

runtime=runc
revision=
image=support-agent/sandbox:qualification
prebuilt=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --runtime) runtime=${2:?--runtime needs runc or runsc}; shift 2 ;;
    --revision) revision=${2:?--revision needs a commit}; shift 2 ;;
    --prebuilt) image=${2:?--prebuilt needs an image}; prebuilt=1; shift 2 ;;
    -*) echo "sandbox-image.sh: unknown option $1" >&2; exit 64 ;;
    *) image=$1; shift ;;
  esac
done
case "$runtime" in
  runc | runsc) ;;
  *) echo "sandbox-image.sh: --runtime must be runc or runsc" >&2; exit 64 ;;
esac
if [ "$runtime" = runsc ] && ! docker info --format '{{json .Runtimes}}' | grep -q '"runsc"'; then
  echo "sandbox-image.sh: Docker has no runsc runtime; register gVisor first (docs/sandbox.md)" >&2
  exit 1
fi

if [ "$prebuilt" = 0 ]; then
  revision=${revision:-$(git rev-parse HEAD 2>/dev/null || echo contract-local)}
  docker build -f deploy/Dockerfile --target sandbox --build-arg "REVISION=$revision" -t "$image" .
elif [ -z "$revision" ]; then
  revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
  if [ -z "$revision" ]; then
    echo "sandbox-image.sh: $image has no revision label; pass --revision" >&2
    exit 1
  fi
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The banner gives bundled CommonJS packages (yaml, for the Compose override) a require.
node_modules/.bin/esbuild tests/integration/sandbox-image/contract.ts --bundle --platform=node \
  --format=esm --target=node26 --log-level=warning --outfile="$work/contract.mjs" \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
node "$work/contract.mjs" --image "$image" --runtime "$runtime" --revision "$revision"
