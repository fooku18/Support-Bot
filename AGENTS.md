# Support Bot (Lumi)

A Slack assistant written in Go. AI agents build and maintain it; no person reads
the code. So the repository must explain itself: a spec says what each capability
does, a test proves every requirement, and one command says whether a change is
good.

This is the branch `go`, the rewrite of the TypeScript application. Until the
cutover the TypeScript tree stays next to it as the reference for behaviour. Do
not change it; port from it or drop it.

# Change something

1. Find the capability in [specs/README.md](specs/README.md) and read its spec.
2. Change the spec first. Every requirement has an ID such as `RUN-7`.
3. Write the test that names the ID, and see it fail. Then write the code, and
   [prove the requirement](#how-to).
4. Run `go run ./cmd/check` in the background. It needs only Go and Docker. After a
   change in one package it takes about a minute, the first time and on a busy
   machine up to 15. When it passes, the change is good; when it fails, the message
   says what to do.

# Rules

- The spec wins over the code. If they disagree, one of them has a bug.
- Weakening a requirement, a test or the gate is a commit of its own that says
  why.
- These properties hold everywhere, and no change may weaken them:
  - Access is checked again before every tool call and every Slack post.
  - An uncertain write is never repeated after a crash.
  - Credentials never reach the model. Secrets in tool output are redacted.
  - Private data cannot leave through a web lookup.
  - A code change needs a plan the requester confirmed.
- Prefer the standard library, one service and no setting. A new dependency, a
  new service or a new setting needs its reason in
  [docs/decisions.md](docs/decisions.md).
- No code comments, except those a tool requires. Names and specs explain.
- A released migration is never edited. Add a new one.

# Where things are

| Path | Holds |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | packages, their layers, and how a request runs |
| [docs/decisions.md](docs/decisions.md) | why it is built this way |
| [docs/operations.md](docs/operations.md) | everything an operator needs: settings, start, logs, deploy, backup, credentials, network |
| [docs/cutover.md](docs/cutover.md) | how a deployment of the TypeScript version moves to this one |
| `deploy/` | the Dockerfile, the Compose stack, templates for Kubernetes, and in `deploy/ci/` the workflows |
| the rest of `docs/`, `apps/`, `tests/`, `scripts/` | the TypeScript version; a file goes when its capabilities are done |
| [specs/](specs/README.md) | what each capability must do; `specs/proofs/` holds a break for each requirement |
| `cmd/lumi`, `internal/` | the program |
| `cmd/check` | the gate; `go run ./cmd/check help` lists its parts |
| `e2e/` | the real program against a fake Slack (`fakeslack`), a scripted model (`fakemodel`) and PostgreSQL; `e2e/world` starts it, `e2e/rig` is the same without a process: Slack, database, settings and the helpers to write, press and read, and `e2e/house` puts the running bot into it; `e2e/parity` holds conversations with a record of what both versions make of them |

# How to

**Write a test.** Begin it with `t.Parallel()` and claim its requirements with
`spec.Covers`. Other work may take every processor of the machine, so no test may
depend on how long something takes:

- Wait for a state with `rig.Eventually`, never for a time. A limit of your own
  comes from `patience.For`.
- To do something while the model works, hold it: `resume := model.Pause()`.
- Advance `rig.Clock` instead of sleeping. Code with timers and no network runs in
  `testing/synctest`.
- `patience.Work` measures processor time, for a test that something is not slow.

For a sandbox take `boxes.New`: it runs as a process on a small program, without
Docker. A test that needs the Docker engine goes into a file tagged
`//go:build linux && docker`; only those get its socket. Do not skip a test: the
gate counts a skipped one as failed.

**Run one test.** `go run ./cmd/check test ./internal/run -run TestName`. Tests
that need no container also run with plain `go test` once the gate has started
its database.

**Change what people or the model see.** `e2e/parity` plays conversations and
writes down all of it: messages, buttons, signs, private notes, and every request to
the model. `recorded/<name>.txt` is what both versions made of one: a line begins with
`-` when only the TypeScript version has it and with `+` when only this one has it.
Above each difference stands `@`, the requirement that decided it, or the spec that
lists it under "Dropped", and the reason. What differs everywhere is a rule in
`decided.go`. `TestConversations` fails on anything else. After a change you meant to
make, write the records again, then give every bare `@` its reason:

    E2E_TRANSCRIPTS=<an empty folder> go run ./cmd/check test ./e2e -run TestConversations
    go run ./e2e/parity/merge <that folder>

A new conversation is a function in `e2e/parity`, such as those in `talk`. It needs the
TypeScript version once, from its checkout and its images `support-agent/<role>:go-baseline`.
That version refuses requests when many come at once, so play two at a time, and one
that was refused again:

    E2E_BASELINE=<checkout> E2E_TRANSCRIPTS=<another folder> go test ./e2e -run TestBaseline/conversations -parallel 2
    go run ./e2e/parity/merge <the first folder> <the other folder>

**Prove a requirement.** Add the smallest edit that breaks it to
`specs/proofs/<PREFIX>.json` and run `go run ./cmd/check prove <ID>`. The gate
applies the edit to a copy and insists that the requirement's test fails, by an
assertion and not by hanging. It replays a proof again when the proof, the file it
breaks or the file of its test has changed. `prove` without an ID replays all of them:
do that after a change to a helper of many tests, a move of code or a large merge, and
before a release.

**Repair the gate.** It stops after the first group of checks that fails and says
what to do. A test that failed and then passed alone still fails the gate, because it
depends on the time, the load or another test: repair the test. `go run ./cmd/check
report` lists such tests, and the slowest tests and proofs. The tests of the gate itself
are in `cmd/check/refusals_test.go`; the module under `testdata/sample` holds what it must
refuse.

**Add a tool.** Write it with `tool.New` in the package of its integration, see
`internal/integrations/slacktool`. `Writes: true` when it changes something
outside, and then only a request by mention gets it (`internal/run/kinds.go`);
`Approved: true` beside it when nothing changes before the requester pressed a
button under the exact change, and then a request without a mention gets it too;
`Public: true` only when it cannot bring private data into the conversation;
`Always: true` when the model must have it without searching; `Longest` when it
needs more than a minute to read or two to write; `InThread`, `Attended`, `InName` or
`ByPerson` when not every run may have it (see [The states of a
run](docs/architecture.md#the-states-of-a-run)). The model picks a tool by its name
and the first 150 characters of the description, so say there what it is for, or say
it in `Short`. Return data with `tool.JSON`,
or with `tool.Fit` and `tool.FitLists` when it can be too long: they find out how
much fits, so that the answer can say how to go on. Return `tool.NotDone` when a
write certainly did not happen. A tool of a service belongs to the `Tools` of its
integration, one of the bot itself to `own` in `internal/app/tools.go`. Scripts of
Code Mode can call every read of a connection that is not `Public`;
`Request.Script` tells a tool about it.

**Ask a person.** Build the tool with `tool.Asking`: its first function returns
the question or nil, its second one runs with the answer in `Request.Answer`,
hours or a restart later. When a yes lets something happen, set `Question.Press` to
the button that says so and `Question.Otherwise` to what the model reads after
anything else: the second function then runs only after the requester pressed it. Set
`Question.Holds` when a mention shall answer the question instead of ending it.
For a button or a form of its own see [Messages and
clicks](docs/architecture.md#messages-and-clicks). A script cannot wait for a
person, so there a call with a question is refused.

**Add a command.** One file in `internal/bot` with a function that calls
`Bot.OnCommand`, and its call in `addCommands` in `commands.go`. `threads.go` is the
smallest example. `Name` may have two words, `Args` is what the list of commands
shows behind it; without `Args` the command takes no text. `Members: true` when
only full members may use it, which every change of settings needs. `Do` reads and
checks and returns the change as `Work`; `ErrUsage` answers with the syntax. Confirm
a change with `confirmation`, tell the sender alone with `tells`. Text of a person or
a service goes into `literal`, `render.Plain` or through `render.Escape`. See
[Commands](docs/architecture.md#commands).

**Add a section to `!config`.** One file in `internal/bot` with a function that
calls `Bot.OnConfig`, and its call in `addCommands`; a package above `bot` calls it
on the finished bot. The function gets the channel and returns a `Part`: a line for
the answer of `!config`, a warning, and tools that are no connection, such as the
servers of another kind, which `!help` and `!config` then count and name. What the
settings pages change is not changed in Slack.

**Add an integration.** A package under `internal/integrations` that returns one
`tool.Integration`, listed in `integrations` in `internal/app/tools.go`. Its `Kind`
describes the fields an administrator fills in, which is all that checking,
storing and showing them needs; `About` says in one line what a channel gets from
it, and `Ask` is a question to try for `!help`. `Tools` gets a connection with its
credential and returns its tools. `Probe` asks the service whether it accepts the credential and
returns `tool.Refused` only when it does not, or `tool.PartlyRefused` when the rest
of the connection still works. Talk to the service with `rest.Client`: it keeps
the credential in the API of the service, waits when it is asked to and explains
errors; its `Open` reads an answer of any size as a stream. Return its `Lacks`
when an answer has no place for what was asked for, so that it does not look like
"nothing found". A service that speaks MCP is reached with `mcp.Server`. What an
integration remembers between calls, such as a list it reads now and then,
belongs into `tool.Kept`: it starts empty when the settings or the credential
change. Test with `rig.Use`, which gives the connection to a channel and calls its
tools as a run does, against a fake server with answers in the shape of the real
service: `fakehost.New` gives a client that reaches it under the real host name, and
`e2e/fakemcp` stands in for a server that speaks MCP. What an operator has to
prepare goes into [docs/operations.md](docs/operations.md).

**Add a setting.** A column in a new migration, a field in `settings.Defaults`,
`Choices` or `Channel`, and its check in `internal/settings`. For all connections it
is a field in `settings.Connection` and its column in `connectionColumns`. A change
goes through a function there that records it with `settings.Record` in the same
transaction.

**Take over more from the TypeScript version.** One function in
`internal/settings/legacy`, listed in `records`, that reads the old rows with `each`,
writes them with `put` and reports with `comes`, `stays` and `then`. Join
`installations` and `channels`, because old rows can outlive both. Move its tables from
`staying` to `taken` in `rest.go`, change `testdata/report.txt`, and test with `both`,
which runs on both old stores. A new kind of connection comes over by itself. See
[The import](docs/architecture.md#the-import).

**Add a page or a section.** One file in `internal/ui` and a template of the same
name, like `trustedbots.go` and `trustedbots.html`. An `add…` function, called in
`New`, names the addresses, each with who may use it: `u.on("POST /…", member, f)`.
`u.addCard(page, template, load)` puts a section below an existing page (`defaults`,
`channel-settings`, …) and `u.link` a page into a menu. `f` gets a `visit` with the
session, the workspace of the address and the parsed form. It ends with `v.show`
for a page, `v.done` after a change, or `v.again(err, page)`, which shows the page
with the reason; there the template fills its fields with `.Typed`. Use the parts in
`parts.html`, `confirm` for whatever loses something, and no script or inline style:
the browser refuses both. The same change for scripts is a route in `api.go`.

- A tab of a channel is `u.link(ofChannel, …)`, a handler that ends with
  `u.showChannel(v, "schedules", fill)`, and the template `channel-schedules.html`; see
  `triggers.go`. `showChannel` takes its data from a field of `channelPage`.
- A new name in a path, like `{id}`, also goes into `pathNames` in `visit.go`, so that
  text that cannot be an ID answers 404 before the handler sees it.
- What only people of the channel may change has the role `member` and calls
  `v.editor` or `v.mustBeInChannel` before every change (`triggers.go`). Both ask Slack
  each time, and administrators pass. `v.lockedOut` returns the reason for a page that
  is shown without its buttons.
- A form that changes what a colleague may have changed too carries a fingerprint of
  what the person saw (`saveDefaults`; `retype` when a refused save keeps the text).
- People are shown with `u.people`, which asks Slack for all names at once.
- A secret that is shown once is part of the answer to the form, without a redirect
  and never in `v.done`, whose text goes into a cookie. What it belongs to is removed
  again when that answer cannot be sent (`addTrigger`).

Test with `signedIn(t, …)`, `open` and `submit` in `internal/ui/browser_test.go`.
`TestWhatAMemberMayDo` lists every address that changes something. Add an entry with
`hostile` text to `furnish`: the tests that follow every link then check the page.
Look at each page once, on a phone's width and in dark mode too. With
`LUMI_TEST_PAGES=<an empty folder> go test ./internal/ui -run TestName`, every page
the test opens is a file there, and `….after.html` the answer to a form.

**Add a setting of the server.** One line in `variables` in `internal/app/config.go`
or, for the proxy, `egress.go`, with its check, so that `lumi check` finds a wrong one.
Name it in `docs/operations.md`, in `docs/cutover.md` when it takes the place of an old
one, and in `deploy/.env.example`; a test insists on the first and the last.

**Start a goroutine.** With `crash.Group`, or with `keep` in `internal/app/app.go` for
work that lasts as long as the process. A panic after a bare `go` ends the bot for
everybody, see [Crashes, starts and copies](docs/architecture.md#crashes-starts-and-copies).

**Add a migration.** A new file in `internal/db/migrations`, its number the highest
plus one. All new ones run in one transaction before the new version starts, while the
version before still works and may come back later. So a migration adds: a table, a column that
may be null or has a default. It drops or renames only what the version before no longer
uses. No statement that refuses a transaction, such as `create index concurrently`, and
nothing that holds a busy table for long. There is no way back but a later migration. A
table with content of conversations also belongs into `run.Forget`, one with open work
into an `Abandon`.

**Break the running program.** `e2e/chaos` runs many threads at once while the
process is killed, PostgreSQL goes away, and Slack, the model and GitLab fail or lose
answers. Then it checks that every request has one answer or one notice, that no write
happened twice and that nothing is left open. The gate runs one short storm. Run
another, or a longer one, after a change to recovery, delivery, locks or `effect`:

    LUMI_CHAOS="seed=7 lives=20 storm=40s" go run ./cmd/check test ./e2e/chaos -run TestManyThreads

The same seed brings the same requests and faults; when they meet depends on the
machine, so repeat a seed that failed a few times. `kills=off` keeps one process alive
and notes its live heap, `coding=off` leaves out the coding run. A new kind of request
belongs in `lives.go`, what must hold for it in `verdict.go`.

# Public content

This repository is public: code, tests, docs, commit messages, branch names and
pull requests. Use placeholders for everything that belongs to a deployment:
`T0123456789`, `C0123456789`, `#alerts`, `example.com`, `group/project`, "a
colleague". That covers company names, internal hosts, Slack IDs, channel names,
people, and the content of incidents and messages. Search the diff and the text
for them before every push.

Credentials never go into files, logs, commits or issues. An agent never types,
reads or prints one. Tests use synthetic values and fake services.

# Branches, issues and releases

- Work on a branch and merge into `go` when the gate passes. Never push to
  `main`.
- Workflow files cannot be pushed from every machine. Change them in `deploy/ci/`
  and say in the pull request that somebody has to copy them to `.github/workflows/`.
- Work items live in Linear, team `KAU`, project **Coding Bot**.
- What cannot run on your machine is **BLOCKED**. Never report it as passed.
