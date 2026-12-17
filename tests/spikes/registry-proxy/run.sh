#!/usr/bin/env bash
# KAU-320 step 1 spike: private registry pulls from the sandbox image through
# an exact-host CONNECT splice and a registry proxy stand-in, with a
# disposable name-constrained CA and no client credentials.
#
#   tests/spikes/registry-proxy/run.sh [--runtime runc|runsc] [--trust certs.d|bundle]
#                                      [--image <sandbox image>] [--results <dir>]
#
# Everything is synthetic: the registry is registry:2 with token auth and a
# token service from this directory, all key material is made per run in a
# temporary directory and removed at the end, with every container, network
# and volume. Needs Docker, openssl, Node and the images registry:2,
# alpine:3.22 and busybox:1.37 on the host.
#
# Topology: the sandbox sits alone with the splice on an internal network;
# the splice, the proxy stand-ins, the token service and the registry share a
# second internal network. The sandbox's dockerd reaches the registry only
# through HTTPS_PROXY (the splice), which maps exact host names to proxy
# stand-ins:
#   registry.example.test        -> good   (leaf for that name, from the CA)
#   wrong.example.test           -> good   (name mismatch)
#   other.example.test           -> outside (leaf outside the CA's permitted name)
#   mirror.registry.example.test -> sub    (leaf in the CA's excluded subtree)
# and, for the untrusted-certificate check, registry.example.test -> rogue
# (a leaf for the right name from another CA).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

runtime=runc
trust=certs.d
image=support-agent/sandbox:kau320-spike
results=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --runtime) runtime=$2; shift 2 ;;
    --trust) trust=$2; shift 2 ;;
    --image) image=$2; shift 2 ;;
    --results) results=$2; shift 2 ;;
    *) echo "run.sh: unknown argument $1" >&2; exit 64 ;;
  esac
done
case "$runtime" in runc | runsc) ;; *) echo "--runtime runc|runsc" >&2; exit 64 ;; esac
case "$trust" in certs.d | bundle) ;; *) echo "--trust certs.d|bundle" >&2; exit 64 ;; esac
if [ "$runtime" = runsc ] && ! docker info --format '{{json .Runtimes}}' | grep -q '"runsc"'; then
  echo "run.sh: Docker has no runsc runtime; register gVisor first" >&2
  exit 1
fi

host=registry.example.test
p=kau320-spike-$$
work=$(mktemp -d)
keys=$work/keys
mkdir -p "$keys"
results=${results:-$work/results}
mkdir -p "$results"
containers=()
cleanup() {
  for c in "${containers[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || :; done
  docker network rm "$p-front" "$p-back" >/dev/null 2>&1 || :
  docker volume rm "$p-workspace" "$p-registry" >/dev/null 2>&1 || :
  rm -rf "$keys"
  [ "$results" = "$work/results" ] || rm -rf "$work"
}
trap cleanup EXIT
log() { printf '== %s\n' "$*" | tee -a "$results/summary.txt"; }

# --- key material (disposable) ---------------------------------------------
cd "$keys"
ca() { # <name> <subject> [nameConstraints]
  local args=(-addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign")
  [ -n "${3:-}" ] && args+=(-addext "nameConstraints=$3")
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$1.key" -out "$1.crt" \
    -days 2 -subj "/CN=$2" "${args[@]}" 2>/dev/null
}
leaf() { # <name> <dns> <ca>
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$1.key" -out "$1.csr" -subj "/CN=$2" 2>/dev/null
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$2" > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA "$3.crt" -CAkey "$3.key" -CAcreateserial -days 1 -extfile "$1.ext" -out "$1.crt" 2>/dev/null
}
ca ca "Spike registry proxy CA" "critical,permitted;DNS:$host,excluded;DNS:.$host,excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:::/::"
ca rogue-ca "Spike rogue CA"
leaf good "$host" ca
leaf outside other.example.test ca
leaf sub "mirror.$host" ca
leaf rogue "$host" rogue-ca
openssl req -x509 -newkey rsa:2048 -nodes -keyout token.key -out token.crt -days 2 -subj "/CN=Spike token signer" 2>/dev/null
openssl rand -hex 24 | sed 's/^/spike-proxy:/' > credential
rm -f ./*.csr ./*.ext ./*.srl ca.key rogue-ca.key
chmod 644 ./*
cd - >/dev/null
openssl x509 -in "$keys/ca.crt" -noout -ext nameConstraints > "$results/ca-name-constraints.txt"
# The dockerd-only bundle: system roots plus the proxy CA.
if [ "$trust" = bundle ]; then
  docker run --rm --entrypoint cat "$image" /etc/ssl/certs/ca-certificates.crt > "$keys/bundle.crt"
  cat "$keys/ca.crt" >> "$keys/bundle.crt"
  chmod 644 "$keys/bundle.crt"
fi

# --- the registry, seeded without auth, then served with token auth -------
docker volume create "$p-registry" >/dev/null
seed=$p-seed
containers+=("$seed")
docker run -d --name "$seed" -p 127.0.0.1::5000 -v "$p-registry:/var/lib/registry" registry:2 >/dev/null
port=$(docker port "$seed" 5000/tcp | head -1 | sed 's/.*://')
sleep 2
push() { # <source> <repo:tag>
  docker tag "$1" "127.0.0.1:$port/$2"
  docker push --platform linux/amd64 --quiet "127.0.0.1:$port/$2" >/dev/null
  docker rmi "127.0.0.1:$port/$2" >/dev/null
}
push busybox:1.37 team/app/hello:1
push busybox:1.37 team/app/other:1
push busybox:1.37 team/app/untrusted:1
push alpine:3.22 team/app/compose:1
push alpine:3.22 team/base/alpine:3
push alpine:3.22 team/base/rogue:3
docker rm -f "$seed" >/dev/null
log "seeded registry: team/app/{hello,other,untrusted}:1 (busybox), team/app/compose:1, team/base/{alpine,rogue}:3 (alpine)"

docker network create --internal "$p-front" >/dev/null
docker network create --internal "$p-back" >/dev/null
node_container() { # <name> <script> [docker run args...]
  local name=$1 script=$2; shift 2
  containers+=("$p-$name")
  docker run -d --name "$p-$name" --network "$p-back" --network-alias "$name" --user 65534:65534 \
    --mount "type=bind,src=$here,dst=/spike,readonly" --mount "type=bind,src=$keys,dst=/keys,readonly" \
    --entrypoint node "$@" "$image" "/spike/$script" >/dev/null
}
node_container token token.mjs -e TOKEN_KEY=/keys/token.key -e TOKEN_CERT=/keys/token.crt \
  -e TOKEN_ISSUER=spike-issuer -e TOKEN_SERVICE=spike-registry -e TOKEN_CREDENTIAL_FILE=/keys/credential
containers+=("$p-registry")
docker run -d --name "$p-registry" --network "$p-back" --network-alias registry \
  -v "$p-registry:/var/lib/registry" --mount "type=bind,src=$keys/token.crt,dst=/certs/token.crt,readonly" \
  -e REGISTRY_AUTH_TOKEN_REALM=http://token:5001/token -e REGISTRY_AUTH_TOKEN_SERVICE=spike-registry \
  -e REGISTRY_AUTH_TOKEN_ISSUER=spike-issuer -e REGISTRY_AUTH_TOKEN_ROOTCERTBUNDLE=/certs/token.crt \
  registry:2 >/dev/null
proxy() { # <name> <leaf> <tls name>
  node_container "$1" proxy.mjs -e PROXY_HOST="$3" -e PROXY_CERT="/keys/$2.crt" -e PROXY_KEY="/keys/$2.key" \
    -e PROXY_UPSTREAM=http://registry:5000 -e PROXY_REALM=http://token:5001/token -e PROXY_SERVICE=spike-registry \
    -e PROXY_CREDENTIAL_FILE=/keys/credential -e PROXY_PREFIX=team
}
proxy good good "$host"
proxy outside outside other.example.test
proxy sub sub "mirror.$host"
proxy rogue rogue "$host"
splice() { # <registry.example.test upstream>
  docker logs "$p-splice" >> "$results/splice.log" 2>&1 || :
  docker rm -f "$p-splice" >/dev/null 2>&1 || :
  containers+=("$p-splice")
  docker create --name "$p-splice" --network "$p-front" --network-alias splice --user 65534:65534 \
    --mount "type=bind,src=$here,dst=/spike,readonly" --entrypoint node "$image" /spike/splice.mjs \
    "$host=$1:8443" "wrong.example.test=good:8443" "other.example.test=outside:8443" \
    "mirror.$host=sub:8443" >/dev/null
  docker network connect "$p-back" "$p-splice"
  docker start "$p-splice" >/dev/null
}
splice good

# --- the sandbox ------------------------------------------------------------
docker volume create "$p-workspace" >/dev/null
docker run --rm --network none --mount "type=volume,src=$p-workspace,dst=/w" --entrypoint mkdir "$image" -p /w/.tmp
token=$(openssl rand -hex 24)
sandbox_args=(--runtime "$runtime" --cap-drop ALL)
for cap in AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_ADMIN NET_RAW \
  SETFCAP SETGID SETPCAP SETUID SYS_ADMIN SYS_CHROOT SYS_PTRACE; do sandbox_args+=(--cap-add "$cap"); done
if [ "$runtime" = runc ]; then
  sandbox_args+=(-e SANDBOX_RUNC_COMPAT=1)
  docker info --format '{{json .SecurityOptions}}' | grep -q apparmor && sandbox_args+=(--security-opt apparmor=unconfined)
fi
# The CA reaches dockerd only. certs.d: one directory per trusted name (the
# wrong, outside and excluded names get the CA too, so only the name and
# the constraints can make them fail). bundle: SSL_CERT_FILE for dockerd
# only, through a wrapper ahead of dockerd on the daemon's PATH.
for name in "$host" wrong.example.test other.example.test "mirror.$host"; do
  if [ "$trust" = certs.d ]; then
    sandbox_args+=(--mount "type=bind,src=$keys/ca.crt,dst=/etc/docker/certs.d/$name/ca.crt,readonly")
  fi
done
if [ "$trust" = bundle ]; then
  printf '#!/bin/sh\nSSL_CERT_FILE=/etc/sandbox/registry-bundle.crt exec /usr/bin/dockerd "$@"\n' > "$keys/dockerd"
  chmod 755 "$keys/dockerd"
  sandbox_args+=(--mount "type=bind,src=$keys/bundle.crt,dst=/etc/sandbox/registry-bundle.crt,readonly"
    --mount "type=bind,src=$keys/dockerd,dst=/usr/local/sbin/dockerd,readonly")
fi
containers+=("$p-sandbox")
docker run -d --name "$p-sandbox" "${sandbox_args[@]}" --network "$p-front" \
  --mount "type=volume,src=$p-workspace,dst=/workspace" \
  --mount "type=volume,src=$p-workspace,dst=/tmp,volume-subpath=.tmp" \
  -e "SANDBOX_TOKEN=$token" -e HTTPS_PROXY=http://splice:3128 -e HTTP_PROXY=http://splice:3128 \
  -e NO_PROXY=localhost,127.0.0.1,.svc,.cluster.local "$image" >/dev/null
ip=$(docker inspect --format "{{(index .NetworkSettings.Networks \"$p-front\").IPAddress}}" "$p-sandbox")
export SANDBOX_URL=http://$ip:8080 SANDBOX_TOKEN=$token
for _ in $(seq 1 240); do
  node "$here/exec.mjs" 'docker version --format "{{.Server.Version}}"' 20000 >/dev/null 2>&1 && break
  sleep 1
done
registry_ip=$(docker inspect --format "{{(index .NetworkSettings.Networks \"$p-back\").IPAddress}}" "$p-registry")

pass=0
fail=0
# check <name> pass|fail <pattern for the failure> <command>
check() {
  local name=$1 expect=$2 pattern=$3 command=$4 rc=0
  node "$here/exec.mjs" "$command" 900000 > "$results/$name.log" 2>&1 || rc=$?
  local verdict=FAIL
  if [ "$expect" = pass ] && [ "$rc" = 0 ]; then verdict=PASS; fi
  if [ "$expect" = fail ] && [ "$rc" != 0 ] && grep -Eq "$pattern" "$results/$name.log"; then verdict=PASS; fi
  [ "$verdict" = PASS ] && pass=$((pass + 1)) || fail=$((fail + 1))
  log "$verdict $name (expected $expect, exit $rc)"
  [ "$verdict" = PASS ] || tail -5 "$results/$name.log" | sed 's/^/   /' | tee -a "$results/summary.txt"
}

log "runtime=$runtime trust=$trust image=$image"
check versions pass '' 'docker version --format "client {{.Client.Version}} server {{.Server.Version}}"; containerd --version; docker buildx version; docker compose version; docker info --format "driver={{.Driver}} store={{.DriverStatus}} registry={{json .RegistryConfig}}"; docker buildx inspect | head -20'
check empty-store pass '' 'docker images -a --format "{{.Repository}}:{{.Tag}}"; others=$(docker images -a --format "{{.Repository}}" | grep -v sentinel || true); test -z "$others" || { echo "store not empty: $others"; exit 1; }'
check no-client-credentials pass '' 'cat "$DOCKER_CONFIG/config.json"; jq -e "(.auths // {}) == {} and .credsStore == null and .credHelpers == null" "$DOCKER_CONFIG/config.json"; env | grep -iE "ssl_cert|docker_cert|registry" && exit 1 || true'
check no-dns-for-registry fail 'getent exit 2' 'getent hosts registry.example.test registry token; rc=$?; echo "getent exit $rc"; exit $rc'
check no-direct-route fail 'no route' "timeout 5 bash -c '</dev/tcp/$registry_ip/5000' && echo connected || { echo 'no route (exit '\$?')'; exit 1; }"
check cold-pull pass '' "docker pull $host/team/app/hello:1 && docker run --rm $host/team/app/hello:1 echo hello-from-private"
# Each pass check starts cold: earlier pulls are removed and the build cache emptied.
cold="docker image rm -f \$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -v sentinel) >/dev/null 2>&1; docker builder prune -af >/dev/null; docker images --format '{{.Repository}}:{{.Tag}}' | grep -v sentinel && exit 1;"
check compose pass '' "$cold mkdir -p \$HOME/spike-compose && cd \$HOME/spike-compose && printf 'services:\n  app:\n    image: $host/team/app/compose:1\n    network_mode: host\n    pull_policy: always\n    command: [\"sleep\", \"300\"]\n' > compose.yaml && docker compose pull && docker compose up -d && docker compose ps --format '{{.Service}} {{.State}}' | grep -q 'app running' && docker compose ps && docker compose down"
check build pass '' "$cold mkdir -p \$HOME/spike-build && cd \$HOME/spike-build && echo built-from-private > marker && printf 'FROM $host/team/base/alpine:3\nCOPY marker /marker\n' > Dockerfile && docker build --no-cache --pull --progress=plain -t spike/built:1 . && docker run --rm spike/built:1 cat /marker"
# Informational, not part of the gate: a RUN step in BuildKit. Under the runc
# test harness BuildKit's own runc needs a session keyring that Docker's
# default seccomp profile refuses (dockerd's runc-compat runtime does not
# apply to BuildKit); under gVisor this does not apply.
info() {
  local name=$1 command=$2 rc=0
  node "$here/exec.mjs" "$command" 900000 > "$results/$name.log" 2>&1 || rc=$?
  log "INFO $name (exit $rc)"
}
info build-run-step "$cold cd \$HOME/spike-build && printf 'FROM $host/team/base/alpine:3\nRUN echo run-step > /run-step\n' > Dockerfile.run && docker build --no-cache --pull --progress=plain -f Dockerfile.run -t spike/run:1 . && docker run --rm spike/run:1 cat /run-step"
check wrong-host fail 'x509|certificate' "docker pull wrong.example.test/team/app/hello:1"
check outside-name-constraint fail 'x509|certificate' "docker pull other.example.test/team/app/hello:1"
check excluded-subdomain fail 'x509|certificate' "docker pull mirror.$host/team/app/hello:1"
check other-registry-refused fail 'Forbidden|403|proxyconnect' "docker pull docker.io/library/busybox:1.37"
splice rogue
sleep 1
check untrusted-cert-pull fail 'x509|certificate' "docker pull $host/team/app/untrusted:1"
check untrusted-cert-build fail 'x509|certificate' "mkdir -p \$HOME/spike-rogue && cd \$HOME/spike-rogue && printf 'FROM $host/team/base/rogue:3\n' > Dockerfile && docker build --no-cache --pull --progress=plain -t spike/rogue:1 ."
splice good
docker stop "$p-good" >/dev/null
sleep 1
check proxy-down fail '502|Bad Gateway|proxyconnect' "docker pull $host/team/app/other:1"

docker logs "$p-good" > "$results/proxy-good.log" 2>&1
docker logs "$p-splice" >> "$results/splice.log" 2>&1 || :
for c in token registry outside sub rogue; do docker logs "$p-$c" > "$results/$c.log" 2>&1 || :; done
node "$here/exec.mjs" 'cat /workspace/.sandbox/dockerd.log' > "$results/dockerd.log" 2>&1 || :
creds=$(grep -c '"clientCredentials":true' "$results/proxy-good.log" || true)
requests=$(grep -c '"clientCredentials":false' "$results/proxy-good.log" || true)
if [ "$creds" = 0 ] && [ "$requests" -gt 0 ]; then
  pass=$((pass + 1)); log "PASS proxy saw $requests requests, none with client credentials"
else
  fail=$((fail + 1)); log "FAIL proxy saw client credentials in $creds requests"
fi
log "result: $pass passed, $fail failed (results in $results)"
[ "$fail" = 0 ]
