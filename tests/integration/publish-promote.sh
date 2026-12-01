#!/usr/bin/env bash
# The `main` promotion of scripts/publish-images.mjs against a real registry,
# without a `main` merge: a throwaway local registry, a docker-container
# buildx builder (as the publish workflow's promote job uses) and a local Git
# history standing in for origin/main.
#
# The pair images are pushed with Docker media types, like the workflow's
# `docker push` of the loaded builds; that is the case a promotion record
# built over the runtime manifest failed on (buildx makes a Docker manifest
# list, which takes no annotations).
#
# Checks: the first promotion writes the record and creates both `main` tags;
# the next commit moves all three forward; a late run of the older commit
# moves nothing back.
#
#   bash tests/integration/publish-promote.sh
#
# PUBLISH_IMAGES_SCRIPT runs another copy of the script (for example an older
# revision, to see it fail).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SCRIPT=${PUBLISH_IMAGES_SCRIPT:-$ROOT/scripts/publish-images.mjs}
REGISTRY_IMAGE=registry@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c
NAME=publish-promote-$$
WORK=$(mktemp -d)

cleanup() {
  docker buildx rm "$NAME" >/dev/null 2>&1 || true
  docker rm -fv "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

docker run -d --name "$NAME" -p 127.0.0.1::5000 "$REGISTRY_IMAGE" >/dev/null
REGISTRY=$(docker port "$NAME" 5000/tcp | head -n1)
RUNTIME=$REGISTRY/example/runtime
SANDBOX=$REGISTRY/example/sandbox

cat >"$WORK/buildkitd.toml" <<EOF
[registry."$REGISTRY"]
  http = true
  insecure = true
EOF
docker buildx create --name "$NAME" --driver docker-container --driver-opt network=host \
  --buildkitd-config "$WORK/buildkitd.toml" >/dev/null
docker buildx inspect "$NAME" --bootstrap >/dev/null 2>&1 || fail "the buildx builder did not start"
export BUILDX_BUILDER=$NAME

for _ in $(seq 50); do
  curl -fsS "http://$REGISTRY/v2/" >/dev/null 2>&1 && break
  sleep 0.2
done

# main's history: two commits, pushed to a bare repository as origin.
git init -q --bare "$WORK/origin.git"
git init -q -b main "$WORK/repo"
git -C "$WORK/repo" remote add origin "$WORK/origin.git"
commit() {
  git -C "$WORK/repo" -c user.name=test -c user.email=test@example.com \
    commit -q --allow-empty -m "$1"
  git -C "$WORK/repo" push -q origin main
  git -C "$WORK/repo" rev-parse HEAD
}
FIRST=$(commit first)
SECOND=$(commit second)

digest() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' |
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).digest)'
}

# One image of the pair with the commit's revision label, Docker media types.
publish_image() {
  local image=$1 sha=$2 context
  context=$(mktemp -d "$WORK/image.XXXX")
  printf '%s %s\n' "$image" "$sha" >"$context/id"
  printf 'FROM scratch\nCOPY id /id\n' >"$context/Dockerfile"
  docker buildx build -q --platform linux/amd64 --provenance=false --sbom=false \
    --label "org.opencontainers.image.revision=$sha" \
    --output "type=image,name=$image:sha-$sha,push=true,oci-mediatypes=false" \
    "$context" >/dev/null
  local media
  media=$(docker buildx imagetools inspect "$image:sha-$sha" --raw |
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).mediaType)')
  [ "$media" = application/vnd.docker.distribution.manifest.v2+json ] ||
    fail "$image:sha-$sha has media type $media, not Docker's"
}

promote() {
  local sha=$1
  local runtime sandbox
  runtime=$(digest "$RUNTIME:sha-$sha")
  sandbox=$(digest "$SANDBOX:sha-$sha")
  (
    cd "$WORK/repo"
    GITHUB_SHA=$sha GITHUB_REF=refs/heads/main GITHUB_STEP_SUMMARY= \
      PUBLISH_IMAGES="[{\"key\":\"runtime\",\"image\":\"$RUNTIME\",\"digest\":\"$runtime\"},{\"key\":\"sandbox\",\"image\":\"$SANDBOX\",\"digest\":\"$sandbox\"}]" \
      node "$SCRIPT" promote
  ) >"$WORK/promote.log" 2>&1 || {
    cat "$WORK/promote.log" >&2
    fail "promote $sha exited non-zero"
  }
}

# The record and both main tags name commit $1's pair.
expect_main() {
  local sha=$1 runtime sandbox record
  runtime=$(digest "$RUNTIME:sha-$sha")
  sandbox=$(digest "$SANDBOX:sha-$sha")
  record=$(docker buildx imagetools inspect "$RUNTIME:main-pair" --raw)
  node -e '
    const [record, sha, runtime, sandbox] = process.argv.slice(1);
    const manifest = JSON.parse(record);
    const want = {
      "org.opencontainers.image.revision": sha,
      "io.github.fooku18.support-bot.runtime.digest": runtime,
      "io.github.fooku18.support-bot.sandbox.digest": sandbox,
    };
    for (const [key, value] of Object.entries(want))
      if (manifest.annotations?.[key] !== value)
        throw new Error(`record ${key} is ${manifest.annotations?.[key]}, want ${value}`);
  ' "$record" "$sha" "$runtime" "$sandbox" || fail "the record does not name $sha"
  [ "$(digest "$RUNTIME:main")" = "$runtime" ] || fail "runtime main is not $sha's"
  [ "$(digest "$SANDBOX:main")" = "$sandbox" ] || fail "sandbox main is not $sha's"
}

checks=0
check() {
  checks=$((checks + 1))
  echo "PASS  $*"
}

publish_image "$RUNTIME" "$FIRST"
publish_image "$SANDBOX" "$FIRST"
promote "$FIRST"
expect_main "$FIRST"
check "first promotion: the record and both main tags (Docker-typed pair)"

publish_image "$RUNTIME" "$SECOND"
publish_image "$SANDBOX" "$SECOND"
promote "$SECOND"
expect_main "$SECOND"
check "next commit: the record and both main tags move forward"

promote "$FIRST"
expect_main "$SECOND"
check "a late run of the older commit moves nothing back"

echo "$checks/3 promotion checks passed."
