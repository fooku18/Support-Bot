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
| 8 | `app` | configuration and wiring: the only place that knows every package |
| 7 | `bot`, `ui` | Slack events, commands and messages; settings UI, API, webhooks |
| 6 | `coding` | plans, sandboxes, publication |
| 5 | `run` | the agent loop, conversations, recovery, delivery |
| 4 | `integrations/...`, `codemode`, `mcp` | tools and the services behind them |
| 3 | `tool` | what a tool is, and the only way to call one |
| 2 | `access`, `effect` | who may do what now, and the only way to post; writing once |
| 1 | `db`, `settings`, `slackapi`, `llm` | database, stored settings, Slack and model clients |
| 0 | `render`, `redact`, `schema`, `secretbox`, `keyed`, ... | helpers without state |

## The four gates

The properties that must hold everywhere have one implementation each, and the
types and package boundaries leave no way around it.

1. **Guard.** `access.Guard` checks the current workspace, channel, member and
   request message. Its `Post` and `Update` do that before they write, and only
   `access` may import the package that writes to Slack.
2. **Dispatcher.** `tool.Dispatcher.Call` is the only caller of a tool, because a
   tool's function is private to `tool`. It asks the guard, checks the input,
   latches private data against later web lookups, bounds the result and redacts
   secrets.
3. **Effect.** `effect.Store.Once` records a write as started, runs it and records
   the outcome. A write that was started and never confirmed is reported as
   uncertain and is not run again, unless a look at the target proves that it
   never happened. A tool with `Writes: true` always runs through it.
4. **Vault.** `settings` decrypts a credential only for the integration that
   uses it, and `llm` never sees one from a tool.

## A request

1. A Slack event is stored in `slack_events`, then acknowledged. Events of one
   thread are handled in order. Handling is idempotent, so an event that was cut
   off is handled again at the next start.
2. `bot` turns it into a control, an answer to a question, a correction or a new
   run. A run is a row with a unique event key.
3. `run` works on it: build the request, call the model, store the step, call the
   tools, store each result. State changes and messages commit together.
4. The answer is stored, then posted once through `effect`.

**Restart.** One process works at a time; a PostgreSQL advisory lock decides
which. A shutdown stops after the current write. At the start every unfinished
run continues from its last stored step: reads run again, a write that was
started is reported to the model as uncertain. There is no drain and no fence.

## The states of a run

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> working
    working --> asking: a tool asks a person
    asking --> waiting: the question is in the thread
    waiting --> working: answered
    working --> answered: answer, notice or "Stopped."
    answered --> done: posted, or withheld
    waiting --> done: a new request took its place
    working --> done: withdrawn, or no access
    queued --> done: stopped while another run was ahead
```

- `run.Engine` moves a run forward, one per conversation at a time. Every
  update names the state it expects, so an engine that was overtaken by a person
  changes nothing (`errMoved`) and reads the run again.
- Whoever changes a run together with anything else locks its conversation
  first: people through `run.Lock`, the engine through `store.locked`. Another
  order deadlocks.
- People act through `run.Lock`, which locks the conversation and its runs in
  the transaction that also closes the Slack event. It holds every control:
  cancel, stop, answer, correct, try again, withdraw. After the commit
  `Engine.Interrupt` cancels the context of the run, which ends the model request
  and lookups; a write is finished first.
- A run in `waiting` has no goroutine and no slot. A mention ends it; a run of
  another kind stays queued behind it.
- **Asking a person.** A tool built with `tool.Asking` returns a question instead
  of a result. The engine stores and posts it once, and calls the tool's second
  function with the answer. `ask_user` is the first one; an approval is another.
- **Kinds.** `run.Start.Kind` says what started a run, and the table in
  `internal/run/kinds.go` what may happen to it: offer to try again, ask, take
  corrections, get tools with `Writes: true`, end an open question. Only a
  mention gets such tools and ends questions, so a new kind changes nothing
  outside and waits behind a question until the table says otherwise. A new kind starts with `run.Accept` in the transaction that
  records its cause, with an event key that names the cause. A run that ends
  without a post is closed with `Engine.close`, as one without access is today.

## Messages and clicks

`bot.Receive` stores what concerns the bot and acknowledges it; `handle` works
through a thread in order. A handler decides inside one transaction and returns
`Then`: conversations to wake, runs to interrupt, a private note, work for
afterwards. A handler that fails is tried five times, then `giveUp` closes the
event.

| To add | Place |
| --- | --- |
| a word or command | `read` in `internal/bot/message.go` recognises it, `controlled` or `message` in `requests.go` acts |
| a reply without a mention that needs a decision first | the last lines of `reply` in `requests.go` |
| new messages in a channel | `delivery.kind` in `message.go`, which drops them today |
| a button | `Bot.OnClick(name, action)`; the action ID may carry a suffix after `:` |
| a form | `Bot.OnForm(callback, form)`; its reply is what Slack shows, within 2.5 seconds |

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
