# Code Mode

Mastra Code Mode lets the shared agent combine authorized read tools in a
single TypeScript computation, `execute_typescript`. The channel's
**Code Mode** assignment enables it; it also needs at least one available read
tool other than `web_fetch`. Mastra generates the tool signatures.

The script runs in a separate workload, the **code-mode worker**
(`apps/code-mode`). The agent holds no `isolated-vm`; the worker holds no
credentials, no database, no tool clients and no network route to anything but
the agent's connections. For each script the agent opens one WebSocket to the
worker, and the worker runs the script in Mastra's isolated-vm transport
(`@mastra/isolated-vm`): a fresh V8 isolate per script, disposed of when the
script ends, times out, is cancelled or loses its connection. The script has
no filesystem, network, process, timer or module access. Its only capabilities
are the `external_*` functions of the read tools. esbuild strips the
TypeScript in the worker.

An `external_*` call travels back over the script's connection. The agent
checks the call against the script's tool list, its read budget and the
channel's current authorization, validates the input, runs the read through
the same path as a direct tool call and sends the bounded result back.
Credentials, tool clients and policy stay in the agent.

```text
agent (catalog, policy, reads)            code-mode worker (isolate)
  ── GET /v1/run (WebSocket) ───────────▶  slot taken or 503
  ── start {program, tools, limits} ────▶  fresh isolate
  ◀─ call {id, tool, args} ─────────────   external_* call
  ── result {id, ok, value|error} ──────▶
  ◀─ done {outcome} ────────────────────   isolate disposed, slot freed
```

Limits per script, in
[`code-mode.ts`](../apps/agent/src/mastra/tools/code-mode.ts); the worker
refuses a start that asks for more than its own ceilings
([`protocol.ts`](../apps/code-mode/src/protocol.ts)):

| Limit  | Value  | When exceeded                                                                                              |
| ------ | ------ | ---------------------------------------------------------------------------------------------------------- |
| Time   | 15 s   | `TimeoutError`; also stops a synchronous loop                                                              |
| Memory | 64 MiB | `RangeError: Array buffer allocation failed`, or the isolate is disposed: "disposed … due to memory limit" |
| Stack  | V8     | `RangeError: Maximum call stack size exceeded`, e.g. on recursion                                          |

A script may make at most 50 read calls; further calls are refused. A result
with logs above 48 000 bytes is refused as `OutputLimitError`.

Each `external_*` call resolves to `{ ok: true, data }` with the parsed JSON
of a successful read, or to `{ ok, output }` with the text of a non-JSON
response or of a failed read. GitLab adds `warnings` when `data` is partial:
a full page or a truncated collection. A read that is refused (authorization,
input validation) or cannot run rejects instead. The model-facing copy of the
reply stays out of the script, and the tool description states this shape.

Array buffers count against the memory limit. The stack uses V8's default.

## The worker protocol

Protocol version 1. One agent-initiated WebSocket per script, on
`GET /v1/run`; text frames of JSON, at most 2 MiB each, no compression. A
`result` frame holds at most 512 KiB, and no frame nests objects and arrays
deeper than 64 levels. Each side checks every frame it receives against these
bounds before it acts on it, and encodes what it sends the same way: a value
that does not fit fails the script or the call instead of throwing out of a
handler. A worker frame the agent cannot handle is a protocol violation; the
agent refuses it, closes the connection and keeps running.

| Frame     | From   | Content                                                                                            |
| --------- | ------ | -------------------------------------------------------------------------------------------------- |
| `start`   | agent  | Protocol version, the run ID (32 hex), program, tool IDs, time, memory and output limits           |
| `call`    | worker | Call ID `<run>:<n>`, numbered from 1 without gaps, tool ID and arguments                           |
| `result`  | agent  | Call ID and either `value` or an `error` with name and message                                     |
| `done`    | worker | The script's outcome: result and logs, or an error                                                 |
| `cancel`  | agent  | Stop the script: the worker disposes of the isolate                                                |
| `refused` | either | A reason, then the connection closes: `busy`, a malformed frame or call ID, an unsupported version |

- **Connect:** the agent gives up after 3 s. A worker at its cap answers the
  upgrade with HTTP 503 and queues nothing.
- **Call IDs:** the agent refuses a call ID of another run, a repeated one or
  one that skips a number; the worker refuses a result for a call it is not
  waiting on, including one meant for another connection. Either side then
  closes the connection and the script ends.
- **In flight:** at most 16 calls wait on the agent at once. The worker holds
  up to 64 more in order, so a script that starts all 50 reads together still
  works; beyond that a call rejects in the script. The worker encodes and
  measures each call when the script makes it: a call above 2 MiB, nested
  deeper than 63 levels or not JSON rejects at once, and the calls a script
  has queued or in flight may hold at most 4 MiB together; a call past that
  rejects at once too. A call's bytes count until the agent answers it.
- **Deadline:** the worker disposes of the isolate at the time limit. The
  agent cancels 2 s after it and reports `TimeoutError` if no `done` came.
  The grace is for `done` only: a call that arrives after the time limit is
  answered with `TimeoutError` without a read, and the agent checks again
  that the script has not ended, been aborted or passed its time limit after
  the call's authorization and before the read starts. A read result above
  512 KiB reaches the script as `OutputLimitError` ("read less").
- **Close:** a closed connection, a `cancel` or a refusal disposes of the
  isolate and frees its slot. A finished script frees its slot as soon as its
  isolate is gone. A connection the worker refuses or closes before a script
  started is dropped 1 s later if the agent does not answer the close, so it
  frees its slot then. The worker answers a request whose target is no valid
  path with HTTP 400. An abort or a close between the agent's connect and its
  `start` ends the run at once.

The worker logs one line per script: `code-mode run=<first 8 hex> outcome=<…>
calls=<n> ms=<n>`. It never logs the program, arguments or results. A script
chooses the name of what it throws, so `outcome` is `success` or a fixed error
class (`TimeoutError`, `OutputLimitError`, `RangeError` and other built-in or
Code Mode names); any other name is logged as `Error`. The agent logs a
`refused` reason from the worker only when it is one of the protocol's codes,
else `unspecified`, and ends a script whose call names no valid tool ID.

The worker escapes a script's log line that reads exactly like Mastra's
truncation marker (`[code mode logs truncated]`) before the collector sees it
and restores it afterwards, so only a real truncation counts as one: logging
that text does not make a small script fail with `OutputLimitError`.

## When Code Mode is unavailable

Code Mode needs `CODE_MODE_URL` on the agent. Without it the agent offers no
`execute_typescript`; direct tool calls work as before. If the worker cannot
be reached or every slot is in use, the script fails with `CodeModeUnavailable`
("call the read tools directly instead") and the agent logs
`code mode unavailable reason=<busy|unreachable|connect_timeout|refused>`.
The model then calls the read tools directly. Nothing retries a script.

Neither launcher needs the worker: in Compose the agent's dependency on
`code-mode` is optional (`required: false`), so the agent starts when the
worker exits or stays unhealthy (`up --wait` still reports the failed
worker), and Studio starts without `CODE_MODE_URL` when no worker container
runs, with a warning.

## The worker

| Setting                    | Default | Range   | Meaning                                 |
| -------------------------- | ------- | ------- | --------------------------------------- |
| `CODE_MODE_PORT`           | `9885`  | 1–65535 | HTTP and WebSocket port                 |
| `CODE_MODE_MAX_CONCURRENT` | `8`     | 1–64    | Scripts at once; one more gets HTTP 503 |

`GET /healthz` answers `{"status":"ok","active":n,"capacity":n,"rssBytes":n}`,
with `"closing"` during shutdown. On `SIGTERM` the worker refuses new
scripts and waits up to 20 s for running ones.

The worker refuses to start when its environment holds a credential or a
service setting: every variable the CLI runtime refuses, the agent's service
token, `ADMIN_*`, `NATIVE_PG_*`, `SLACK_*`, `CLI_RUNTIME_*`, `WEB_RUNTIME_*`,
`MODEL_*`, model API keys, and any name ending in `TOKEN`, `SECRET`, `PASSWORD`,
`API_KEY`, `PRIVATE_KEY` or `CREDENTIALS` (also with `_FILE` or `_PATH`). The
refusal names the variables, never their values. `support-agent admin-cli
config-check --role code-mode` runs the same check.

## Runtime requirements

`isolated-vm` is a native addon. Its package ships prebuilt binaries per Node
ABI and platform. Node 26 needs isolated-vm 7; `@mastra/isolated-vm` 0.1.4
asks for 6.2, which does not build on Node 26. The root `package.json` pins
7.0.2 with `overrides`. The image keeps only the binary for its Node and
architecture and runs no install script, so no compiler enters an image.

Node must start with `--no-node-snapshot`, or creating an isolate can crash
the worker. The `code-mode` image's entrypoint and the runtime image's
`code-mode` role pass it, and the worker refuses to start without it. Only the
code-mode workspace installs `isolated-vm`: the `native-answer` image has none.
The worker's T1 tests (`apps/code-mode/vitest.config.ts`) and the agent's,
which start a worker in-process, set the flag themselves.

Locally, Compose runs the worker as the `code-mode` service on an internal
network that only it and `native-answer` join; the agent gets
`CODE_MODE_URL=http://code-mode:9885`. Studio (`scripts/studio.mjs`) joins the
same network when the worker runs.

Code Mode checks the current authorization before a script starts. Each read
call then passes the same channel assignments, service schemas and current
authorization as a direct tool call, so a tool revoked during a script is
refused at its next call. The tool runtime owns service credentials; the
script receives neither credentials nor a filesystem. Return the bounded data
needed for the answer.

Code Mode never offers `web_fetch`, in Slack runs, Studio and channel runs
and in every `WEB_LOOKUP_TAINT_MODE`: a script could otherwise build URLs
from what it read and send them out, up to 50 times. The model reads pages
with a direct `web_fetch` call, under the
[web lookup policy](native-answer.md#web-lookups-after-private-reads). A
channel whose only read is `web_fetch` gets no `execute_typescript`.
`execute_typescript` itself counts as a private tool: calling it latches the
conversation.

Code Mode never runs a query tool of a [remote MCP server](mcp.md#the-reserved-argument-confirmed):
a tool with a reserved `confirmed` argument, or one that an administrator
selected although its name is blocked. Scripts get their own `mcp_call`, which
marks each request with `codeMode: true`; the script cannot set or clear the
mark. The CLI runtime refuses a marked request for such a tool and the script
gets an error that says to call it directly. Only a direct call can ask the
requester to [approve an expensive one](mcp.md#approve-an-expensive-call). A
server's other tools work in scripts.

Clarification (`ask_user`) stays an explicit tool outside the nested read-tool
catalog. See [runtime ownership](native-answer.md#runtime-ownership) and
[development](development.md#agent-boundaries).

## Checks

T1 `apps/code-mode/test` covers the worker: the protocol, its limits, fresh
isolates, cancellation and disconnects, unknown and cross-connection call IDs,
the in-flight bound and the per-run bytes of queued calls, oversized, deep and
unserializable calls and results, a malformed request target, the slot of a
connection that never answers a close, the concurrency cap and the startup
refusal with credential variables. T1 `apps/agent/test/runtime/code-mode.test.ts` runs the
agent's transport against a real in-process worker and against fake workers:
invalid arguments, a revoked assignment, an unreachable, slow or busy worker,
forged, skipped, repeated and cross-run call IDs, the agent's deadline,
calls after the time limit or authorized only after the script ended,
oversized and deeply nested frames (the agent keeps running and serves the
next script), an abort before the start and the direct reads that still work
when Code Mode is unavailable. A successful script leaves a receipt in the
run's actions, `code-mode:<sha256 of the call ID>:<tool IDs>`: the sorted
tool IDs of the reads the script completed, never their arguments or results.
The run's inspection lists it as `codeMode`; T3 `application` checks it for a
script over two MCP servers, and the gateway scenario `service-tools.json`
requires one model-chosen script that completed both a Jira and a Confluence
read and whose answer depends on both. T3 `backup` refuses a worker image with a credential variable and
runs the probe below between the `code-mode` image and the agent's
`native-answer` image on an internal network. `runtime-image.sh` does the same
with the runtime image's `code-mode` role.

## Measuring a worker

`support-agent admin-cli code-mode-probe` measures a running worker without
credentials or tools. Run it where `CODE_MODE_URL` reaches the worker, for
example in the agent's pod:

```sh
support-agent admin-cli code-mode-probe            # CODE_MODE_URL from the environment
support-agent admin-cli code-mode-probe --url http://code-mode:9885 \
  --callbacks 100 --hold-mb 48 --hold-ms 3000 --expect-capacity 8
```

It runs one script that makes `--callbacks` (default 100) sequential calls of
a synthetic `echo` tool and times each round trip inside the isolate: it
passes when the p95 is at most 25 ms. Then it checks that `/healthz` advertises
`--expect-capacity` slots (default 8), waits for an idle worker, starts that
many scripts that each hold `--hold-mb` MiB (default 48, at most 64, the
isolate limit) for `--hold-ms` ms, waits until
`/healthz` shows every slot taken and starts one more. That one must be
refused as busy, with the worker's HTTP 503, within 1 s: a timeout or a network
error does not count. A health read that times out meanwhile is retried until
the step's deadline, and the probe stops polling whatever happens. It records
the worker's peak RSS and prints one JSON object (`pass`, `overhead.p50Ms`,
`p95Ms`, `maxMs`, `concurrency.capacity`, `expectedCapacity`, `saturated`,
`extraRefused`, `extraRefusal`, `peakRssMiB`) and exits 0 when both parts
pass. The scripts fill the worker for a few seconds:
run it when the worker is otherwise idle. To size the worker's memory limit,
run it with `--hold-mb` near 64 (see
[the Code Mode worker](kubernetes-runtime.md#code-mode-worker)): the isolate
limit is approximate, so measure the peak rather than trust the estimate.
