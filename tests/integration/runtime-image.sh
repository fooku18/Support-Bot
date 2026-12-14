#!/bin/sh
# Build and exercise the production target with the workload security context.
set -eu
if [ "${1:-}" = --prebuilt ]; then
  image=${2:?supply the image to test}
else
  image=${1:-support-agent/runtime:qualification}
  docker build -f deploy/Dockerfile --target runtime -t "$image" .
fi
run() {
  docker run --rm --network none --read-only --tmpfs /tmp:exec --cap-drop ALL \
    --security-opt no-new-privileges "$@"
}
# sandbox-check reports SUPPORT_AGENT_REVISION: the build's revision label.
revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
run --env "EXPECTED_REVISION=$revision" --entrypoint sh "$image" -ec \
  'test "${SUPPORT_AGENT_REVISION-unset}" = "$EXPECTED_REVISION"'
run --entrypoint sh "$image" -ec '
  test "$(id -u)" = 1000
  test "$(stat -c %u:%g /var/lib/support-agent-admin)" = 1000:1000
  test ! -e /app/apps/model-stub
  # Only the code-mode role loads isolated-vm, with the flag it needs; the
  # image sets no NODE_OPTIONS for the other roles.
  test -z "${NODE_OPTIONS-}"
  node --no-node-snapshot -e "const ivm=require(\"isolated-vm\"); if(new ivm.Isolate({memoryLimit:8}).createContextSync().evalSync(\"6*7\") !== 42) process.exit(1)"
  # Use an argv probe to check exec dispatch and existence of each built file
  # (the first argument after the node flags of the dispatcher).
  printf "%s\n" "#!/bin/sh" "f=\$1" "test \"\$f\" = --no-node-snapshot && f=\$2" "test -f \"\$f\" || exit 1" "printf \"%s\\\\n\" \"\$@\"" > /tmp/node
  chmod +x /tmp/node
  export PATH=/tmp:$PATH
  for role in agent provision upgrade telemetry admin admin-cli adapter egress mcp-egress registry-proxy code-mode cli-runtime; do
    case "$role" in
      agent) expected=/app/apps/agent/dist/native/main.mjs ;;
      provision|upgrade|telemetry) expected=/app/apps/agent/dist/native/$role.mjs ;;
      admin) expected=/app/apps/admin/dist/index.js ;;
      admin-cli) expected=/app/apps/admin/dist/cli.js ;;
      adapter) expected=/app/apps/slack/dist/index.js ;;
      egress) expected=/app/apps/egress/dist/index.js ;;
      mcp-egress) expected=/app/apps/egress/dist/mcp-egress.js ;;
      registry-proxy) expected=/app/apps/egress/dist/registry-proxy.js ;;
      cli-runtime) expected=/app/apps/tool-runtime/dist/cli-runtime-service.js ;;
      code-mode) expected=/app/apps/code-mode/dist/main.js ;;
    esac
    flags=
    test "$role" = code-mode && flags=--no-node-snapshot
    test "$(support-agent "$role" "two words" tail)" = "$(printf "%s\n" $flags "$expected" "two words" tail)"
  done
  test "$(support-agent cli-runtime)" = "$(printf "%s\n" "$expected" --serve)"
  # admin-cli config-check is served by the bundle of the checked role, gitlab-probe
  # and sandbox-check by the agent bundle; every other admin-cli subcommand still
  # reaches the admin CLI.
  test "$(support-agent admin-cli config-check --offline)" = "$(printf "%s\n" /app/apps/agent/dist/native/config-check.mjs --offline)"
  test "$(support-agent admin-cli config-check --role agent)" = "$(printf "%s\n" /app/apps/agent/dist/native/config-check.mjs --role agent)"
  test "$(support-agent admin-cli config-check --offline --role cli-runtime)" = "$(printf "%s\n" /app/apps/tool-runtime/dist/config-check.js --offline --role cli-runtime)"
  test "$(support-agent admin-cli config-check --role=cli-runtime)" = "$(printf "%s\n" /app/apps/tool-runtime/dist/config-check.js --role=cli-runtime)"
  test "$(support-agent admin-cli config-check --offline --role registry-proxy)" = "$(printf "%s\n" /app/apps/egress/dist/registry-proxy.js --offline --role registry-proxy)"
  test "$(support-agent admin-cli config-check --offline --role egress)" = "$(printf "%s\n" /app/apps/egress/dist/index.js --offline --role egress)"
  test "$(support-agent admin-cli config-check --offline --role mcp-egress)" = "$(printf "%s\n" /app/apps/egress/dist/mcp-egress.js --offline --role mcp-egress)"
  test "$(support-agent admin-cli config-check --role code-mode)" = "$(printf "%s\n" --no-node-snapshot /app/apps/code-mode/dist/config-check.js --role code-mode)"
  test "$(support-agent admin-cli code-mode-probe --callbacks 10)" = "$(printf "%s\n" /app/apps/agent/dist/native/code-mode-probe.mjs --callbacks 10)"
  test "$(support-agent admin-cli gitlab-probe --project a/b --service upload-pack)" = "$(printf "%s\n" /app/apps/agent/dist/native/gitlab-probe.mjs --project a/b --service upload-pack)"
  test "$(support-agent admin-cli sandbox-check)" = /app/apps/agent/dist/native/sandbox-check.mjs
  test "$(support-agent admin-cli sandbox-check --develop)" = "$(printf "%s\n" /app/apps/agent/dist/native/sandbox-check.mjs --develop)"
  test "$(support-agent admin-cli create-admin someone)" = "$(printf "%s\n" /app/apps/admin/dist/cli.js create-admin someone)"
  test "$(support-agent admin-cli sandbox-checks)" = "$(printf "%s\n" /app/apps/admin/dist/cli.js sandbox-checks)"
  if support-agent admin-cli config-check --role bogus 2>/tmp/error; then exit 1; fi
  grep -q "config-check: unknown role" /tmp/error
  test "$(support-agent adapter)" = "$(printf "%s\n" /app/apps/slack/dist/index.js --process-env)"
  if support-agent bogus 2>/tmp/error; then exit 1; fi
  grep -q "Unknown support-agent role" /tmp/error
'
run --entrypoint sh "$image" -ec '
  refuses() {
    if support-agent "$1" > /tmp/result 2>&1; then exit 1; fi
    grep -Fq "$2" /tmp/result
    if grep -Eq "ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError" /tmp/result; then exit 1; fi
  }
  refuses agent "native answer startup refused: SERVICE_TOKEN required"
  refuses adapter "Native adapter startup refused"
  refuses provision "Error: valid NATIVE_PG_HOST required"
  refuses upgrade "Error: valid NATIVE_PG_HOST required"
  refuses telemetry "Error: valid NATIVE_PG_HOST required"
  refuses admin-cli "usage: node dist/cli.js"
  # The configuration check of each role runs from the image, offline: the
  # agent role refuses what startup refuses and accepts a complete setup.
  if support-agent admin-cli config-check --offline > /tmp/result; then exit 1; fi
  grep -Fqx "config-check: agent configuration refused: SERVICE_TOKEN required" /tmp/result
  # A complete answer-only agent configuration, reused by the coding checks below.
  agent_env() {
    env SERVICE_TOKEN=synthetic ADMIN_URL=http://admin:9883 ADMIN_INTERNAL_TOKEN=synthetic \
      NATIVE_ADAPTER_URL=http://adapter:9881 MODEL_DEFAULT_KEY=primary \
      MODEL_CATALOG="[{\"key\":\"primary\",\"route\":\"anthropic\",\"model\":\"fixture\"}]" \
      NATIVE_ANTHROPIC_API_KEY=synthetic SUPPORT_AGENT_INSTANCE=fixture NATIVE_PG_HOST=postgres \
      NATIVE_PG_PASSWORD=synthetic NATIVE_APPLICATION_PORT=9880 "$@"
  }
  agent_env support-agent admin-cli config-check --offline | grep -Fqx "config-check: agent configuration accepted (coding off)"
  # Sandbox mode is available and checks its prerequisites (the complete case follows below,
  # once the template files exist).
  if agent_env CODING_MODE=sandbox NATIVE_CODING_STORE=/tmp CLI_RUNTIME_URL=http://cli:9890 \
    CLI_RUNTIME_TOKEN=synthetic support-agent admin-cli config-check --offline > /tmp/result; then exit 1; fi
  grep -Fqx "config-check: agent configuration refused: SANDBOX_PROVIDER required" /tmp/result
  if support-agent admin-cli config-check --offline --role cli-runtime > /tmp/result; then exit 1; fi
  grep -Fqx "config-check: cli-runtime configuration refused: CLI_RUNTIME_TOKEN is required" /tmp/result
  CLI_RUNTIME_TOKEN=synthetic support-agent admin-cli config-check --offline --role cli-runtime | grep -Fqx "config-check: cli-runtime configuration accepted"
  if support-agent admin-cli gitlab-probe --project a/b > /tmp/result; then exit 1; fi
  grep -Fq "gitlab-probe: usage:" /tmp/result
  if support-agent admin-cli gitlab-probe --project a/b --service upload-pack > /tmp/result; then exit 1; fi
  grep -Fqx "gitlab-probe: refused: CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN required" /tmp/result
  # sandbox-check without a cluster: a clean refusal (the reason on stderr, the
  # JSON report on stdout), exit 1, no stack trace and no configured secret.
  clean() {
    if grep -Eq "^ +at |ERR_MODULE_NOT_FOUND|SyntaxError|s3cr3t-fixture" /tmp/result /tmp/error; then exit 1; fi
  }
  report() {
    node -e "const r = JSON.parse(require(\"node:fs\").readFileSync(\"/tmp/result\", \"utf8\"));
      const s = r.steps[0];
      if (r.result !== \"fail\" || r.owner !== null || r.steps.length !== 1 || s.step !== process.argv[1] || s.detail !== process.argv[2]) process.exit(1);" "$1" "$2"
  }
  if support-agent admin-cli sandbox-check > /tmp/result 2> /tmp/error; then exit 1; fi
  grep -Fqx "sandbox-check: refused: SANDBOX_PROVIDER required" /tmp/error
  report settings "SANDBOX_PROVIDER required"
  clean
  # --develop is the same entry; an unknown argument is a usage error (64, no report).
  if support-agent admin-cli sandbox-check --develop > /tmp/result 2> /tmp/error; then exit 1; fi
  grep -Fqx "sandbox-check: refused: SANDBOX_PROVIDER required" /tmp/error
  report settings "SANDBOX_PROVIDER required"
  clean
  if support-agent admin-cli sandbox-check --bogus > /tmp/result 2> /tmp/error; then exit 1; else test $? = 64; fi
  grep -Fqx "sandbox-check: usage: admin-cli sandbox-check [--develop]" /tmp/error
  test ! -s /tmp/result
  # Complete settings without CODING_MODE: refused only for the missing cluster.
  cat > /tmp/pod.yaml <<"YAML"
apiVersion: v1
kind: Pod
metadata:
  generateName: sandbox-
  labels:
    support-agent/sandbox: "true"
spec:
  runtimeClassName: gvisor
  restartPolicy: Never
  containers:
    - name: sandbox
      image: placeholder.example.com/sandbox:replace
  volumes:
    - name: workspace
      persistentVolumeClaim:
        claimName: replaced
YAML
  cat > /tmp/pvc.yaml <<"YAML"
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  generateName: sandbox-ws-
  labels:
    support-agent/sandbox: "true"
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: standard
  resources:
    requests:
      storage: 20Gi
YAML
  agent_env CODING_MODE=sandbox NATIVE_CODING_STORE=/tmp CLI_RUNTIME_URL=http://cli:9890 \
    CLI_RUNTIME_TOKEN=synthetic SANDBOX_PROVIDER=kubernetes-pods \
    SANDBOX_IMAGE=registry.example.com/sandbox@sha256:0000 SANDBOX_TEMPLATE_FILE=/tmp/pod.yaml \
    SANDBOX_CLAIM_TEMPLATE_FILE=/tmp/pvc.yaml support-agent admin-cli config-check --offline |
    grep -Fqx "config-check: agent configuration accepted (coding sandbox)"
  export SANDBOX_PROVIDER=kubernetes-pods SANDBOX_NAMESPACE=sandboxes SUPPORT_AGENT_INSTANCE=fixture \
    SANDBOX_IMAGE=registry.example.com/sandbox@sha256:0000 SANDBOX_TEMPLATE_FILE=/tmp/pod.yaml \
    SANDBOX_CLAIM_TEMPLATE_FILE=/tmp/pvc.yaml SANDBOX_CHECK_ALLOWED_URL=https://allowed.example.com/ \
    SANDBOX_CHECK_BLOCKED_URL=https://blocked.example.org/ SANDBOX_CHECK_DENIED_URLS=tcp://metadata.example.org:80
  if support-agent admin-cli sandbox-check > /tmp/result 2> /tmp/error; then exit 1; fi
  grep -Fqx "sandbox-check: refused: no Kubernetes connection: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset" /tmp/error
  report connection "no Kubernetes connection: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset"
  clean
  if support-agent admin-cli sandbox-check --develop > /tmp/result 2> /tmp/error; then exit 1; fi
  grep -Fqx "sandbox-check: refused: no Kubernetes connection: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset" /tmp/error
  report connection "no Kubernetes connection: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset"
  clean
  if SANDBOX_CHECK_BLOCKED_URL=https://check:s3cr3t-fixture@blocked.example.org/ \
    support-agent admin-cli sandbox-check > /tmp/result 2> /tmp/error; then exit 1; fi
  report settings "SANDBOX_CHECK_BLOCKED_URL must not carry credentials"
  clean
'
run --entrypoint sh "$image" -ec '
  export ADMIN_DB=/tmp/settings.sqlite ADMIN_PUBLIC_URL=https://admin.invalid
  export ADMIN_STORE_KEY=$(printf "%064d" 1) ADMIN_SESSION_KEY=$(printf "%064d" 2)
  export ADMIN_INTERNAL_TOKEN=$(printf "%032d" 3) ADMIN_ADAPTER_TOKEN=$(printf "%032d" 4)
  export SLACK_CLIENT_ID=fixture SLACK_CLIENT_SECRET=fixture
  support-agent admin &
  child=$!
  trap "kill $child" EXIT
  node -e "for(let i=0;i<40;i++){try{const r=await fetch(\"http://127.0.0.1:9883/healthz\");if(r.status===200)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,250))}process.exit(1)"
'
# The code-mode role: refuses a credential variable, naming it only; then
# serves health and a script over its WebSocket to the agent's own probe.
run --entrypoint sh "$image" -ec '
  test "$(id -u)" = 1000
  if SERVICE_TOKEN=s3cr3t-fixture support-agent code-mode > /tmp/result 2>&1; then exit 1; fi
  grep -Fqx "code-mode startup refused: the code-mode worker must not receive credentials or service settings (SERVICE_TOKEN)" /tmp/result
  if ADMIN_URL=http://admin:9883 support-agent admin-cli config-check --role code-mode > /tmp/result; then exit 1; fi
  grep -Fq "(ADMIN_URL)" /tmp/result
  support-agent admin-cli config-check --role code-mode | grep -Fqx "config-check: code-mode configuration accepted (port 9885, max 8)"
  CODE_MODE_MAX_CONCURRENT=2 support-agent code-mode > /tmp/code-mode.log 2>&1 &
  child=$!
  trap "kill $child" EXIT
  node -e "for(let i=0;i<40;i++){try{const r=await fetch(\"http://127.0.0.1:9885/healthz\");if((await r.json()).capacity===2)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,250))}process.exit(1)"
  CODE_MODE_URL=http://127.0.0.1:9885 support-agent admin-cli code-mode-probe --callbacks 20 --hold-mb 8 --hold-ms 500 --expect-capacity 2 > /tmp/probe.json
  node -e "const r=JSON.parse(require(\"node:fs\").readFileSync(\"/tmp/probe.json\",\"utf8\")); if(!r.concurrency.pass||!r.concurrency.saturated||r.concurrency.expectedCapacity!==2||r.overhead.callbacks!==20) process.exit(1)"
  grep -Fq "code-mode refused reason=busy active=2" /tmp/code-mode.log
  if grep -q "s3cr3t-fixture" /tmp/code-mode.log; then exit 1; fi
'
run --env CLI_RUNTIME_TOKEN=synthetic --entrypoint sh "$image" -ec '
  support-agent cli-runtime &
  child=$!
  trap "kill $child" EXIT
  node -e "for(let i=0;i<40;i++){try{const r=await fetch(\"http://127.0.0.1:9877/healthz\");if((await r.json()).ok)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,250))}process.exit(1)"
'
# The egress role in sandbox mode: refuses a bad configuration, then listens
# on 3128 and decides by its one allowlist. Without a network the admitted
# hosts cannot resolve, so they get past the policy to a 502 (an upstream
# failure); refused targets get the policy's 403 naming them.
run --entrypoint sh "$image" -ec '
  test "$(id -u)" = 1000
  if EGRESS_MODE=bogus support-agent egress > /tmp/result 2>&1; then exit 1; fi
  grep -Fqx "egress startup refused: EGRESS_MODE: unknown mode \"bogus\"; expected sandbox, allowlist or unset" /tmp/result
  if EGRESS_MODE=sandbox support-agent egress > /tmp/result 2>&1; then exit 1; fi
  grep -Fq "egress startup refused: EGRESS_MODE=sandbox needs at least one host" /tmp/result
  EGRESS_MODE=sandbox EXECUTOR_EGRESS_HOSTS=registry.npmjs.org \
    EXECUTOR_EGRESS_RUNTIME_HOSTS=shop.example.com support-agent egress > /tmp/egress.log 2>&1 &
  child=$!
  trap "kill $child" EXIT
  node --input-type=module <<"JS"
    import net from "node:net";
    import assert from "node:assert/strict";
    const ask = (request) => new Promise((resolve, reject) => {
      const socket = net.connect(3128, "127.0.0.1", () => socket.write(request));
      let data = "";
      socket.setEncoding("latin1");
      socket.on("data", (chunk) => { data += chunk; });
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
      socket.setTimeout(20000, () => socket.destroy(new Error("no answer to " + request)));
    });
    const connect = (target) => ask("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n\r\n");
    for (let i = 0; ; i += 1) {
      try {
        await new Promise((ok, fail) => net.connect(3128, "127.0.0.1").on("connect", function () { this.destroy(); ok(); }).on("error", fail));
        break;
      } catch (error) {
        if (i >= 40) throw error;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    for (const target of ["registry.npmjs.org:443", "shop.example.com:443"]) {
      const answer = await connect(target);
      assert.match(answer, /^HTTP\/1\.1 50[24] [^\r]* \(egress failed /, target);
      assert.match(answer, /the host (does not resolve|is unreachable)\n$/, target);
    }
    const denied = await connect("blocked.example.org:443");
    assert.match(denied, /^HTTP\/1\.1 403 Forbidden \(egress denied blocked\.example\.org:443\)\r\n/);
    assert.match(denied, /egress denied: blocked\.example\.org:443: the host is not on the sandbox egress allowlist\n$/);
    const port80 = await connect("registry.npmjs.org:80");
    assert.match(port80, /^HTTP\/1\.1 403 Forbidden \(egress denied registry\.npmjs\.org:80\)\r\n[^]*only port 443 is allowed\n$/);
    const plain = await ask("GET http://shop.example.com/ HTTP/1.1\r\nHost: shop.example.com\r\nConnection: close\r\n\r\n");
    assert.match(plain, /^HTTP\/1\.1 405 [^]*plain HTTP is not forwarded \(shop\.example\.com:80\)/);
JS
  grep -q "\"event\":\"listening\",\"mode\":\"sandbox\",\"port\":3128," /tmp/egress.log
  grep -q "\"event\":\"allowed\",\"source\":\"sandbox\",\"host\":\"registry.npmjs.org\",\"port\":443,\"list\":\"build\"" /tmp/egress.log
  grep -q "\"event\":\"allowed\",\"source\":\"sandbox\",\"host\":\"shop.example.com\",\"port\":443,\"list\":\"runtime\"" /tmp/egress.log
  grep -q "\"event\":\"denied\",\"status\":403,\"source\":\"sandbox\",\"reason\":\"host\",\"host\":\"blocked.example.org\",\"port\":443,\"client\"" /tmp/egress.log
  grep -q "\"reason\":\"port\",\"host\":\"registry.npmjs.org\",\"port\":80," /tmp/egress.log
'
# The egress role in allowlist mode (a per-role proxy for the agent or the
# CLI runtime): config-check runs its startup rules; the proxy then decides
# by exact host on port 443. Without a network the allowed host cannot
# resolve, so it gets past the policy to a 502; refused targets get a 403
# naming them. Synthetic hosts only.
run --entrypoint sh "$image" -ec '
  test "$(id -u)" = 1000
  if EGRESS_MODE=allowlist support-agent admin-cli config-check --offline --role egress > /tmp/result; then exit 1; fi
  grep -Fqx "config-check: egress configuration refused: EGRESS_MODE=allowlist needs at least one host in EGRESS_ALLOWED_HOSTS" /tmp/result
  if EGRESS_MODE=allowlist EGRESS_ALLOWED_HOSTS="*.example.com" support-agent egress > /tmp/result 2>&1; then exit 1; fi
  grep -Fqx "egress startup refused: EGRESS_ALLOWED_HOSTS: \"*.example.com\" is not a host name" /tmp/result
  if EGRESS_MODE=allowlist EGRESS_ALLOWED_HOSTS=gateway.example.com EXECUTOR_EGRESS_HOSTS=registry.npmjs.org support-agent egress > /tmp/result 2>&1; then exit 1; fi
  grep -Fq "egress startup refused: EXECUTOR_EGRESS_HOSTS is a sandbox mode setting" /tmp/result
  EGRESS_MODE=allowlist EGRESS_ALLOWED_HOSTS=gateway.example.com,git.example.com \
    support-agent admin-cli config-check --offline --role egress |
    grep -Fqx "config-check: egress configuration accepted (allowlist mode, 2 hosts)"
  EGRESS_MODE=allowlist EGRESS_ALLOWED_HOSTS=gateway.example.com,git.example.com support-agent egress > /tmp/egress.log 2>&1 &
  child=$!
  trap "kill $child" EXIT
  node --input-type=module <<"JS"
    import net from "node:net";
    import assert from "node:assert/strict";
    const ask = (request) => new Promise((resolve, reject) => {
      const socket = net.connect(3128, "127.0.0.1", () => socket.write(request));
      let data = "";
      socket.setEncoding("latin1");
      socket.on("data", (chunk) => { data += chunk; });
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
      socket.setTimeout(20000, () => socket.destroy(new Error("no answer to " + request)));
    });
    const connect = (target) => ask("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n\r\n");
    for (let i = 0; ; i += 1) {
      try {
        await new Promise((ok, fail) => net.connect(3128, "127.0.0.1").on("connect", function () { this.destroy(); ok(); }).on("error", fail));
        break;
      } catch (error) {
        if (i >= 40) throw error;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const allowed = await connect("gateway.example.com:443");
    assert.match(allowed, /^HTTP\/1\.1 50[24] [^\r]* \(egress failed gateway\.example\.com:443\)/);
    const denied = await connect("blocked.example.org:443");
    assert.match(denied, /^HTTP\/1\.1 403 Forbidden \(egress denied blocked\.example\.org:443\)\r\n/);
    assert.match(denied, /egress denied: blocked\.example\.org:443: the host is not on the egress allowlist\n$/);
    const port80 = await connect("git.example.com:80");
    assert.match(port80, /only port 443 is allowed\n$/);
    const plain = await ask("GET http://git.example.com/group/project?private_token=synthetic HTTP/1.1\r\nHost: git.example.com\r\nConnection: close\r\n\r\n");
    assert.match(plain, /^HTTP\/1\.1 405 /);
JS
  grep -q "\"event\":\"listening\",\"mode\":\"allowlist\",\"port\":3128,.*\"hosts\":\[\"gateway.example.com\",\"git.example.com\"\]" /tmp/egress.log
  grep -Eq "\"event\":\"denied\",\"status\":50[24],\"source\":\"allowlist\",\"reason\":\"(unresolved|upstream)\",.*\"host\":\"gateway.example.com\",\"port\":443[,}]" /tmp/egress.log
  if grep -q "\"event\":\"allowed\",\"source\":\"allowlist\"" /tmp/egress.log; then exit 1; fi
  grep -q "\"event\":\"denied\",\"status\":403,\"source\":\"allowlist\",\"reason\":\"host\",\"host\":\"blocked.example.org\",\"port\":443,\"client\"" /tmp/egress.log
  grep -q "\"reason\":\"port\",\"host\":\"git.example.com\",\"port\":80," /tmp/egress.log
  grep -q "\"reason\":\"plain-http\",\"method\":\"GET\",\"host\":\"git.example.com\",\"port\":80," /tmp/egress.log
  if grep -q "private_token\|synthetic\|/group/project" /tmp/egress.log; then exit 1; fi
'
# The mcp-egress role in Kubernetes mode: no subnet or interface; it listens
# on 3128 on every interface and refuses every CONNECT until the admin host
# list loads (the admin service is unreachable without a network).
run --entrypoint sh "$image" -ec '
  export ADMIN_URL=http://admin-app:9883 ADMIN_INTERNAL_TOKEN=synthetic-admin-token-for-testing-only
  if MCP_EGRESS_MODE=kubernetes SUPPORT_AGENT_MCP_SUBNET=10.10.0.0/24 support-agent admin-cli config-check --offline --role mcp-egress 2> /tmp/result; then exit 1; fi
  grep -Fqx "mcp-egress refused: SUPPORT_AGENT_MCP_SUBNET is a Compose setting; MCP_EGRESS_MODE=kubernetes does not use it" /tmp/result
  if support-agent admin-cli config-check --offline --role mcp-egress 2> /tmp/result; then exit 1; fi
  grep -Fqx "mcp-egress refused: SUPPORT_AGENT_MCP_SUBNET must be a private IPv4 subnet" /tmp/result
  MCP_EGRESS_MODE=kubernetes support-agent admin-cli config-check --offline --role mcp-egress |
    grep -Fqx "config-check: mcp-egress configuration accepted (kubernetes mode)"
  MCP_EGRESS_MODE=kubernetes support-agent mcp-egress > /tmp/mcp.log 2>&1 &
  child=$!
  trap "kill $child" EXIT
  node --input-type=module <<"JS"
    import net from "node:net";
    import assert from "node:assert/strict";
    for (let i = 0; ; i += 1) {
      try {
        await new Promise((ok, fail) => net.connect(3128, "127.0.0.1").on("connect", function () { this.destroy(); ok(); }).on("error", fail));
        break;
      } catch (error) {
        if (i >= 40) throw error;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const answer = await new Promise((resolve, reject) => {
      const socket = net.connect(3128, "127.0.0.1", () => socket.write("CONNECT mcp.example.com:443 HTTP/1.1\r\n\r\n"));
      let data = "";
      socket.setEncoding("latin1");
      socket.on("data", (chunk) => { data += chunk; });
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
    });
    assert.match(answer, /^HTTP\/1\.1 403 Admin host list unavailable\r\n/);
JS
  grep -Fq "{\"event\":\"mcp-egress-listening\",\"mode\":\"kubernetes\",\"port\":3128}" /tmp/mcp.log
  grep -Fq "{\"event\":\"mcp-connect-refused\",\"reason\":\"Admin host list unavailable\",\"host\":\"mcp.example.com\",\"port\":443}" /tmp/mcp.log
  for i in $(seq 1 40); do grep -Fq "\"event\":\"mcp-hosts-unavailable\"" /tmp/mcp.log && break; sleep 0.25; done
  grep -Fq "{\"event\":\"mcp-hosts-unavailable\",\"reason\":\"request failed\"}" /tmp/mcp.log
  if grep -q "synthetic-admin-token" /tmp/mcp.log; then exit 1; fi
'
# Explore clones with the image's own git over HTTPS: a real checkout as UID
# 1000 on the read-only root into a writable store, from a smart-HTTP fixture
# served inside the container.
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost -keyout "$fixture/key.pem" -out "$fixture/cert.pem" 2>/dev/null
git init -q --bare --initial-branch=main "$fixture/repo.git"
git -C "$fixture" init -q --initial-branch=main seed
printf 'amber-falcon-3102\n' > "$fixture/seed/hello"
git -C "$fixture/seed" add hello
git -C "$fixture/seed" -c user.name=t -c user.email=t@local commit -qm seed
git -C "$fixture/seed" push -q "$fixture/repo.git" main
chmod -R a+rX "$fixture"
run --tmpfs /store:uid=1000,gid=1000 -v "$fixture:/fixture:ro" --entrypoint sh "$image" -ec '
  git --version
  test -s /etc/ssl/certs/ca-certificates.crt
  node -e "
    const https = require(\"node:https\"), fs = require(\"node:fs\"), { spawn } = require(\"node:child_process\");
    https.createServer({ key: fs.readFileSync(\"/fixture/key.pem\"), cert: fs.readFileSync(\"/fixture/cert.pem\") }, (req, res) => {
      const url = new URL(req.url, \"https://localhost\");
      const cgi = spawn(\"git\", [\"http-backend\"], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: \"/fixture\", GIT_HTTP_EXPORT_ALL: \"1\",
        GIT_CONFIG_COUNT: \"1\", GIT_CONFIG_KEY_0: \"safe.directory\", GIT_CONFIG_VALUE_0: \"*\",
        REQUEST_METHOD: req.method, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers[\"content-type\"] || \"\" } });
      req.pipe(cgi.stdin);
      let head = Buffer.alloc(0), sent = false;
      cgi.stdout.on(\"data\", (chunk) => {
        if (sent) return void res.write(chunk);
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf(\"\\r\\n\\r\\n\");
        if (end < 0) return;
        for (const line of head.subarray(0, end).toString().split(\"\\r\\n\")) {
          const [k, ...v] = line.split(\":\");
          if (k.toLowerCase() === \"status\") res.statusCode = parseInt(v.join(\":\"), 10); else res.setHeader(k, v.join(\":\").trim());
        }
        sent = true;
        res.write(head.subarray(end + 4));
      });
      cgi.stdout.on(\"end\", () => res.end());
    }).listen(8443, \"127.0.0.1\");
  " &
  child=$!
  trap "kill $child" EXIT
  for i in $(seq 1 40); do node -e "require(\"node:net\").connect(8443,\"127.0.0.1\").on(\"connect\",()=>process.exit(0)).on(\"error\",()=>process.exit(1))" && break; sleep 0.25; done
  test "$(id -u)" = 1000
  GIT_SSL_CAINFO=/fixture/cert.pem GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
    git clone -q --depth 1 --single-branch --no-tags --branch main https://localhost:8443/repo.git /store/clone
  test "$(cat /store/clone/hello)" = amber-falcon-3102
  test "$(stat -c %u /store/clone/hello)" = 1000
'
# The registry-proxy role: refuses an incomplete configuration, accepts a
# complete one in config-check, then serves TLS on 8443 as UID 1000 for the
# one configured name. Without a network the registry is unreachable, so an
# allowed manifest fails closed with 502. Disposable key material only.
registry=$(mktemp -d)
trap 'rm -rf "$fixture" "$registry"' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=contract-ca \
  -addext basicConstraints=critical,CA:TRUE -keyout "$registry/ca.key" -out "$registry/ca.crt" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=leaf \
  -keyout "$registry/leaf.key" -out "$registry/leaf.csr" 2>/dev/null
printf 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:registry.example.test\n' > "$registry/leaf.ext"
openssl x509 -req -in "$registry/leaf.csr" -CA "$registry/ca.crt" -CAkey "$registry/ca.key" -CAcreateserial \
  -days 1 -extfile "$registry/leaf.ext" -out "$registry/leaf.crt" 2>/dev/null
rm -f "$registry/ca.key"
printf '{"auths":{"registry.example.test":{"auth":"%s"}}}\n' "$(printf 'pull:synthetic-%s' "$(openssl rand -hex 8)" | base64)" > "$registry/config.json"
chmod -R a+rX "$registry"
run -v "$registry:/registry:ro" \
  --env REGISTRY_PROXY_ALLOWED_PREFIXES=team/app \
  --env REGISTRY_PROXY_TOKEN_REALM=https://auth.example.test/jwt/auth \
  --env REGISTRY_PROXY_TOKEN_SERVICE=container_registry \
  --env REGISTRY_PROXY_REDIRECT_HOSTS=storage.example.test \
  --env REGISTRY_PROXY_CREDENTIALS_FILE=/registry/config.json \
  --env REGISTRY_PROXY_TLS_CERT_FILE=/registry/leaf.crt \
  --env REGISTRY_PROXY_TLS_KEY_FILE=/registry/leaf.key \
  --entrypoint sh "$image" -ec '
  test "$(id -u)" = 1000
  if support-agent registry-proxy > /tmp/result 2>&1; then exit 1; fi
  grep -Fqx "registry-proxy startup refused: REGISTRY_PROXY_HOST is required" /tmp/result
  if support-agent admin-cli config-check --role registry-proxy > /tmp/result 2>&1; then exit 1; fi
  grep -Fqx "config-check: registry-proxy configuration refused: REGISTRY_PROXY_HOST is required" /tmp/result
  export REGISTRY_PROXY_HOST=registry.example.test
  support-agent admin-cli config-check --offline --role registry-proxy > /tmp/result
  grep -q "^config-check: registry-proxy configuration accepted (leaf valid until " /tmp/result
  grep -q "^config-check: warning: the leaf certificate expires in 0 days" /tmp/result
  if REGISTRY_PROXY_ALLOWED_PREFIXES="*" support-agent admin-cli config-check --role registry-proxy > /tmp/result 2>&1; then exit 1; fi
  grep -Fq "REGISTRY_PROXY_ALLOWED_PREFIXES: entry 1 is not a repository path" /tmp/result
  support-agent registry-proxy > /tmp/proxy.log 2>&1 &
  child=$!
  trap "kill $child" EXIT
  node --input-type=module <<"JS"
    import https from "node:https";
    import fs from "node:fs";
    import assert from "node:assert/strict";
    const ca = fs.readFileSync("/registry/ca.crt");
    const call = (method, path, servername = "registry.example.test") => new Promise((resolve, reject) => {
      const request = https.request({ host: "127.0.0.1", port: 8443, method, path, servername, ca, agent: false,
        headers: { host: servername, authorization: "Basic Y2xpZW50OnNlY3JldA==" },
        checkServerIdentity: (_host, cert) => (cert.subjectaltname === "DNS:" + servername ? undefined : new Error("name")) }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      request.on("error", reject);
      request.end();
    });
    for (let i = 0; ; i += 1) {
      try { await call("GET", "/v2/"); break; } catch (error) { if (i >= 40) throw error; await new Promise((r) => setTimeout(r, 250)); }
    }
    const ping = await call("GET", "/v2/");
    assert.equal(ping.status, 200);
    assert.equal(ping.body, "{}\n");
    const manifest = await call("HEAD", "/v2/team/app/web/manifests/latest");
    assert.equal(manifest.status, 502);
    assert.equal((await call("GET", "/v2/team/other/manifests/latest")).status, 403);
    assert.equal((await call("PUT", "/v2/team/app/web/manifests/latest")).status, 405);
    assert.equal((await call("GET", "/v2/_catalog")).status, 404);
    for (const answer of [ping, manifest]) {
      for (const name of ["www-authenticate", "set-cookie", "location"]) assert.equal(answer.headers[name], undefined, name);
    }
    await assert.rejects(call("GET", "/v2/", "other.example.test"));
JS
  grep -q "\"event\":\"tls-leaf-expiring\",\"host\":\"registry.example.test\"" /tmp/proxy.log
  grep -q "\"event\":\"listening\",\"port\":8443,\"host\":\"registry.example.test\",\"prefixes\":\[\"team/app\"\]" /tmp/proxy.log
  grep -q "\"event\":\"request\",\"method\":\"HEAD\",\"strippedCredentials\":true,\"kind\":\"manifest\",\"repository\":\"team/app/web\",\"reference\":\"latest\",\"reason\":\"connect\",\"status\":502" /tmp/proxy.log
  grep -q "\"event\":\"tls-refused\"" /tmp/proxy.log
  if grep -q "Y2xpZW50OnNlY3JldA\|synthetic-" /tmp/proxy.log; then exit 1; fi
'
