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
mkdir -p "$work/rootfs" "$work/image/blobs/sha256"
install -m 0755 "$binary" "$work/rootfs/sentinel"
pack() {
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu "$@"
}
blobs=$work/image/blobs/sha256
digest() { sha256sum "$1" | cut -d' ' -f1; }
pack -C "$work/rootfs" -cf "$work/layer.tar" sentinel
layer=$(digest "$work/layer.tar")
mv "$work/layer.tar" "$blobs/$layer"
jq -cn --arg layer "sha256:$layer" '{
  architecture: "amd64",
  os: "linux",
  config: { Entrypoint: ["/sentinel"], Labels: { "support-agent/sentinel": "1" } },
  rootfs: { type: "layers", diff_ids: [$layer] }
}' > "$work/config.json"
config=$(digest "$work/config.json")
mv "$work/config.json" "$blobs/$config"
# The classic store uses the config digest; the containerd store uses the
# manifest digest. Ship both, without relying on a tag to identify either.
media=application/vnd.docker.distribution.manifest.v2+json
jq -cn --arg media "$media" --arg config "sha256:$config" --arg layer "sha256:$layer" \
  --argjson config_size "$(wc -c < "$blobs/$config")" \
  --argjson layer_size "$(wc -c < "$blobs/$layer")" '{
    schemaVersion: 2, mediaType: $media,
    config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: $config, size: $config_size },
    layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar", digest: $layer, size: $layer_size }]
  }' > "$work/manifest"
manifest=$(digest "$work/manifest")
mv "$work/manifest" "$blobs/$manifest"
jq -cn --arg media "$media" --arg manifest "sha256:$manifest" \
  --argjson size "$(wc -c < "$blobs/$manifest")" '{
    schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [{ mediaType: $media, digest: $manifest, size: $size, annotations: {
      "io.containerd.image.name": "docker.io/support-agent/sentinel:1",
      "org.opencontainers.image.ref.name": "1"
    } }]
  }' > "$work/image/index.json"
printf '{"imageLayoutVersion":"1.0.0"}\n' > "$work/image/oci-layout"
jq -cn --arg config "blobs/sha256/$config" --arg layer "blobs/sha256/$layer" \
  '[{ Config: $config, RepoTags: ["support-agent/sentinel:1"], Layers: [$layer] }]' \
  > "$work/image/manifest.json"
pack -C "$work/image" -cf "$output" manifest.json index.json oci-layout blobs
printf 'sha256:%s\n' "$config" "$manifest" > "$output.id"
