#!/usr/bin/env bash
# Removes superseded Support Agent images and old build cache from this host.
#
#   sudo deploy/docker/docker-gc.sh [--dry-run]
#
# Every build reuses its instance's image tag (NATIVE_IMAGE_TAG: local for
# prod, test for the test instance). With Docker's classic image store the
# image it replaces stays behind untagged (dangling); with the containerd
# image store (this VM, Docker 29) a build replaces it outright, and images go
# dangling only when a tag moves to another image (`docker tag`). The build
# cache grows either way. The script runs a fixed command list; nothing passes
# through from its caller:
#
# - `docker image prune -f --filter label=org.support-agent.image=1`: dangling images
#   built from the Dockerfile's base stage only (no -a). Tagged images, images
#   any container uses (stopped ones included) and other projects' images stay.
# - `docker builder prune -f --filter until=168h`: build cache unused for a
#   week; rebuilds within a week stay fast.
# - `docker builder prune -f --max-used-space 10GB`: then least recently used
#   cache until at most 10 GB remain.
#
# Volumes, containers and networks are never touched. --dry-run lists the
# dangling Support Agent images it would remove, and removes nothing. Ends with
# one summary line:
#   docker-gc: images_removed=N image_bytes=N cache_bytes=N
# (bytes from Docker's rounded totals; `unknown` when Docker printed none).
#
# Images are host-wide, so one run covers every instance. Run daily by
# support-agent-docker-gc.timer. See docs/production-recovery.md.
set -euo pipefail

DRY_RUN=0

die() {
  printf 'docker-gc: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) DRY_RUN=1; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done

LABEL_FILTER=label=org.support-agent.image=1
CACHE_CAP=10GB

# Dangling Support Agent images, one line each, into the array named by $1.
dangling() {
  local listing
  listing=$(docker image ls --no-trunc --filter dangling=true --filter "$LABEL_FILTER" \
    --format '{{.ID}} {{.CreatedSince}} {{.Size}}') || die 'docker image ls failed'
  mapfile -t "$1" < <(printf '%s' "$listing" | grep -v '^$' || true)
}

# Docker prints decimal sizes (0B, 512kB, 1.2GB); whole bytes, or `unknown`.
to_bytes() {
  awk -v size="$1" 'BEGIN {
    unit["B"] = 1; unit["kB"] = 1e3; unit["KB"] = 1e3; unit["MB"] = 1e6
    unit["GB"] = 1e9; unit["TB"] = 1e12
    if (match(size, /^[0-9]+(\.[0-9]+)?/) && (substr(size, RLENGTH + 1) in unit))
      printf "%.0f\n", substr(size, 1, RLENGTH) * unit[substr(size, RLENGTH + 1)]
    else
      print "unknown"
  }'
}

# Last whitespace-separated field of the first line starting with $1.
total() {
  awk -v prefix="$1" 'index($0, prefix) == 1 { print $NF; exit }'
}

# Sum of whole-byte values; `unknown` if any is.
sum_bytes() {
  local total=0 value
  for value in "$@"; do
    [ "$value" = unknown ] && { echo unknown; return; }
    total=$((total + value))
  done
  echo "$total"
}

dangling before

if [ "$DRY_RUN" = 1 ]; then
  for line in "${before[@]}"; do printf 'docker-gc: dangling %s\n' "$line"; done
  printf 'docker-gc: dry-run images_dangling=%s\n' "${#before[@]}"
  exit 0
fi

image_out=$(docker image prune -f --filter "$LABEL_FILTER") || die 'docker image prune failed'
age_out=$(docker builder prune -f --filter until=168h) || die 'docker builder prune failed'
cap_out=$(docker builder prune -f --max-used-space "$CACHE_CAP") || die 'docker builder prune failed'
dangling after

image_total=$(total 'Total reclaimed space:' <<<"$image_out")
age_total=$(total 'Total:' <<<"$age_out")
cap_total=$(total 'Total:' <<<"$cap_out")

printf 'docker-gc: images_removed=%s image_bytes=%s cache_bytes=%s\n' \
  "$((${#before[@]} - ${#after[@]}))" \
  "$(to_bytes "${image_total:-}")" \
  "$(sum_bytes "$(to_bytes "${age_total:-}")" "$(to_bytes "${cap_total:-}")")"
