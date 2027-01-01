# Support Bot (Lumi)

A Slack assistant written in Go. AI agents build and maintain it; no person reads
the code. So the repository must explain itself: a spec says what each capability
does, a test proves every requirement, and one command says whether a change is
good.

# Change something

1. Find the capability in [specs/README.md](specs/README.md) and read its spec.
2. Change the spec first. Every requirement has an ID such as `RUN-7`.
3. Write the test that names the ID, and see it fail. Then write the code,
   [prove the requirement](#how-to) and, when people or the model see something
   else than before, record the conversations again.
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
  - Code changes only when a person in the channel asked for it, only in projects that a
    person named in the thread or allowed with a press, and only as a draft that the bot
    never merges.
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
| `deploy/` | the Dockerfile, the Compose stack and templates for Kubernetes |
| `.github/workflows/` | the gate on GitHub, and the images that `main` publishes |
| [specs/](specs/README.md) | what each capability must do; `specs/proofs/` holds a break for each requirement |
| `cmd/lumi`, `internal/` | the program |
| `cmd/check` | the gate; `go run ./cmd/check help` lists its parts |
| `e2e/` | the real program against a fake Slack (`fakeslack`), a scripted model (`fakemodel`) and PostgreSQL; `e2e/world` starts it, `e2e/rig` is the same without a process: Slack, database, settings and the helpers to write, press and read, and `e2e/house` puts the running bot into it; `e2e/conversations` plays conversations and compares them with their records |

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

**Run one test.** `go run ./cmd/check test ./internal/run -run TestName`. Each
run starts a database of its own and ends it, so plain `go test` works only for tests
without one.

**Leave nothing running.** The gate ends its containers itself. When it is killed, only
sandboxes of its tests can stay, and the next run removes them. Whoever started the
Docker engine for this work, such as Colima, stops it at the end, but not while
`docker ps` lists a container: other work uses the same engine. An engine that ran
before stays as it is.

**Change what people or the model see.** Search for the old text first: the code, a
test, a proof and a record can each hold it. `e2e/conversations` plays conversations and
writes down all of it: messages, buttons, signs, private notes, and every request to
the model. `recorded/<name>.txt` is the record of one, and `TestConversations` fails on
any difference from it. After a change you meant to make, write the records again and
read in `git diff` whether only that has changed:

    E2E_TRANSCRIPTS=e2e/conversations/recorded go run ./cmd/check test ./e2e -run TestConversations

This run still fails, because it compares with the records from before. For one record
alone run `TestConversations/./<name>`. When no record shows the new text,
add it to a conversation, such as those in `talk`. A new conversation is a function there
and gets its record the same way.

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
needs more than a minute to read or two to write; `InThread`, `InThreadOrSchedule`,
`Attended`, `InName` or `ByPerson` when not every run may have it (see [The states of a
run](docs/architecture.md#the-states-of-a-run)). The model picks a tool by its name
and the first 150 characters of the description, so say there what it is for, or say
it in `Short`. Return data with `tool.JSON`,
or with `tool.Fit` and `tool.FitLists` when it can be too long: they find out how
much fits, so that the answer can say how to go on. Return `tool.NotDone` when a
write certainly did not happen. What the model should do or say after a refusal
stands in the text of the refusal: "Tell the requester …". A tool of a service belongs to the `Tools` of its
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

- Work on a branch and open a pull request into `main` when the gate passes. Never
  push to `main`.
- Workflow files cannot be pushed from every machine. When GitHub refuses yours, say in
  the pull request that this part is **BLOCKED**. The rule of `main` requires the check
  `checks`, so the job of the gate keeps that name.
- Work items live in Linear, team `KAU`, project **Coding Bot**. The skill
  [linear](.agents/skills/linear/SKILL.md) says how to plan, track and link them,
  [refine](.agents/skills/refine/SKILL.md) how one gets ready to start. On a branch
  named after an issue a hook reminds you once to update it.
- What cannot run on your machine is **BLOCKED**. Never report it as passed.
