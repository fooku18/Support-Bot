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
3. Write the test that names the ID, and see it fail. Then write the code.
4. Run `go run ./cmd/check`. It needs only Go and Docker. When it passes, the
   change is good; when it fails, the message says what to do.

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
- Workflow files cannot be pushed from every machine. Put a changed workflow
  into `deploy/ci/` and say so in the pull request.
- Work items live in Linear, team `KAU`, project **Coding Bot**.
- What cannot run on your machine is **BLOCKED**. Never report it as passed.
