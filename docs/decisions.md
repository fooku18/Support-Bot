# Decisions

Newest last. A decision is changed by a new entry that names the old one.

## D1: One process instead of eight services

The TypeScript version ran the Slack adapter, agent, settings service, tool
runtime, Code Mode worker, two egress proxies and a proxy for MCP. Most of its
code moved data and authority between them. One process checks authority where it
is used and needs no internal tokens, sync or contract versions.

What the split protected is kept by types ([the four gates](architecture.md#the-four-gates)).
Lost: a bug that runs foreign code in the server reaches every credential. The
two places that run foreign code are outside: scripts run in WebAssembly,
repository code in the sandbox.

## D2: PostgreSQL only

SQLite stays readable for the settings import. One backend halves the storage
tests, and recovery needs PostgreSQL's locks.

## D3: Restart instead of drain

Every step is stored, so a restart continues every run. The deploy fence, the
eleven-minute stop window and the list of runs that survive a deploy are gone.
Users see a short pause instead of a refusal.

## D4: Code Mode inside the server

QuickJS-NG's own WebAssembly build runs under wazero. Tried on 2026-12-22: an
endless loop, unbounded memory and recursion, a script that waits forever, and
attempts to read files and the environment are all contained. Twenty pages of
half a megabyte are fetched, grouped and sorted in 1.6 seconds. Plain
computation is about ten times slower than V8; scripts combine reads, they do
not compute. A script starts in 40 ms.

## D5: Git bundles instead of a mirror on disk

The agent kept a second copy of every checkout and synchronized it after every
command. A bundle carries the same trees, is checked by Git itself and fits in a
database row. The server needs no volume.

## D6: Fewer settings

A feature is on when what it needs is configured. Switches that only staged a
rollout are gone: follow-ups, webhooks, merge request status, digests, mentions,
review comments, drafts, the web lookup policy's log mode.

## D7: Dependencies

| Module | Why not the standard library |
| --- | --- |
| `jackc/pgx` | PostgreSQL driver |
| `coder/websocket` | Socket Mode |
| `tetratelabs/wazero` | WebAssembly for Code Mode |
| `evanw/esbuild` | removes types from Code Mode scripts |
| `modernc.org/sqlite` | reads the old settings file, import only |
| `go.yaml.in/yaml` | Kubernetes templates |

Tools of the gate: `staticcheck`, `govulncheck`.

## D8: Model settings keep their names, and one hash guards Claude's thinking

`MODEL_CATALOG`, `MODEL_DEFAULT_KEY` and the `NATIVE_ANTHROPIC_*`,
`NATIVE_OPENAI_*` and `NATIVE_VERTEX_*` variables work as in the TypeScript
version, so an operator copies them. Only the connections the catalog uses need
credentials.

Newer Claude models refuse thinking whose preceding instructions, tools or
messages changed. The beta setting that lets the API drop such thinking is not
passed on by every gateway, and it hides mistakes. So each thinking block is
stored with a hash of what was in front of it, and is sent only while that hash
still matches. The hash covers every reason for a change: new instructions, a
tool found later, a shortened history, a deleted file.

## D9: Messages are stored as `json`, not `jsonb`

`jsonb` reorders keys, rewrites numbers and refuses a NUL character, which a
model or a tool can produce. A step that cannot be stored would be repeated for
ever. Nobody searches inside these columns.

## D10: A page reader with three settings

Claude does not take video, so a second model watches it: a Gemini model behind
`PAGE_READER_MODEL` and `PAGE_READER_API_KEY`, with `PAGE_READER_BASE_URL` for a
gateway. It is on when model and key are set, and the server does not start with
only one of them (D6). They replace the `NATIVE_WEB_FETCH_*` settings, because
the same model is meant to read web pages.

## D11: PDFs are counted by our own reader

A provider refuses the whole request, and so every later one of the thread, for
an encrypted PDF or one with too many pages. Both must be known before the file
is stored. `internal/pdf` reads only the page tree, never content, and bounds
what it unpacks. A PDF library would add text, fonts and pictures, all of it
code that parses files from strangers. What the reader gets wrong is caught when
the provider refuses the request (FIL-18).

## D12: Our own client for MCP, with the handshake

A tool needs little of MCP: list the tools of one address, call one, read the
answer as JSON or as an event stream. That is 400 lines on the standard library.
They keep the credential at that address, bound every answer and explain errors
like every other service.

The client asks for version 2025-06-18, the newest one in which a stream ends
with the answer: from 2025-11-25 a server may close it early and expect the client
to come back for the rest. Version 2026-07-28 drops the handshake and sessions. The
[specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
lets servers speak both: such a server answers our handshake and serves us as
before, whatever it prefers. One that speaks only the new version refuses the
handshake with status 400 or 404 and one of the codes -32020, -32022 and -32601;
the client turns them into a message that names both sides' versions. Supporting it
means `_meta` in every request and the headers `Mcp-Method`, `Mcp-Name` and
`Mcp-Param-*`, and belongs into `internal/mcp` once a server needs it.

## D14: Types are removed in a process of its own

This adds to D4. esbuild cannot be stopped, and its parser needs exponential time
for some programs: 18 nested conditionals in 170 bytes take two seconds, 40 take
months. Deep nesting overflows its stack, which ends the whole process. It also
computes constants: an `enum` of 700 bytes whose values double took 4.6 GiB. So
the server starts its own binary again for each script, with an empty
environment, to remove the types. It is killed after 5 seconds, and Linux gives
it no more than 64 MiB on top of what a Go program needs. That costs 10 ms per
script.

Lost: the server must be allowed to start itself, which a container is. On other
systems than Linux the memory of that process has no limit.

## D16: One proxy, for sandboxes only

The TypeScript version sent every request of the bot through one of three more
proxies. The server now connects directly. What the proxies protected is kept like
this: a sandbox still has `lumi egress` as its only way out; an address somebody else
chose is checked in `internal/netguard`, at the moment of the connection; a credential
is only used for the host it was stored with. Lost: a stolen credential of the server
could be sent to any host, where the old proxies knew only a few. An operator who
wants that back runs a second `lumi egress` for the server and names it in
`HTTPS_PROXY`; a NetworkPolicy alone knows addresses, not hosts.

`lumi egress` also holds the login of the private image registry, which was a proxy of
its own. It answers for that one registry with a certificate only the sandboxes trust,
and cannot read any other tunnel.

## D17: New names for the allowed hosts

`EGRESS_HOSTS` and `EGRESS_INTERNAL_HOSTS` replace `EXECUTOR_EGRESS_HOSTS` and
`EXECUTOR_EGRESS_RUNTIME_HOSTS`, against the rule of D8, because they mean something
else: an entry can name a port, and only a host in the second list may have a private
address. Before, whoever controlled the DNS of a listed host could point it into the
operator's network.

`REFUSED_DESTINATIONS` replaces `MCP_DENY_CIDRS` and `MCP_MESH_ROUTED_HOSTS` and holds
for web pages and links too. The `REGISTRY_PROXY_*` settings keep their names.

## D18: A model of the catalog decides about messages without a mention

`THREAD_REPLY_MODEL` names the entry of `MODEL_CATALOG` that decides whether a
message without a mention is meant for the bot. Without it the default model does,
so nobody has to set it. It replaces a classification service and its three
settings. Of 147 real messages that were not for the bot, the service would have
answered 19, Claude Sonnet 1, and the smallest models 10 and 17. A decision takes
about a second and 1,300 tokens, and is recorded like any other model request,
with the purpose `decide`.

`REANSWER_LADDER` orders the models of the catalog by strength, which nothing else
knows. The buttons for another model after a vote need it; without it the bot
offers the same model and more thought.

Lost: a decision about an alert costs more than the classifier's. At most 200
decisions in an hour and channel bound that.

## D20: A sandbox can be thrown away

The TypeScript version kept the disk of an idle sandbox for two days, compared a
second copy of every checkout after each command and repaired Docker's store after a
bad stop. Most of its code and its worst waits came from that. Now a sandbox has no
state that matters: the changes are stored after every run (D5), and the next sandbox
begins with them. With 40,000 files a command waits 40 ms for all this instead of 20
seconds, storing takes 0.3 seconds and a new sandbox is ready after 6. Lost with it: images, containers, installed dependencies and
git-ignored files. Downloaded packages are kept apart for the next sandbox of the same
project, so an install runs again but downloads little. A cache is shared only between
channels that may read every project it was used for, because its content is written by
those projects' code.

## D21: Secrets in files are shown as markers

A model that reads `[redacted]` and edits the file writes `[redacted]` into it. A model
that reads the secret has it. So a file is shown with `[secret-…]` in place of each
secret, ten hex digits of a keyed hash of it: the same secret has the same marker
everywhere, which also shows that two files hold the same one. An edit works on the
text the model saw, and the server puts the secrets back before it writes. The markers
of a thread are kept in memory and found again by reading the file. Only files count, not
output, where a secret can be cut off. A marker nobody knows is refused, and so are a
command with a marker and a new `[redacted]`. A random-looking secret read once is hidden
in everything the thread shows afterwards, also where nothing around it says what it is,
until the server restarts.

A marker works only in the project its secret was read in, because a thread can hold
projects that different people may read. What a command copies is seen when the change is
published: a secret of another project is refused, and any other value that looks like
one and is new to the project needs a reason, because only the model knows whether it
made the value up for a test. A gate that always refused such values would hold back
every change of a test with a fake key.

A command can still print a secret in a form nobody recognizes, encoded for example.
That is why no credential of the operator is in a sandbox at all: what can leak is what
the repository holds, to people who can read the repository.

## D22: Two runtimes, chosen by what is configured

Sandboxes are pods when `SANDBOX_POD_TEMPLATE` is set and Docker containers when
`SANDBOX_NETWORK` is. The template is the operator's, because storage, nodes and the
runtime class are theirs; the server refuses one that would open the host. It speaks
the API directly, four calls on two kinds of objects.

Docker is for development. Docker inside the sandbox needs `SYS_ADMIN` under both, which
gVisor contains and runc does not. With runc every command of a sandbox can become root in
it through its own Docker, mount `/proc` once more and write the settings of the machine's
kernel: it can take over the machine. The server needs the Docker socket as well.

The daemon listens on port 17080, not on 8080 as before, because every service of a
repository shares the network of the sandbox and 8080 is what many of them want.

## D23: The browser is driven from Go

A screenshot and a video take a dozen DevTools messages over a pipe, so the daemon sends
them itself. The image still has Playwright's Chromium and `playwright-core`, for
scripts of the model that click through a page.

The image has what most repositories expect: Git, Docker with Compose and Buildx, Node
with npm, pnpm and yarn, Go, Python, Task, make, jq, ripgrep, curl and ffmpeg. Anything
else runs from its own image with `docker run`. There is no SSH client, because port 22
is closed and a clone over SSH should fail at once.

## D24: One run from the plan to the merge request

The TypeScript version started a second run when the plan was confirmed, and a third
when a model handed over, each with a file, a journal entry and a recovery of its own.
Now a run asks before every step where its thread stands: the stored plans say which
tools it has, which model works, what that model is shown and what is left of its
time. Nothing is handed over, so nothing gets lost in between. Changing the model costs
the prompt cache once. The coding model is shown the request and the plan and not the
exploration, which it would pay for at full price; the plan therefore has to say
everything, and the check of its callers makes sure that the most common gap is closed.

## D25: The merge request says what was checked

A gate that asks for every check on exactly the final files made the bot run whole
suites again after an edit of one line, and it caught nothing: in 29 recorded runs of
the acceptance case none failed after the change, and most failures came from the
environment. What did go wrong were callers nobody looked at and defaults nobody was
told about. So the effort went into the plan (PLN-13), and the publication reports: each
check with its last result, the result from before the change where there is one, edits
made since, and planned checks nobody ran. One gate is left, because it needs no second
run: a failure has to be fixed or explained.

## D26: GitLab knows what was published

A publication has three writes that must not happen twice: the push, the merge request
and its description. Each one can be asked for afterwards. A push names the commit it
expects on the branch, and every commit is written down before it is pushed, so a
commit on the branch is either ours or somebody else's. When somebody else's is the
newest, GitLab is asked whether ours is below it. The merge request is found by
its number, or by its branch when the number never arrived, and GitLab allows only one
that is open from one branch into another. So there is no journal of steps: `publish`
always begins with what is on GitLab and does what is missing, after a crash as after an
answer that never came.

## D30: `golang.org/x/crypto` for scrypt

The passwords of the TypeScript version are scrypt hashes, and people keep them
when their accounts move. Go's standard library has PBKDF2 but no scrypt. A
second hash next to it would mean two ways to check a password for good.

## D31: Settings pages without a script

The pages are forms that the server renders with `html/template`. There is no
build step, no framework and no copy of the state in the browser. The policy can
forbid scripts altogether, which makes text from Slack or a service harmless even
where escaping would fail. Lost: a page does not notice a colleague's change until
it is saved or opened again.

`ADMIN_PUBLIC_URL`, `ADMIN_OIDC_*`, `ADMIN_PASSWORD_LOGIN`, `SLACK_CLIENT_ID` and
`SLACK_CLIENT_SECRET` keep their names, so an operator copies them. The pages are
on when the address is known, single sign-on when its provider is (D6).
`ADMIN_PASSWORD_LOGIN` stays a switch, because a company that manages its people in
one place must be able to close the other door.

## D60: GitLab is asked, it does not call

What becomes of a merge request, and what people write on it, is read from GitLab: every
minute while a pipeline runs, every five minutes otherwise, and once an hour after a week.
A webhook would be faster by half a minute. It would need an address GitLab can reach,
a secret in every project or group, an administrator there who sets it up, and the
reading as well, for whatever was missed while the server was away.

So nothing has to be set up. Merge requests are followed because the bot opened them. To
find comments that name it, the bot reads the To-Dos of its own GitLab user, which cost
two requests a minute for a GitLab user instead of one for each merge request.

The bot repairs a failed pipeline three times at most until a person asks for something
again. Three was the usual setting of the TypeScript version, and somebody has to look at
a change that three attempts did not put right. Merge requests begin as drafts,
always, because a reviewer should not be called to a change whose pipeline is red. Whom
to ask is the one thing the bot cannot know, so the connection has a field for it.

## D61: A comment on GitLab is asked for by nobody in Slack

A request from a comment has the access of the person whose request published the merge
request last, because a run needs somebody whose access can be checked and taken away.
An app that asked for that change is no such person, so then the comment is refused. The
author of the comment only decides that it happens, and needs write access to the
project for that. The answer is readable for everyone in the project. That is why the
run gets nothing of the thread, no notes and no skills of the channel and no other
service: what it does not know it cannot tell. A skill would be posted on GitLab for
whoever asks for its text. The confirmed plan is the exception, because the change
it belongs to is on GitLab already. For the same reason the reviewer of such a change
does not get what was asked in Slack.

Two things stay readable. The run follows the instructions an administrator wrote for
the workspace and the channel, because without them the change would break their rules.
And the sandbox of the thread can hold files that no commit has, such as the output of
a command; whoever may push to the project can ask for them.

It needs a plan somebody confirmed in the thread. A comment is approval for one narrow
change to work that was agreed on, not for new work.

## D62: Another model reads a change before it is published

The model that wrote a change is a poor judge of it. So before every publication a
request without its conversation reads the difference, the plan and the checks, looks
into the checkout and lists what it finds. If the channel has a second model, that one
reads.

It advises and stops nothing. A gate would send the author back for findings that are
wrong, and every round costs minutes. The findings stand in the merge request, where a
reviewer sees them, and the author reads them too. It is always on: it was on
wherever the TypeScript version published, and it takes 5 minutes of an hour at most.

## D40: Webhooks need an address, not a switch

`ADMIN_PUBLIC_URL` keeps its name and is the only setting: with it the server
answers under `/hooks/` and the model may offer webhooks, without it neither
exists (D6). `WEBHOOKS` is gone. The settings pages use the same address.

A delivery is stored as a run that waits, not in a queue of its own. So the
limits count runs, a restart loses none, and a process that waits for its turn can
take deliveries too: the one that works finds them in the database.
