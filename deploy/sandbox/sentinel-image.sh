#!/bin/sh
# Writes the sentinel image as a `docker save` archive without Docker:
# sentinel-image.sh <static binary> <output tar>. One layer holding /sentinel,
# tagged support-agent/sentinel:1 with the label support-agent/sentinel=1
# (SENTINEL_IMAGE and SENTINEL_LABEL in apps/sandbox/src/protocol.ts).
# Fixed owners, modes and times make the archive reproducible.
set -eu
binary=$1
output=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/rootfs" "$work/image"
install -m 0755 "$binary" "$work/rootfs/sentinel"
pack() {
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu "$@"
}
pack -C "$work/rootfs" -cf "$work/image/layer.tar" sentinel
layer=$(sha256sum "$work/image/layer.tar" | cut -d' ' -f1)
jq -cn --arg layer "sha256:$layer" '{
  architecture: "amd64",
  os: "linux",
  config: { Entrypoint: ["/sentinel"], Labels: { "support-agent/sentinel": "1" } },
  rootfs: { type: "layers", diff_ids: [$layer] }
}' > "$work/config.json"
config=$(sha256sum "$work/config.json" | cut -d' ' -f1)
mv "$work/config.json" "$work/image/$config.json"
jq -cn --arg config "$config.json" \
  '[{ Config: $config, RepoTags: ["support-agent/sentinel:1"], Layers: ["layer.tar"] }]' \
  > "$work/image/manifest.json"
pack -C "$work/image" -cf "$output" manifest.json "$config.json" layer.tar
