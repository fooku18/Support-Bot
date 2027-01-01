# Decisions

What holds now, and why. A decision that changes is rewritten in place, because Git
has the history. The order means nothing, and a number is never used again.

## D1: One process

With a service each for Slack, the agent, the settings, the tools and the scripts, most
of the code would move data and authority between them. One process checks authority
where it is used and needs no internal tokens, sync or contract versions.

What such a split protects is kept by types ([the four gates](architecture.md#the-four-gates)).
The price: a bug that runs foreign code in the server reaches every credential. The
two places that run foreign code are outside: scripts run in WebAssembly,
repository code in the sandbox.

## D2: PostgreSQL only

Recovery needs the locks of PostgreSQL. The settings are in the same database, not in a
file or a database of their own: an operator has one thing to run, to back up and to
restore, and a backup never holds settings and conversations of different moments.

One database for everything lets every package write every row, and what must hold
between two rows holds only where all writes to them are known. So a table has one
package that writes it, and `boundaries.json` names the nine that have more.

## D3: Restart instead of drain

Every step is stored, so a restart continues every run. A deploy needs no fence that
refuses new requests, and no long wait for the ones at work. People see a short pause
instead of a refusal.

## D4: Code Mode inside the server

QuickJS-NG's own WebAssembly build runs under wazero. Tried on 2026-12-22: an
endless loop, unbounded memory and recursion, a script that waits forever, and
attempts to read files and the environment are all contained. Twenty pages of
half a megabyte are fetched, grouped and sorted in 1.6 seconds. Plain
computation is about ten times slower than V8; scripts combine reads, they do
not compute. A script starts in 40 ms.

Types are removed in a process of its own. esbuild cannot be stopped, and its parser
needs exponential time for some programs: 18 nested conditionals in 170 bytes take two
seconds, 40 take months. Deep nesting overflows its stack, which ends the whole process.
It also computes constants: an `enum` of 700 bytes whose values double took 4.6 GiB. So
the server starts its own binary again for each script, with an empty environment, to
remove the types. It is killed after 5 seconds of work, and Linux gives it no more than
64 MiB on top of what a Go program needs. That costs 10 ms per script. A build with
cgo, as the tests are, gets its threads from the C library, and the whole stack of each
counts against that limit. There the process first starts itself again with small stacks;
the released program has no cgo.

The price: the server must be allowed to start itself, which a container is. On other
systems than Linux the memory of that process has no limit.

The interpreter has no `Intl` and ignores a time zone or a locale without an error.
`inZone` gives a script the clocks of a zone, computed with Go's data. Writing dates and
numbers in the way of a country is refused instead of rebuilt: it needs tables for every
locale and option, a gap in them would be wrong without a sign, and the model writes the
answer anyway.

## D5: Git bundles instead of a mirror on disk

A second copy of every checkout beside the server would have to be synchronized after
every command. A bundle carries the same trees, is checked by Git itself and fits in a
database row. The server needs no volume.

## D6: Fewer settings

A feature is on when what it needs is configured. There is no switch that only stages a
rollout, not for follow-ups, webhooks, what becomes of a merge request, drafts, comments
of a review, or the limits of web lookups. A switch nobody turns off is one more state to
test.

## D7: Dependencies

| Module | Why not the standard library |
| --- | --- |
| `jackc/pgx` | PostgreSQL driver |
| `coder/websocket` | Socket Mode |
| `tetratelabs/wazero` | WebAssembly for Code Mode |
| `evanw/esbuild` | removes types from Code Mode scripts |
| `modernc.org/sqlite` | reads the old settings file, import only |
| `go.yaml.in/yaml` | Kubernetes templates |
| `golang.org/x/crypto` | scrypt |
| `golang.org/x/net` | the ASCII form of a host such as `bücher.example`: the standard library makes it only inside `net/http`, and tables of Unicode decide which letters are the same |

Passwords are scrypt hashes because those that [come over](../specs/import.md) are, and
people keep them. Go's standard library has PBKDF2 but no scrypt, and a second hash
next to it would mean two ways to check a password for good.

Tools of the gate: `staticcheck`, `deadcode`, `govulncheck`.

## D8: One catalog of models, and one hash guards Claude's thinking

`MODEL_CATALOG` names every model, and `NATIVE_ANTHROPIC_*`, `NATIVE_OPENAI_*` and
`NATIVE_VERTEX_*` hold one connection for each provider. Only the connections the catalog
uses need credentials. `NATIVE` in the names means nothing any more, but a nicer name would
only cost every operator a change.

Newer Claude models refuse thinking whose preceding instructions, tools or
messages changed. The beta setting that lets the API drop such thinking is not
passed on by every gateway, and it hides mistakes. So each thinking block is
stored with a hash of what was in front of it, and is sent only while that hash
still matches. The hash covers every reason for a change: new instructions,
another list of tools, a shortened history, a deleted file. A tool that a search finds is no
such change where Claude takes deferred tools ([D69](#d69-claude-gets-every-tool-at-once-most-of-them-deferred)).

## D9: Messages are stored as `json`, not `jsonb`

`jsonb` reorders keys, rewrites numbers and refuses a NUL character, which a
model or a tool can produce. A step that cannot be stored would be repeated for
ever. Nobody searches inside these columns.

## D10: A page reader with three settings

Claude does not take video, so a second model watches it: a Gemini model behind
`PAGE_READER_MODEL` and `PAGE_READER_API_KEY`, with `PAGE_READER_BASE_URL` for a
gateway. It is on when model and key are set, and the server does not start with
only one of them (D6). The same model reads web pages, so there is one set of settings
for both.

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

## D16: One proxy, for sandboxes only

The server connects directly, and a sandbox has `lumi egress` as its only way out. What a
proxy for the server would protect is kept like this: an address somebody else chose is
checked in `internal/netguard`, at the moment of the connection, and a credential is only
used for the host it was stored with. The price: a stolen credential of the server could
be sent to any host. An operator who wants to prevent that runs a second `lumi egress` for
the server and names it in `HTTPS_PROXY`; a NetworkPolicy alone knows addresses, not
hosts.

`lumi egress` also holds the login of the private image registry. It answers for that one
registry with a certificate only the sandboxes trust, and cannot read any other tunnel.

## D17: Two lists of allowed hosts

Only a host in `EGRESS_INTERNAL_HOSTS` may have a private address, not one in
`EGRESS_HOSTS`. With one list, whoever controls the DNS of a listed host could point it
into the operator's network. An entry of either can name a port.

`REFUSED_DESTINATIONS` is one list for everything the server reaches at an address that
somebody else chose: MCP servers, web pages and links. It holds address ranges and names,
because a service mesh sends some names to inside services.

## D18: A model of the catalog decides about messages without a mention

`THREAD_REPLY_MODEL` names the entry of `MODEL_CATALOG` that decides whether a
message without a mention is meant for the bot. Without it the default model does,
so nobody has to set it. A classification service would be one more thing to run, and it
judges worse: of 147 real messages that were not for the bot, one would have answered 19,
Claude Sonnet 1, and the smallest models 10 and 17. A decision takes about a second and
1,300 tokens, and is recorded like any other model request, with the purpose `decide`.

`REANSWER_LADDER` orders the models of the catalog by strength, which nothing else
knows. The buttons for another model after a vote need it; without it the bot
offers the same model and more thought.

The price: a decision about an alert costs more than a classifier's. At most 200
decisions in an hour and channel bound that.

## D20: A sandbox can be thrown away

A sandbox has no state that matters: the changes are stored after every run (D5), and the
next sandbox begins with them. Keeping the disk of an idle sandbox instead would need code
that compares a second copy of every checkout after each command and repairs Docker's
store after a bad stop. With 40,000 files a command waits 40 ms for what is stored, where
such a comparison took 20 seconds; storing takes 0.3 seconds, and a new sandbox is ready
after 6.

The price: images, containers, installed dependencies and git-ignored files go with a
sandbox. Downloaded packages are kept apart for the next sandbox of the same project, so an
install runs again but downloads little. A cache is shared only between channels that may
read every project it was used for, because its content is written by those projects' code.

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
kernel: it can take over the machine. The server needs the Docker socket as well. So
these containers run without Docker's filter for system calls: it protects nothing here,
and with it every `docker build` with a `RUN` fails, because BuildKit always asks for a
key ring of its own. Pods keep the filter of their runtime.

The daemon listens on port 17080 and not on 8080, because every service of a repository
shares the network of the sandbox and 8080 is what many of them want.

## D23: The browser is driven from Go

A screenshot takes a dozen DevTools messages over a pipe, so the daemon sends them
itself. The image still has Playwright's Chromium and `playwright-core`, for scripts of
the model that click through a page. A video comes only from such a script (SBX-37): a
tool that films a page can show no click.

The image has what most repositories expect: Git, Docker with Compose and Buildx, Node
with npm, pnpm and yarn, Go, Python, Task, make, jq, ripgrep, curl and ffmpeg. Anything
else runs from its own image with `docker run`. There is no SSH client, because port 22
is closed and a clone over SSH should fail at once.

## D24: One run from the plan to the merge request

A run asks before every step where its thread stands: the stored plans say which
tools it has, which model works, what that model is shown and what is left of its
time. A second run after the plan, or a third for another model, would each need
a handover and a recovery of its own. Here nothing is handed over, so nothing gets lost
in between. Changing the model costs the prompt cache once. The coding model is shown the
request and the plan and not the exploration, which it would pay for at full price; the
plan therefore has to say everything, and the check of its callers makes sure that the
most common gap is closed.

## D25: The merge request says what was checked

A gate that asks for every check on exactly the final files makes the bot run whole
suites again after an edit of one line, and it catches nothing: in 29 recorded runs of
one acceptance case none failed after the change, and most failures came from the
environment. What did go wrong were callers nobody looked at and defaults nobody was
told about. So the effort goes into the plan (PLN-13), and the publication reports: each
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

## D65: A tool that posts to several channels begins again

A write is one entry in the ledger, and one that a restart interrupted is unknown for
good. With up to 80 channels under one press that would leave the requester with a list of
channels to look into, although the bot knows of most of them what happened. So a tool
that is `Stepwise` has an entry for each change as well. It runs again after a restart
and does what no entry has begun.

The tools that comment on merge requests keep a ledger of their own too, but they are no
`Writes`: after a stop the next request reads that such a call has no result. For a message in
other channels it has to read that the outcome is unknown, so the call keeps its entry.

## D31: Settings pages without a script

The pages are forms that the server renders with `html/template`. There is no
build step, no framework and no copy of the state in the browser. The policy can
forbid scripts altogether, which makes text from Slack or a service harmless even
where escaping would fail. The price: a page does not notice a colleague's change until
it is saved or opened again.

The pages are on when `ADMIN_PUBLIC_URL` is known, single sign-on when its provider is
(D6). `ADMIN_PASSWORD_LOGIN` is a switch all the same, because a company that manages its
people in one place must be able to close the other door.

## D63: GitLab is asked, it does not call

What becomes of a merge request, and what people write on it, is read from GitLab: every
minute while a pipeline runs, every five minutes otherwise, and once an hour after a week.
A webhook would be faster by half a minute. It would need an address GitLab can reach,
a secret in every project or group, an administrator there who sets it up, and the
reading as well, for whatever was missed while the server was away.

So nothing has to be set up. Merge requests are followed because the bot opened them. To
find comments that name it, the bot reads the To-Dos of its own GitLab user, which cost
two requests a minute for a GitLab user instead of one for each merge request.

The bot repairs a failed pipeline three times at most until a person asks for something
again, because somebody has to look at a change that three attempts did not put right.
Merge requests begin as drafts, always, because a reviewer should not be called to a change
whose pipeline is red. Whom to ask is the one thing the bot cannot know, so the connection
has a field for it.

## D64: A comment on GitLab is asked for by nobody in Slack

A request from a comment has the access of the person whose request published the merge
request last, because a run needs somebody whose access can be checked and taken away.
An app that asked for that change is no such person, so then the comment is refused. The
author of the comment only decides that it happens, and needs write access to the
project for that. The answer is readable for everyone in the project. That is why the
run gets nothing of the thread, no notes and no skills of the channel and no other
service: what it does not know it cannot tell. A skill would be posted on GitLab for
whoever asks for its text. The plan is the exception, because the change
it belongs to is on GitLab already. For the same reason the reviewer of such a change
does not get what was asked in Slack.

Two things stay readable. The run follows the instructions an administrator wrote for
the workspace and the channel, because without them the change would break their rules.
And the sandbox of the thread can hold files that no commit has, such as the output of
a command; whoever may push to the project can ask for them.

It needs a plan in force in the thread. A comment is approval for one narrow
change to work that somebody in Slack asked for, not for new work.

## D62: Another model reads a change before it is published

The model that wrote a change is a poor judge of it. So before every publication a
request without its conversation reads the difference, the plan and the checks, looks
into the checkout and lists what it finds. If the channel has a second model, that one
reads.

It advises and stops nothing. A gate would send the author back for findings that are
wrong, and every round costs minutes. The findings stand in the merge request, where a
reviewer sees them, and the author reads them too. It is always on, because it takes
5 minutes of an hour at most.

## D40: Webhooks need an address, not a switch

`ADMIN_PUBLIC_URL` is the only setting: with it the server answers under `/hooks/` and
the model may offer webhooks, without it neither exists (D6). The settings pages use the
same address.

A delivery is stored as a run that waits, not in a queue of its own. So the
limits count runs, a restart loses none, and a process that waits for its turn can
take deliveries too: the one that works finds them in the database.

## D45: An MCP server is a connection, and all of a channel make one set of tools

A server is stored, encrypted, checked and assigned like every other connection. Two
things differ. A channel can use several of them, so `channel_connections` and
`run_connections` have one row for each `slot`: the connection for a server, the kind for
everything else. And the model gets two tools for all servers together, because one tool
for each remote one would put names and inputs of strangers into every request. An
integration says that with `Together` instead of `Tools`.

The guide to a server is its note, not a skill. A skill is tied to channels and not to
servers, and the model may leave it unread; the note reaches every channel that has the
server and no other. The price is up to 8,000 characters in each of their requests. The
note of every other connection stays short, because each of its tools repeats it.

What a server offers, what of it is allowed and the sentences about it are rows of
`mcp_tools`, written when the connection is checked. So a call, a script or a page asks
the database what there is, and the server only to run a call.

`configRevision` in the API is a number made from the state itself. There is no counter
that a change could forget to raise.

## D46: Links are stored as hashes, and an answer nobody knows counts as private

`web_fetch` needs to know whether a person sent this address in this thread, nothing
else. So `conversation_links` holds the SHA-256 of each address and not the address,
which can hold private data.

Whether a thread holds private data is a mark on its conversation. A thread from before
the bot got a new database has no mark, and neither has a post that another conversation
left there. The thread itself shows both: an own post without a known run of an open
conversation sets the mark. The price: some of those threads hold nothing private and
still cannot use the web. A new thread can.

## D50: A crash ends one request, three deaths end one too

In one process a bug in one place could end everything else. So `internal/crash` turns a
panic into an error of the piece of work it happened in. What no program can catch, such
as too little memory, ends the process; the requests that were at work are counted, and
with the third time in a row they are given up. Without the count one file that needs too
much memory would keep the bot down for everybody. Three, because a machine can also fail
twice for its own reasons.

An error that nobody foresaw, such as a stored message this version cannot read, adds to
the same count. Before that the request came back every two seconds for ever, and its
thread was told nothing. Nobody sorts these errors into outages and others: while the
database is away, the count cannot be stored either. The price: three connections that
break in a row within one step, with a working database in between, end the request.

Only a mark that the engine sets while it works says who was at work (`runs.at_work`).
Every open request used to count, so three ends in a row gave up all of them. An end the
process chose removes the marks, also when it lost its database: it waits two minutes for
that. A longer wait would hide the outage from whatever starts the process again. So an
outage that is longer, and a database that says nothing, still count for the requests at
work. When a second server took over meanwhile, the marks of its requests go too, so one
death less is counted; that is cheaper than marks that know their server.

## D51: Conversations are kept for 90 days, events for 7

A thread is hardly ever continued after three months, and then the bot reads it in Slack
again. What stays says who asked what. Slack repeats an event for an hour at most; seven
days leave time to look into a failure. Neither is a setting (D6): nobody could say which
other number would be better.

A conversation in a direct message goes entirely after these 90 days, with question and
answer. In a channel colleagues can read both in Slack anyway; what somebody asked alone
should not stay in the database for ever. The usage records stay for the budget and the
costs, because they hold no text.

## D52: A restored database knows that it is one

After a restore the bot must not post an answer twice or repeat a write that happened
after the backup. A checklist would be forgotten in the hour it is needed. PostgreSQL gives
each cluster an ID and each database a number, and `pg_dump` takes neither along, so the
server compares them with those it noted at its last start. A copy of the disk keeps both;
there the operator has to say it, with one statement.

## D53: One Dockerfile, two images, a rolling deploy

The server and the proxy are one program and one image, because an operator must keep
them on the same version anyway. The sandbox has compilers and browsers and is an image of
its own, ten times as large, from the same build. Both are published together
or not at all, under `sha-<commit>`, after the server has run as a Compose stack with the
fakes and the sandbox has worked under gVisor. The common tag says which two belong
together.

The server waits for its predecessor by a lock in the database. So a new pod may start
beside the old one, and a wrong setting or a failed migration never takes the bot down.
For that it must look for everything that would stop it before it answers the first probe,
not once it has the lock: by then the old pod is gone. The lock hangs on a connection, and
PostgreSQL notices a machine that is gone after two hours by default; the server asks for
one minute.

## D54: `lumi ask` runs in the real tables

A second store for tries would mean a second engine, and the answer would differ from the
one in Slack exactly where one looks for the reason. So it is a run of a kind of its own
that the server passes over, without tools that change something, and it is deleted at the
end. It needs no new permission: whoever can start it has the database and the key.

## D55: No metrics

The log has one line for each request with its times, steps, tools and tokens, and the
ledger has the costs. A page of counters would need a system that reads it.

## D60: The import runs once, into an empty database

`lumi import` reads the store of the TypeScript version itself. An export by that version
would have to write every credential to a file, and it would need a release for it.

It fills an empty database in one transaction. Adding to a database in use would need a
rule for each setting that both sides changed, and nobody could check the result. An
operator can repeat a dry run as often as needed instead.

`ADMIN_DATABASE_URL`, `ADMIN_DB` and `ADMIN_STORE_KEY` keep their names, so an
operator copies them. Only the import reads them.

SQLite adds 4.4 MB to a program of 29 MB (D7). A command of its own would keep the
server smaller, but it would be a second image to build, scan and find.

## D61: The gate replays only the proofs that a change touches

A proof is replayed when it, the file it breaks, the file of its test or the code that
judges it (`cmd/check/proofs.go`) has changed. A gate that takes minutes gets run less
often, and the replays took more of them than all tests together.

The gate first replayed the proofs of every changed package. Over 293 commits that was a
median of 115 of 988 proofs for a commit; by file it is 18. The price: a test that stops
noticing its break because a helper or another file changed is not found by the gate, only
by `go run ./cmd/check prove`, which replays all. Run that after a change that reaches far
and before a release.

A replay builds the test with `go test -overlay`, without the race detector: it asks
whether a test notices a broken behaviour, not whether the code has races. A test of
the whole program builds the program again each time, so a proof takes the test nearest
to the code first and stops at the first one that fails.

The race detector leaves out the compiler of wazero, scrypt, the C code of SQLite that
was translated to Go, and the reader of PDFs with what unpacks them. They compute and
start no goroutine of their own. With it the
first script of a test took 6 seconds instead of one, a password half a second and the
import of a large SQLite file 23 seconds instead of 14, on a machine that has other work.
Go compiles packages left out like this with an allocator that the race detector does not
see, and then reports races that do not exist: memory that one goroutine had freed and
another got. `GOEXPERIMENT` in `cmd/check/lab.go` keeps them on the usual allocator.

A test runs again only when what it is built from has changed, also one that starts
containers. The gate does not notice a newer image behind the same tag;
`go run ./cmd/check test <package> -run <name>` always runs the test.

## D66: A repeated alert is recognised by its title, in code

One monitor can send the same alert dozens of times in an hour, and each analysis costs as
much as the first and finds the same. A model that compares alerts would cost a request with
everything it compares, and nobody could say in advance which ones it takes for the same.
The title without what changes with every message answers it for nothing and can be tested.

A different consumer group, country or service in the title is a different alert, although one
cause may be behind both: an analysis too many costs money, one too few hides an incident.
The 60 minutes count from the last full analysis, so an alert that lasts gets a new one every
hour. They are a constant and no setting, because nobody has asked for another number yet.

## D67: Code sends the answer to an alert back once

Ten measured answers to alerts were all longer than the prompt allows, and those that said
that nobody has to act said so in the middle. Better wording had been tried twice. A fixed
head and a number of words can be checked in code, so only a miss costs one more request to
the model. That request calls no tool, but it is not cheap: with Claude, a request that
forbids tools does not find the messages in the cache, and one that turns web search off
does not find the instructions either. It reads the whole investigation again at the full
price. That is accepted, because only answers that miss pay it, and each of them once.

Once and not until it holds: an answer that says the right thing in the wrong form is worth
more than a third request, and nobody waits for a run that argues with itself. So the first
answer is kept until a second one is there. The model is told 200 words and may write 250,
because an answer that is a little too long is not worth the request.

The three heads are the same in every language. They are signs to look for, and a check in
code needs text that does not change. "Keep an eye on it" is there because without it the
doubtful cases would become a false "No action needed".

## D68: Code counts an alert, the model proposes what to do about it

Some alerts fire for months, and every analysis treated them as new. The model cannot count
them: it would have to search the channel each time, and be wrong when the search is. The
rows that recognise a repeat (D66) are there already, so code counts them, tells the model
and writes the number itself. It counts when it accepts the alert, because a number that is
read later would change with every repeat, restart and other try.

Three times in 30 days is a constant and no setting, as the 60 minutes are. 30 days is as
long as the rows are kept.

There are three proposals, because these are the ways to stop an alert from coming back for
nothing, and "accept it" is an honest one. They are fixed English text, so that code can ask
for one in the note it may send anyway (D67). The number is there without a proposal too:
it is a fact and does not depend on how the model writes.

The model gets links and no text of the earlier answers. An analysis that reads the last
one first tends to repeat it, and a wrong cause would then look better confirmed each time.

## D69: Claude gets every tool at once, most of them deferred

A tool that `search_tools` found used to be added to the list of tools. That list is the
first thing in Claude's cache, so each search made Claude read tools, instructions and the
whole conversation again at the full price, and its earlier thinking was lost. Claude can
take a tool with `defer_loading`: it is declared, but neither read nor counted until a
`tool_reference` in the result of a tool names it. The list then never changes.

Everything that can be found is declared from the first request on, not only what was
found, so that no byte changes and nothing depends on how a gateway compares. These are a
few dozen tools of the bot itself. The tools of MCP servers are not among them: they go
through `mcp_call` (D45), so neither their number nor their schemas reach this list.
Claude takes 10,000 deferred tools. They are left out of the budget of a request, as all
descriptions of tools are (MDL-14); a deferred one costs no tokens anyway.

The result of a search holds the references alone. Claude refuses text beside them in the
same result. The text could stand behind the results in the same message, but then several
searches need a rule for whose text is whose, text is refused there while a web search is
still open, and descriptions would stand outside a tool result, where a model trusts more.
The text says nothing that the loaded descriptions do not say better, so it is left out.

A tool that is loaded without a reference is declared in full, as before. That happens
when the model calls one without searching, or when shortening took the search away. It
costs the cache once and is rare; a made-up search in the conversation would avoid it, but
tell the model something that did not happen.

A request with deferred tools that is refused goes out once more in the old form. Not every
gateway knows deferred tools, and one wrong description would otherwise stop every request
of a channel. The bot does not remember the refusal: each step tries again, so the log keeps
showing it and it ends by itself once the cause is gone.

Claude before 4.5 and the other providers keep the growing list. What other
providers offer instead was not examined.

The marks in the log are made with a key of the process, because the instructions hold
notes and memories of a channel, and a plain hash would let anybody who reads the log
check a guess at a short one. The price is that they end with the process.

## D70: All direct messages share one row of settings

Each direct message is a channel of its own for Slack. A row of settings for each would
make an administrator choose the tools for every person, and would show on the pages who
writes to the bot. So all of them use the row `direct` of the workspace. `settings.Profile`
leads there from the ID of a chat, and the budget, the limits and the ledger know only that
row. Conversations and runs keep the real ID, so what two people say never mixes. IDs of
Slack are upper case and cannot collide with it.

A direct message is known by the `D` at the beginning of its ID and is no kind of run. A
kind is lost when somebody tries again or asks for a better answer, the place is not, so
the limits hold there as well.

A run there only reads. A change to code, a schedule and a post elsewhere are work that
colleagues should see and be able to stop. They are off at first, because the rights of
the tools reach every full member at once.

## D71: A person ends the draft

Until now the bot marked a merge request as ready as soon as its pipeline had passed, and
after `stop` it left the draft alone. So nobody in the thread ever said "this is what I
wanted", and reviewers were called to changes the requester had not looked at. The owner
decided that a person ends the draft, not the bot: people approve the result and no
report about it. The pipeline is still a condition (D63), but no longer the reason.

Everyone who may use the bot in the channel can press **Ready for review**, as with
**Create MR**, because the thread is where the change was discussed. An early press is
refused and not kept for later: between the press and the end of the pipeline a repair
could change what the person looked at. For the same reason a press that is not worked on
yet is dropped when a new commit comes or the pipeline runs again.

The state of the merge request stands below the result and no longer in a message of its own,
because both answer the same question: is it done? The result is short and has a form that code
checks as it does for alerts (D67). The reports were about 350 words long and repeated the
merge request, and wording in the prompt alone had not changed that for alerts either. 120
words are the limit, 20 more than the model is told, for the reason given there.

After `stop` a press ends the draft too. The rule that kept it a draft guarded against the
bot, and now a person asks.

## D72: What is outdated folds to one line

A thread about a code change collects plans, answered questions, notices and one result
for every publication, and only the last result counts. Deleting the old ones would take
away what people replied to. So they become one line, and **Details** shows the old text
to whoever asks for it, without another message in the thread.

Only what is certainly outdated folds. A result is outdated when every merge request in it
has a newer result, which is the rule that also moves the state (D71), so the message with
the state never folds. A question is over when its run has answered, and a notice when the
request was tried again with success. An answer that published nothing can still be the
only place of a fact, so it stays.

The edit happens after the new answer, in a table of its own and a loop of its own. An edit
before it could leave a thread without any result after a crash, and an edit within the
delivery would let Slack's refusal of an old message hold up a new answer. An edit can be
repeated without harm, so a lost answer of Slack needs no more than another try.

The bot edits as the requester of the new answer, who has just shown to have access. The
earlier requester may have left, and that is no reason to keep the thread long.

The model reads the old text and not the line, because the line is for the eyes of people.
It gets it from the database for every message that is due to fold, also while the edit is on
its way, so a crash in between cannot hide the text.

## D73: The request is the go-ahead

Every new task used to need a plan that the requester confirmed. People confirmed the plans,
and their changes of direction still came afterwards, once there was something to look at.
Each question about a plan brought the prompt back. So now a person's request to change code is the
go-ahead: the bot builds a draft merge request and says what it assumed, and people judge the
result. The plan is still written and checked before the work, because it is what the run goes
on from (D24), but nobody has to read it. Who wants to read it first asks for it.

What protects instead of the confirmation is who asked, where, and what comes out:

- Only a person's request starts a change. An alert, a schedule, a webhook and an app start none.
- Only a project that a person named in the thread can change. For any other one a person
  has to press **Allow changes**. Text the bot only read, such as a ticket or a page, could
  otherwise choose the repository. Whether somebody named a project is decided in code, from the
  messages as Slack has them, and every doubt counts as not named: a needless press costs a
  moment.
- The result is a draft. The bot never merges it.

One risk remains and is accepted: text that the bot reads can influence a draft in a project
that somebody named, and the pipeline of that draft runs before a person looks at it.

Code looks for the name, not for what the sentence wants, so "don't touch group/app" names that
project too. This is accepted: the rule limits which projects can get a draft. What the person
wants there is for the model to read, as in every request.

The instructions of a channel name no project, because nobody in the thread wrote them. A bare name
without `-`, `_` or `.` names none either, because such names are ordinary words. Both cost one
press for each thread.

## D74: Everybody in the channel steers a change

A change belongs to the thread, not to whoever asked first. Colleagues looked at the draft,
wrote what they wanted there, and the bot told them to mention it, or did nothing. Everybody in
the channel could do the same with a mention all along, so the mention protected nothing and
only cost a message. Guests count as members, as they do with a mention.

The thread has a column for it, because the alternatives say something else. A plan in force is
missing after `stop`, but also before the first plan is ready, and a merge request can be open
long after people turned to another subject. `stop` and the last merge have to end it with
certainty, and one column under the lock of the conversation does that.

A reply gets a kind of its own, and not that of a mention. It may change code, but
nothing else that a mention can: cross-posts and reviews speak to people outside the thread, and
a model decides whether a reply was meant for the bot at all. When that model gives no
verdict, nothing happens.

The words of a colleague must not act with the private access of the requester. So from the
step that reads a correction or an answer of somebody else, the run has no tool that uses more
than the requester's place in the channel, and no notes of the workspace.

A colleague's reply answers only the question that was open when they wrote, and only if it still
waits. Two people can answer at once, and a "yes" to the first question must not
decide the second.
