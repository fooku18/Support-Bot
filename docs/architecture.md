# Architecture

One Go binary, `lumi`, and one PostgreSQL database. Everything the server must
remember is in the database; its disk is scratch space.

```mermaid
flowchart LR
    Slack <-->|Socket Mode, Web API| Lumi
    Browser[Settings UI, webhooks] --> Lumi
    Lumi[lumi serve] <--> DB[(PostgreSQL)]
    Lumi --> Model[Model providers]
    Lumi --> Services[GitLab, Atlassian, Datadog, ...]
    Lumi <-->|bundles, commands| Sandbox[lumi sandbox, one per thread]
    Sandbox --> Proxy[lumi egress] --> Hosts[Allowed build hosts]
```

| Command | Runs | Holds credentials |
| --- | --- | --- |
| `lumi serve` | Slack intake, agent, tools, settings UI | yes |
| `lumi migrate`, `lumi import` | schema changes, settings of the TypeScript version | yes |
| `lumi ask` | one request on the terminal, with its trace | yes |
| `lumi sandbox` | daemon in the coding sandbox container | no |
| `lumi egress` | allowlist proxy of the sandboxes | registry login only |

## Packages

`internal/` in layers. A package may import only lower layers; `cmd/check`
enforces it from [boundaries.json](boundaries.json).

| Layer | Packages | Owns |
| --- | --- | --- |
| 6 | `app` | wiring: the only place that knows every package |
| 5 | `bot`, `ui` | Slack events, commands and messages; settings UI, API, webhooks |
| 4 | `run`, `coding` | the agent loop, conversations, recovery; plans, sandboxes, publication |
| 3 | `integrations/...`, `codemode`, `mcp` | tools and the services behind them |
| 2 | `tool`, `effect`, `access` | the only ways to call a tool, write once, and prove authority |
| 1 | `settings`, `slackapi`, `llm`, `db` | stored settings, Slack and model clients, database |
| 0 | `redact`, `netguard`, `secretbox`, `cron`, `spec`, ... | helpers without state |

## The four gates

The properties that must hold everywhere have one implementation each, and the
types leave no way around it.

1. **Permit.** `access.Guard` checks the current workspace, channel, member and
   source message, and returns a `Permit`. No other package can build one.
   `slackapi` posts and `tool.Dispatcher` take a Permit that is a few seconds
   old at most and names the same subject.
2. **Dispatcher.** `tool.Dispatcher.Call` is the only caller of a tool. It takes
   the permit, checks the assignment and the plan, latches private data against
   later web lookups, bounds the result and redacts secrets.
3. **Effect.** `effect.Once` records a write as started, runs it and records the
   outcome. A write that was started and never confirmed is reported as
   uncertain and is not run again.
4. **Vault.** `settings` decrypts a credential only for the integration that
   uses it, and `llm` never sees one from a tool.

## A request

1. A Slack event is stored in `slack_events`, then acknowledged. Handling it is
   idempotent, so an event that was cut off is handled again at the next start.
2. `bot` turns it into a command, an answer to a question, a correction or a new
   run. A run is a row with a unique event key.
3. `run` works on it: build the request, call the model, store the step, call the
   tools, store each result. State changes and messages commit together.
4. The answer is stored, then posted once through `effect`.

**Restart.** One process works at a time; a PostgreSQL advisory lock decides
which. A shutdown stops after the current write. At the start every unfinished
run continues from its last stored step: reads run again, a write that was
started is reported to the model as uncertain. There is no drain and no fence.

## Coding

The server clones a project with its own credential and hands the sandbox a Git
bundle. The sandbox hands back a bundle of its changes. The server checks the
tree, commits it as its own and pushes with a lease. After every run the
sandbox's changes are also kept as a bundle in the database, so a sandbox can be
deleted at any time. The sandbox never sees a credential.

## Code Mode

Model-written TypeScript runs in QuickJS compiled to WebAssembly, inside the
server: 64 MiB, 15 seconds, no file, network or environment access. A script can
only call the read tools of its run, through the dispatcher.
