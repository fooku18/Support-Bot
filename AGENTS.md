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
`Stepwise: true` beside it when one call makes several changes;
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

**Add something else.** The section of [docs/architecture.md](docs/architecture.md) says
how it works and what to write:

| To add | Read |
| --- | --- |
| a question to a person | "Waiting for a person" in [The states of a run](docs/architecture.md#the-states-of-a-run) |
| a kind of run | [The states of a run](docs/architecture.md#the-states-of-a-run) |
| a button, a form, a word that controls, an event of Slack | [Messages and clicks](docs/architecture.md#messages-and-clicks) |
| a command with `!` | [Commands](docs/architecture.md#commands) |
| an integration | [A request](docs/architecture.md#a-request) |
| a request to an address that somebody else chose | [Addresses somebody else chose](docs/architecture.md#addresses-somebody-else-chose) |
| a setting of a workspace, a channel or a connection; a page or a part of one | [Settings pages and API](docs/architecture.md#settings-pages-and-api) |
| a setting of the server, a migration, a goroutine, work that must survive a crash | [Crashes, starts and copies](docs/architecture.md#crashes-starts-and-copies) |
| something that starts by itself | [Runs without a message](docs/architecture.md#runs-without-a-message) |
| more from the store of the TypeScript version | [The import](docs/architecture.md#the-import) |

After a change to recovery, delivery, locks or `effect` also break the running program
with a longer storm, see [Crashes, starts and
copies](docs/architecture.md#crashes-starts-and-copies).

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
