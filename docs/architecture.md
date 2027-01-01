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
| `lumi check` | reads the settings of `serve` and says what is wrong with them | yes |
| `lumi migrate`, `lumi import` | schema changes, settings of the TypeScript version | yes |
| `lumi admin <name>`, `lumi token <name>` | the first administrator, a token for the API | yes |
| `lumi ask` | one request on the terminal, with its trace | yes |
| `lumi decide` | known cases against the model that decides whether to answer unasked | yes, of the models only |
| `lumi sandbox-check` | makes a sandbox and proves that it is shut in | yes |
| `lumi sandbox` | daemon in the coding sandbox container | no |
| `lumi egress` | allowlist proxy of the sandboxes | registry login only |

## Packages

`internal/` in layers, listed with what each one owns in
[boundaries.json](../boundaries.json), the lowest first. A package may import only
lower layers, and a table has one package that writes it unless `tables` there names
more; `cmd/check` enforces both.

## The four gates

The properties that must hold everywhere have one implementation each. Types and package
boundaries keep other code from going around it, and `cmd/check` refuses by name what
they cannot: `BotToken` outside `settings` and `access`, a method that writes to Slack
outside `slackapi/write`, and `os/exec` in a package that `boundaries.json` does not
list. No check sees a tool that changes something and does not say `Writes: true`.

1. **Guard.** `access.Guard` checks the current workspace, channel, member and
   request message. Its `Post` and `Update` do that before they write, and only
   `access` may import the package that writes to Slack.
2. **Dispatcher.** `tool.Dispatcher.Call` is the only caller of a tool, because a
   tool's function is private to `tool`. It asks the guard, checks the input,
   latches private data against later web lookups, bounds the result and redacts
   secrets.
3. **Effect.** `effect.Store.Once` records a write as started, runs it and records
   the outcome. A write that was started and never confirmed is reported as
   uncertain and is not run again, unless `Look` read the whole target, did not
   find it and a minute has passed. A tool with `Writes: true` always runs through
   it. One that makes several changes is `Stepwise: true` as well (D65): it wraps each of
   them in `Guard.Once`, runs again after a restart, where a change that has begun is not
   repeated, and returns `ctx.Err()` when a stop left some of them out. `Store.Begun` lists
   the changes for the notice. The guard holds the ledger (`Guard.Effects`), and `Guard.PostOnce` is the way
   to post a message once: it checks, posts, takes the next simpler form when Slack
   refuses one, and looks for the key in the metadata of the messages. `Guard.Once`
   does the same for what cannot be found that way: a private note, a file, the
   greeting. An error for which `access.MayStand` is true leaves open whether the
   message is there.
4. **Vault.** `settings` decrypts a credential only for the integration that
   uses it, and `llm` never sees one from a tool. Every stored credential and
   every secret of the process is known to `redact` from the start, and it is
   removed from results, errors and the log in any form.

## Addresses somebody else chose

A page, a link, an MCP server or a webhook to call can name any address, also one
inside the operator's network. Such a request goes through the client of
`Config.Outside` in `internal/app`, never through `httpClient`. Take one client for
each integration and keep it, because it holds the open connections.

Behind it is `netguard.Dialer`. It looks a name up, checks every address it gets
and connects to one of those, so there is no second lookup that could answer
differently. A redirect opens a new connection and is checked like the first one.
It returns a `netguard.Error` whose `Reason` tells a refusal from a host that does
not answer. In a test set `Resolver` to one of `e2e/fakedns` and `Connect` to a
function that leads public addresses to a local server.

`lumi egress` uses the same dialer for the sandboxes. `internal/egress` accepts a
connection (`gate`, the limits), asks the list (`Proxy.admit`) and then opens a
tunnel, passes a plain HTTP request on, or hands the connection to `registry`,
which serves the images of the private registry under its name. A tunnel to port 443
first shows the name in its TLS handshake (`taken.greeting`), so that it cannot be
used for another site. Whatever works for a connection of a sandbox ends with it:
use the context that `bound` gives a request.

`TestDeveloperTools` runs every package manager it finds. The gate has Go, Git,
curl, wget and apt; for npm, pip and Docker compile it with `go test -c
./internal/egress` and run it in an image that has them, for Docker with
`LUMI_TEST_DOCKER_CLIENT=1`.

## A request

1. A Slack event is stored in `slack_events`, then acknowledged. Events of one
   thread are handled in order. Handling is idempotent, so an event that was cut
   off is handled again at the next start.
2. `bot` turns it into a control, an answer to a question, a correction or a new
   run, see [Messages and clicks](#messages-and-clicks). A run is a row with a
   unique event key.
3. `run` works on it: build the request, call the model, store the step, call the
   tools, store each result. State changes and messages commit together. See [The
   states of a run](#the-states-of-a-run).
4. The answer is stored, then posted once through `effect`: `render` turns its
   Markdown into Slack's blocks, simplest form last; one that is too long goes
   ahead as a file. The run keeps the message's timestamp.

What a thread shows meanwhile is `progress`, an observer of `run`. It has one
worker for each run, so Slack never holds the run up, and a row in `progress`
for as long as something is shown, so that a restart finds and removes it. A
run that pauses for a person counts as ended until it goes on.

**Tools of a run.** `tool.Toolbox` knows the kinds of connections. Before every
model step and every call it reads the connections assigned to the channel and
asks their integrations for tools; no setting is cached, so a change counts at
once. What an integration remembers of its service is in `tool.Kept`, which
forgets it when the connection changes. An integration whose connections share their
tools, such as the MCP servers of a channel, has `Together` instead of `Tools`.
The MCP servers that the channel does not have are no tools: `offer` in
`internal/app/tools.go` adds a list of their labels to the instructions (MCP-46).
`run_connections` keeps the connection a run first used for each
kind and its settings, so neither another one nor another host takes over in the
middle. The engine adds `ask_user` and leaves out what the kind of the run may
not have. The model then sees a list of names and loads the tools it needs with
`search_tools`; which ones are loaded follows from the stored conversation, not
from a state of its own. `tool.Discover` gives both: `Tools`, which the model has now and
which alone may be run, and `Findable`, everything a search can load. A tool that the
model calls by its name from the list without a search counts as loaded with that call.

A tool does not know its connection, only the toolbox does, so what every tool of a
connection gets, such as the note of the administrator, is added there (`noted`). Which
tools were called stands only in the conversation; `usage` holds the requests to the
model.

**To add an integration,** write a package under `internal/integrations` that returns
one `tool.Integration`, and list it in `integrations` in `internal/app/tools.go`:

- `Kind` describes the fields an administrator fills in, which is all that checking,
  storing and showing them needs. `About` says in one line what a channel gets from it,
  and `Ask` is a question to try for `!help`.
- `Tools` gets a connection with its credential and returns its tools. `Probe` asks the
  service whether it accepts the credential, and returns `tool.Refused` only when it does
  not, or `tool.PartlyRefused` when the rest of the connection still works.
- Talk to the service with `rest.Client`: it keeps the credential in the API of the
  service, waits when it is asked to and explains errors; its `Open` reads an answer of
  any size as a stream. Return its `Lacks` when an answer has no place for what was asked
  for, so that it does not look like "nothing found". A service that speaks MCP is reached
  with `mcp.Server`.
- What an integration remembers between calls, such as a list it reads now and then,
  belongs into `tool.Kept`.
- Test with `rig.Use`, which gives the connection to a channel and calls its tools as a run
  does, against a fake server with answers in the shape of the real service:
  `fakehost.New` gives a client that reaches it under the real host name, and
  `e2e/fakemcp` stands in for a server that speaks MCP.
- What an operator has to prepare goes into [operations.md](operations.md).

**Operational notes.** `opcache` is a `run.Part` with two tools of its own, so neither
the toolbox nor a script knows them. `Cache.rights` says what a run may do with the notes:
once when the tools are offered and again in every call, from `Guard.Visibility`, which is
what Slack said at the last check of the membership, joined with the settings. A note
belongs to a workspace or, with `channel_id`, to one channel. All writes of a workspace go
one after another behind an advisory lock, so the limits hold and no note of a person is
lost to one of a run. Recording changes nothing outside the database and is repeated
safely, because `operational_note_calls` has each call. So the tool does not say `Writes`,
and a run that answers an alert has it too. A note keeps the ID of its run without a
reference, because it may outlive the run.

**What leaves through the web.** A read of a page and a provider's own search carry words
of the model out of the company, so both depend on the conversation, not on the run.
`weblink` keeps the hash of every address a person sent: `request` hands it the thread
and a request whose kind has `Links`, `run` the corrections and typed answers.
`web_fetch` compares the whole address with those. The dispatcher marks the conversation as private before any tool
that is not `Public` runs, and from then on `run` offers no search and `weblink.Known`
knows no search result. `request.seen` sets the same mark when the thread shows an
answer that the database cannot place. A post of the bot in a new kind of place should
therefore carry `run_id` in its metadata, or an event type that `seen` leaves out,
like the greeting's `lumi_greeting`.

**What the model reads.** `request` builds the user message once, when a run
begins, and it is stored with its files, so later requests and a restart read
neither the thread nor a file again:

- The first request of a conversation brings the thread; a later one only what
  others wrote since the last request that read it, without the corrections the
  model has read.
- The topic of the channel is what Slack said at the last check of the membership,
  which every run begins with (`Guard.Topic`).
- Files are downloaded, checked against what the provider accepts and stored as
  bytes. A video becomes the page reader's description. A file that is left out
  is named with the reason.
- Files deleted in Slack are taken out of the stored conversation first.
- A text file that found no place is read in parts by `read_attachment`
  (`internal/request/attachments.go`), a `run.Part` of the `Composer`. `load` writes a
  row in `attachments` for every usable text file of the request and its thread, and that
  row is the permission: the tool knows no other file. `used` marks the files with parts
  in the conversation, and only about those Slack is asked again. The first line of a
  part (`run.PartOf`) tells `run.RemoveParts` which results to replace after a deletion,
  in `messages` and in `tool_results`.
- If the provider refuses the request, `run` asks again with a note in place of
  the files, and stores the note if that helped.

A stored message changes only through `run.Rewrite` and `run.RemoveParts`. Claude's thinking after the
changed place stays stored and is no longer sent, see [A model
request](#a-model-request).

**Skills.** The list in the prompt and the tool `load_skill` (`internal/run/skills.go`)
come from the settings of the moment, again for every request to the model. A
loaded text that changed or does not count any more is replaced only in what is
sent. The stored conversation keeps it, so nothing has to look for the threads that
loaded a skill when somebody edits it. An `Apart` run has neither, because its answer
leaves Slack (D64).

**GitLab.** `gitlabapi` is `rest.Client` with GitLab's types, logs and reasons.
It only reads: every request it makes is a `GET`, whatever the caller passes.
The tools of an answer are in `integrations/gitlabtool`, whose `Host` and `Reviewers`
read a connection for other packages too. What changes something in GitLab is in
a package of its own, `gitlabapi/write`, that `boundaries.json` opens only to
`coding/publish`, as with Slack. It sends each write once. A `write.Refused` proves
that nothing happened; every other error means that nobody knows.

**Slack as a source.** Which channel a person may read through the bot is decided in
one place, `Guard.Readable`, before and after a read. `integrations/slacktool` calls it
for every link; its list of threads takes no channel, and its search asks Slack for
public channels only, with the rights of the requester. The token for that comes with
a mention: `bot` takes it out of the event before the event is stored and gives it to
`slacktool.Actions`, which lives in memory. A cross-post finds its destination with the
same token (`slacktool.Slack.Channels`), wherever the run may search. `Request.InReach`
tells a tool which others the model can find.

**Restart.** One process works at a time; a PostgreSQL advisory lock decides
which. A shutdown stops after the current write. At the start every unfinished
run continues from its last stored step: reads run again, a write that was
started is reported to the model as uncertain. There is no drain and no fence.

**A broken connection to the database.** It can hide that a transaction was committed.
Then something is open and nobody was woken for it, so `lookAgain` in `app` repeats
the look of the start every few seconds. A new kind of open work needs a `Recover` and
its place there. `bot.Receive` waits for the database for a moment before it refuses an
event. An error that `db.Refuses` ends the run, because a repetition brings the same.
When the database answers that it cannot store now, such as with a full disk, `db.Insist`
repeats the write where the run stands. So what was paid for or done stays in memory, and
`/readyz` says that something waits. Every write of `run.store` for a run at work goes
through it.
Writes that must not be torn use a context without an end, so a database that says
nothing would hold the process for ever: after the lock is lost, `endIfSilent` ends it.

**When Slack does not say who may use the bot,** because it limits the calls or is out of
order, `Guard` returns the error, and nothing is called or posted. `Engine.work` then
waits as long as Slack asks and works on the run again from its last stored step, six
hours at most (`keepAnswer`). The run keeps its place among the 16, which also keeps the
bot from asking for more threads than that. `Guard.DuringRun` reuses what Slack said for
a minute; a deletion that Slack reports ends that at once (`Guard.Forget` in
`bot.Receive`), before its turn in the thread comes.

## The states of a run

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> working
    working --> asking: a tool asks a person
    asking --> waiting: the question is in the thread
    waiting --> asking: its question was changed
    waiting --> working: answered
    working --> answered: answer, notice or "Stopped."
    answered --> done: posted, or withheld
    queued --> answered: "Stopped.", or given up
    waiting --> answered: "Stopped."
    waiting --> done: a new request took its place
    working --> done: withdrawn, no access, nothing to say, or a mention took its place
    queued --> done: withdrawn, no access, a mention took its place, or stopped behind another run
```

- `run.Engine` moves a run forward, one per conversation at a time. Every
  update names the state it expects, so an engine that was overtaken by a person
  changes nothing (`errMoved`) and reads the run again.
- **Locks.** Whoever changes a run together with anything else locks its
  conversation first, then the run: people through `run.Lock`, the engine
  through `store.locked`. In front of them come the Slack event that is handled,
  other events, and the settings of the channel (`settings.LockChannel`). Another
  order deadlocks. In the settings a workspace is locked before its channel, and a
  connection before what belongs to it, such as its row in `mcp_servers`. A new row
  that refers to `workspaces` locks the workspace too, so nothing that holds only a
  channel may write one.
- **People** act through `run.Lock` in the transaction that also closes the
  Slack event. It holds every control: cancel, stop, answer, correct, try again,
  withdraw. After the commit `Engine.Interrupt` cancels the context of the run,
  which ends the model request and lookups; a write is finished first.
- **Waiting for a person.** The first function of a tool built with `tool.Asking`
  returns a question, or nil when none is needed. The engine stores it, posts it once and
  gives up its slot and goroutine. The answer makes the run `working` again, hours or a
  restart later, and the tool's second function gets it as `Request.Answer`. The stored
  question comes back as `Request.Asked`: what it showed and the second function needs
  stands in its `Frozen`, so that a click confirms what the person read. When a yes
  lets something happen, set `Question.Press` to the button that says so: the dispatcher
  then calls the second function only after the requester pressed it, or any person when
  `Question.Anyone` is set. Else it answers
  with `Question.Otherwise` and logs what was declined, which `Question.About` names. A
  typed answer has the same text, but the model could have been told to expect it.
  A question that people can still change has a button named by `Question.Change`, whose
  click `bot` handles. `Thread.Change` stores the new question, and the engine shows it
  in the same message. Each version has its `Edition`, which stands in the buttons, so
  `bot` recognises `Press` on an outdated one and has the question shown again.
  `Question.Takes` says whose answer counts, and everything that takes one asks it.
  Set `Anyone` only for what decides which code is changed. What keeps something beyond the
  thread, shows it to others or spends the requester's rights asks the requester alone.
  A script cannot wait for a person, so there a call with a question is refused.
  `propose_plan` asks only when a project is not named or the plan is to be shown. A plan
  that is shown takes a typed yes too, so it sets `Question.Approval` alone, which
  keeps a reply to somebody else from being the answer, unless it also allows a project:
  then only the button counts. A question can hold any character, also one that PostgreSQL
  refuses to take out of JSON, so read the column as a whole and never with `->>`. A
  mention ends an open question, unless the question says `Holds`: then a mention of
  whoever may answer it does. `Plan` marks a question that shows a plan, for its line when it folds. A run of another kind stays queued behind it.
- **Kinds.** `run.Start.Kind` says what started a run, and the table in
  `internal/run/kinds.go` what may happen to it: offer to try again, ask, take
  corrections, have tools with `Writes` or `Changes`, end an open question, start in
  a muted thread, give way to a mention, fail without a post, be answered again after
  a vote. `Links` says that the request is a message as somebody sent it, so that
  `web_fetch` may read its links; a text that the bot puts together has none. A `Late`
  one reads the thread up to its start instead of up to its source message, and a
  `Narrow` one has only the tools of the sandbox, no web search and neither the topic of the
  channel nor how messages reach the bot there. An `Apart` one is no
  part of its thread: it reads only what its own `Compose` gives it, shows nothing in
  Slack, and its answer stays in `runs.answer` for whoever started it. An unattended
  run shows no progress and may end with nothing to say (`run.NothingToPost`). A kind that
  is not in the table gets none of it. A query that needs kinds with a property takes
  them from the table as well (`run.NoMessage`). `Engine.offer` leaves the writing tools out
  before the model or `search_tools` sees them, and a call of one of them finds no
  tool. One that is `Approved` stays, because it changes nothing before the requester
  pressed a button. In the first turn after a run that stopped, all of them are left out.
- **Who steers a change.** `conversations.steered` is true while everybody in the channel
  steers the change of a thread. It decides only how a message is taken: the kind `Steer`
  instead of `Reply`, a correction of the run under way (`Thread.Changing`) instead of a
  request of its own, and a question that is open to everybody. Which projects may change is
  decided as before. Three places write it: `run.MakeSteerable` for a run that works on code,
  which sets nothing unless that run is still `working`, `Thread.Steer` for **Create MR**,
  and the ends: `Stop`, `Cancel`, `Drop`, `Withdraw` and the follower after the last merge.
  Each holds the lock of the conversation, so a call that outlives a `stop` cannot open the
  thread again. The follower ends nothing when `followed.reopened` has changed since it read
  the merge request. A restored copy of the database begins with no thread steerable.
- **How long.** A run has the steps and the time of `run.WithSandbox` where a sandbox
  is configured, else of `run.Standard`. `coding.Service.Stage` adds what the plan
  took. One without a thread never has more than `run.Standard`.
- **An answer with a form** is checked in `conclude` (`internal/run/alert.go`): that to an
  alert by the engine, any other by the `Form` of the parts, such as the result of a run that
  published (`internal/coding/result.go`). One that misses its form is followed by a note, a turn of the user right behind an answer of the
  same run. Nothing else stores such a pair, so the pair itself says that the run is in its
  second try, also after a restart, and no column does. `Engine.unanswered` and
  `Engine.crashed` (while `working`, bounded by `mostCrashes` so a crash or unreadable
  history during recovery cannot loop) post the answer in hand — the second answer if
  already stored, otherwise the first — when the second try fails or is given up. `asPosted`
  leaves the note and the answer that was not posted out of what later runs read; the stored
  conversation keeps both. The note must stay the only user turn behind an answer of its own
  run, so a run in its second try reads no corrections, and `nameLate` names them.
- **An alert that keeps coming back** has its count in its row of `alerts`. `Run.Recurs`
  reads it for the three that need it: `Compose` for the request, `sendBack` to ask for a
  proposal, and `finish`, through which every answer goes, to add the line. `finish` stores
  the answer with the line and the state in one transaction, so a restart either finds both
  or adds it for the first time. The conversation holds the answer without it.
- **Which tools it has.** A tool says in its `tool.Spec` what it needs of the run, and
  `Run.Without` leaves it out where that is missing, before the model, `search_tools` or
  a script sees it. `InThread` needs a thread, `InThreadOrSchedule` a thread or
  the run of a schedule, but not of a webhook, whose delivery somebody outside wrote.
  `Attended` needs somebody who waits for the answer. `InName` uses more than the
  requester's place in the channel, such as their search token, or plans something in
  their name: a run of a `Borrowed` kind, which somebody else started, does not have it,
  nor one in which somebody else answered a question or sent a correction (`Run.Guided`).
  The engine sets that as soon as the run reads the text, and the store finds it again after
  a restart (`corrections.user_id`). `ByPerson` needs the requester at hand to confirm it, which an
  app cannot. A tool that is there anyway and only sometimes needs a click, such as
  `mcp_call`, looks at `Request.MayAsk`.
- **Asked or not.** `Asked` in that table means that a person asked for this run just
  now. The others work in a smaller pool of places (`Limits.Unasked`), so that a flood
  of alerts leaves places for mentions.
- **A new kind** starts with `run.Accept` in the transaction that records its
  cause, with an event key that names the cause. A run that ends without a post
  is closed with `Engine.close`, and one without access with `Engine.withhold`, which
  tells who mentioned the bot.
- **A monthly budget** that is used up makes `run.Accept`, `Thread.Again` and
  `Thread.Improve` return `*settings.UsedUp`, whose text is for people. So does
  `Thread.Answer` for a question with `Holds`, because the work of a plan begins with
  its confirmation. Whoever starts runs has to handle it: roll back, so that nothing
  of the request is consumed, and tell the person who waits, or drop what nobody waits
  for. In `bot`, `within` does both for messages and clicks; `follow` replies to
  the comment on the merge request, and tells the thread instead of starting a repair.
  Work that has to go on
  when it is
  refused, or that posts before it starts its run, asks `settings.WithinBudget`
  first and sets `InBudget`: `!fork`, and `trigger`, which skips the time that is
  due or drops the delivery.
- **Calls** are known by the message they stand in and the provider's ID
  (`job.key`), because a provider may use an ID twice. Results, questions and
  effects use that key, and a tool gets it as `Request.Call`.
- **A run that was stopped** leaves its calls in the conversation. The next run
  first stores what became of them. A request the model declined is deleted from
  the conversation, and `request` leaves its message out of the thread.

**What the engine posts** goes through `Engine.post`: an answer, "Stopped." or a
question. The metadata names the run, and the call of a question. Below an answer
stand its footer and **Try again** when it can be repeated. The greeting in a channel,
which no request asked for, goes through `Guard.Announce`. A post in another channel
goes through an `access.Crossing`, which checks both channels, the switch and the person
again. `Refused` makes the same checks for the card, `Found` for the channels that are
offered when the request names one in words, and `Own` lists those of the bot. Between
the posts of one crossing the checks of the source and the person count for 10 seconds,
so take a new one for each card and each round of posts. A writing tool with text for
the model about an outcome nobody knows sets `Spec.Unsure`.

**Other packages join a run** as a `run.Part`: the tools and prompts it offers
(`Offer`), what it learns of the work (`Working`, `Calling`, `Ended`; not of a run
nobody waits for), the buttons it puts below an answer (`Buttons`), what an answer misses (`Form`), what stands
below an answer and changes later (`State`), and what a notice says about what the run did
before it ended without an answer (`Aside`). Each field is optional. An answer that was
posted is built again from what is stored with `Engine.Reshow`, which asks the parts once
more and edits the message. A part whose `State` has changed calls it; `chat.update`
replaces all blocks, so nothing but `Reshow` and folding may edit an answer. `run.Config.Parts` holds them in the order in which their tools, prompts and
buttons appear. `internal/assembly` joins the engine, the bot, coding and what follows a
merge request; the program and the tests (`house.Open`) both start them through it.

**Folding** is in `internal/run/fold.go`. `store.done` writes into `folds`, in the
transaction that ends a run with an answer in the thread, what that answer replaces: the
line, the message and who edits it. `Engine.Fold` makes one pass over the rows that are
due, and the program runs it every 5 seconds (`TendFolds`), so neither an answer nor the
end of a run waits for it. When a result folds, `planFolds` decides with the same facts as
the place of the state in `coding/follow/state.go`: keep both alike. Before an edit,
`Fold` and `Reshow` take the same lock of the run, and `Reshow` leaves a folded answer
alone. `run.Folded` returns the old texts of a thread. Whatever reads a thread from Slack
for a model puts them back with `slackapi.Unfold`; `slack_channel_threads` and the search
show the line. A cross-post reads the thread only for references to channels, and finds
none in a folded message. **Details** is a button that `internal/bot/details.go` handles,
and `render.Sections` turns the old text into the parts of its form.

## Crashes, starts and copies

**A panic ends one piece of work, never the process.** `internal/crash` turns it
into an error with the stack: `Guard` and `Safely` around each piece of work (a run, an
event, a click, a tool, a page), `Group` instead of `sync.WaitGroup`, because a panic in
a goroutine cannot be caught outside of it. Work that lasts as long as the process
starts with `keep` in `internal/app/app.go`, which starts it again after a minute. Never
write a bare `go` around code that can fail.

**`arrive` in `internal/app/life.go`** runs once before the first work and compares two
things with the row `installation`:

- Was there a request at work? `runs.at_work` is set while the engine works on a run, not
  while the run waits for its turn or for Slack. `run.CountCrash` counts one for each run
  that has it, and `Engine.serve` one for a run that ends with an error `settle` does not
  know. `Engine.attempt` gives up a request with three. A stored step sets the
  count to zero, and so does `leave`, which runs at every end the process chose: a stop,
  and the loss of the lock. It waits two minutes for a database that is away.
- Is this the same database? `home` holds the ID that PostgreSQL gave its cluster and
  the OID of the database, and neither goes into a dump. On another one the open rows of
  `run`, `bot`, `coding/follow` and `trigger` are closed, each by the function `Abandon` of
  its package. A package with open work of its own adds one: whatever could write, post or
  start by itself.

**What is old** goes once an hour through `forget`: handled events, rows of the ledger
with `run.Forget`, the messages, files, results and links of a conversation 90 days
after its last request, or the whole conversation when it was a direct message, with `opcache.Forget` the operational notes that have expired, and
with `settings.ForgetIgnoredBots` the ignored bots not seen for 30 days.
The rows that say who asked what in a channel stay, and so do `folds`, because **Details**
reads the answer and the question, which stay too.

**To add a migration,** write a file in `internal/db/migrations`, its number the highest
plus one. All new ones run in one transaction before the new version starts, while the
version before still works and may come back later. So a migration adds: a table, a column
that may be null or has a default. The gate refuses one that drops or renames a table or a
column, alters a column or truncates, and says how to remove what no version uses any
more. No statement that refuses a transaction, such as `create index concurrently`, and
nothing that holds a busy table for long. There is no way back but a later migration. A
table with content of conversations belongs into `run.Forget`; a test asks about every new
one.

**`lumi ask`** is a run like others: `internal/app/ask.go` stores one of the kind `Ask`,
works on it with an engine of its own (`Engine.Try`) and deletes its conversation. The
server passes over the kind `Ask`, and `run.Forget` deletes after a day what a killed
`lumi ask` left. `trace.go` is a `run.Part` of that engine and its `Trace`; it collects
the requests to the model and the calls, and prints them.

**A setting of the server** is one line in `variables` in `internal/app/config.go`, for the
models in `modelVariables` there, which `lumi decide` reads alone, or, for the proxy,
`egress.go`, with its check, so that `lumi check` finds a wrong one. Name it in
`docs/operations.md` and in `deploy/.env.example`; `internal/app/deploy_test.go` insists on
both, and that every setting the files in `deploy/` name exists.

`go run ./e2e/stack` builds the image of the server, starts `deploy/compose.yaml` with it
and the fakes, asks questions, restarts it, saves and restores the database, and removes
everything. With the name of an image it takes that one.

**To break the running program,** `e2e/chaos` runs many threads at once while the
process is killed, PostgreSQL goes away, and Slack, the model and GitLab fail or lose
answers. Then it checks that every request has one answer or one notice, that no write
happened twice and that nothing is left open. The gate runs one short storm. Run
another, or a longer one, after a change to recovery, delivery, locks or `effect`. Only
such a storm has comments on its merge requests, because each takes a minute or two:

    LUMI_CHAOS="seed=7 lives=20 storm=40s" go run ./cmd/check test ./e2e/chaos -run TestManyThreads

The same seed brings the same requests and faults; when they meet depends on the
machine, so repeat a seed that failed a few times. `kills=off` keeps one process alive
and notes its live heap, `coding=off` leaves out the coding run. A new kind of request
belongs in `lives.go`, what must hold for it in `verdict.go`.

## Runs without a message

`trigger.Scheduler` starts everything that happens at a time. There is one loop
in the process and no timer per entry: `Pass` starts what is due in the
database and says when the next look is worth it. So it does not matter whether
an entry came due while the bot worked, was stopped or was busy. `Poke` ends the
wait when something new is stored.

An entry is moved on in the transaction that accepts its run, and the event key
of the run names the entry and its time. A crash before the commit leaves both
undone, one after it leaves neither to do again. What is more than an hour late
is moved on without a run.

`followups` belong to the run that planned them; the thread, the person and the
message whose access counts are those of that run. A follow-up that is due waits
while `run.Thread.Busy`, and its `due_at` moves along, so that waiting never makes it
late. `request` reads the thread up to `Run.ReadTo`, which is
the source message for a request, and the start of the run for an unattended one, for
one that answers again and for **Create MR**.

`triggers` belong to a channel, and `settings` owns them: `AddTrigger`,
`EditTrigger`, `SwitchTrigger`, `DeleteTrigger` and `RunNow` hold the rules, the
limits and the audit log for the settings page and for the tool in a thread
alike. An `Editor` with a `Member` is a person of the channel, one without is an
administrator. Whoever calls them has asked Slack just before whether the member is
in the channel: for the tool the dispatcher with `Guard.DuringRun`, for a page
`visit.editor`, which also finds who the person is in Slack. The page sends a
fingerprint of what it showed (`TriggerEdit.Seen`), the tool none, because the model
changes only the fields it was asked to. `Store.Timed` wakes the scheduler after a
change.

The run of a trigger has no thread and no source message (`Run.InChannel`). Its
conversation is named by its event key, it keeps the name and the instructions the
trigger had when it started, and its answer is a new message in the channel. At
most four of them work at a time, within the places for runs that nobody asked for.

`Scheduler.Hooks` is the HTTP handler for everything under `/hooks/`. It stores a
delivery as a queued run and answers; `Pass` wakes what is queued, so a delivery
may also reach a process that waits for its turn to work. Only `AddTrigger` returns
the secret of a webhook (`Trigger.Path`), the database has its hash, and `redact`
knows the shape of the address.

`cron` has the times. It turns each time on the wall into the moments at which
the clock of the zone shows it: none, one or two around a change of the clock.
Whoever needs a zone takes it from `cron.Zone`: the package brings the data of the
zones along, and an unknown name is an error.

## Messages and clicks

`bot.Receive` stores what concerns the bot and acknowledges it; `handle` works
through a thread in order. The key of a stored event is
`kind:team:channel:timestamp`, so the same message counts once in however many
events it comes. A handler decides inside one transaction and returns `Then`:
conversations to wake, runs to interrupt, the 👀 on the message, a private note, a stored
reply, work for afterwards. A handler that fails is tried five times, then `giveUp`
closes the event. When only Slack is in the way there are more tries: 15 for a handler
that could not post and for a private reply, and six hours for a reply to the thread.

**A direct message** is a channel whose ID begins with `D` (`access.Subject.Direct`,
`run.Run.Direct`). `event.asks` makes each message there a mention, and `Guard.check` asks
whose chat it is instead of who is a member. What a run may not do there follows from the
same question: writing tools go with `Run.MayChange`, the others where they are offered. A
tool that starts something later or shows other people's threads must ask `Run.Direct`
too. Settings are found through `settings.Profile`, which leads every such ID to one row.

**A decision** takes seconds and holds up nothing, so it has a lane of its own,
named like its event. A new message of a channel starts there. A reply without a
mention passes through its thread first, where `reply` settles what needs no
judgement: controls, an open question, a muted thread. What is left moves with
`Then.Lane` to the lane of its event, where `judge` in `unasked.go` checks the
limits, asks `decide` and then, in the transaction that may start the run, checks
the settings and the thread again. The event stays open until then, so a restart
repeats the decision, `stop` can close it, and a reply below a new message waits
in the lane of that message. Decisions end in any order, so `joinIn` asks whether a
request has read the message already (`Thread.Read`) before it corrects a run or
tells somebody something. The reply of a colleague to a question that is open to everybody
is decided in a lane that also names the run and the call (`waited` in `steering.go`), so
that it can only answer the question it was written for. A follow-up is no request: what it read still gets its answer. Every way out names its reason in the log.

**A repeated alert** is found in `repeats.go`, after the decision and in the same
transaction. `alertKey` makes the hash of a title and, when the title is
the second line, of the line above it, and `alerts` has a row for each alert
with one: with the event key of its run, or without when it was a repeat, and with how
often that alert came in 30 days and since when. Its runs are those of the kind `alert`
in its thread (`itsRuns`), because another try has an event key of its own; the column
`event_key` is written for the version before. `keepAlert` deletes what is older and
counts what is left by the same clock. The lock on the channel, which `judge` holds,
lets only one of two equal alerts start a run. `unwanted` asks the same `repeats` before
the decision, so that a limit on runs does not hold back a repeat; `accept` checks the
limits again when it is none after all. A repeat has
no conversation, so `concerns` looks into `alerts` too when a message is deleted. The link
needs a call to Slack and the first run may end meanwhile, so the stored reply only names
the first alert (`Reply.Repeats`), and `post` writes the line when it is posted. Its `Text`
is the line that promises nothing, for a version before this one that finds it in the
database.

**A bot as a sender** is a `Subject` whose user is a bot ID (`IsBot`). `access`
asks the settings whether it is trusted wherever it asks for the membership of a
person, and tells it nothing. A person for whom a trusted app writes is the person.
The message of a bot that nobody trusts is dropped before it is stored. `concerns` only
puts the bot into a queue in memory, and `Bot.RecordIgnored`, started with `keep`, writes
it to `ignored_bots`; when the queue is full or the write fails, the log says so and the
count is too low. So an alert storm never delays an acknowledgement.

**A vote** is a row in `votes`; the page **Analytics** reads them with
`settings.VotedAnswers`. The buttons that answer again carry all they need in their
value, because the details are stored nowhere. `Thread.Improve` starts the run with
the model and effort of the button. When the button changes the model, it writes
that to `conversations.model`, which comes before the model of the channel until
`!restart`.

A request, a correction and a typed answer are read with the same
`slackapi.Message.Content`, so attachments and escapes look alike in all three.

| To add | Place |
| --- | --- |
| a word that controls | `read` in `internal/bot/message.go` recognises it, `controlled` in `requests.go` acts |
| a command with `!` | `Bot.OnCommand`, see [Commands](#commands) |
| a reason to start nothing without a mention | `unwanted` in `unasked.go` before the decision, `joinIn` for the state of the thread after it |
| what the model that decides reads or is told | `internal/decide` |
| another event | a kind in `delivery.kind` in `message.go`, which drops the rest, and its case in `handle`; `joined.go` is an example |
| a button | `render.Buttons` in the message, `Bot.OnClick(name, action)` for the click; the action ID may carry a suffix after `:` |
| a form | `Bot.open` from the click of a button, `Bot.OnForm(callback, form)` for what was sent, within 2.5 seconds: `Bot.submit` checks who sent it as for a click and shows a refusal or a `Mistake` in the form; `forms.go` has the parts |

## Commands

`request.Command` recognises a command, `Bot.find` looks up its name and
`Bot.command` runs it. `!help` and the list a wrong command gets are made from the
registered commands.

- A `Command` has two parts. `Do` checks and reads, also in Slack, and returns
  `Work`, which changes the database in the transaction that handles the event.
- A **stored reply** (`Then.Say`, and `Then.Tell` for a private note) is an event of
  its own in `slack_events`, added in the transaction that closes the handled one, so
  a change and its confirmation commit together. A form has no event to close; it adds
  the reply with `Reply.queue` in the transaction of its change. Replies are posted
  once, in lanes of their own, one for each thread and one for each person there who
  is told something privately. So they keep their order and hold up nothing else in
  the thread. What only people of this workspace may read goes into `Reply.Unshared`, all
  the blocks with it, and into `Reply.UnsharedText` when the text names it too:
  `Guard.Post` and `Guard.Whisper` take them instead of `Blocks` and `Text` when Slack
  says right before the post that the channel is not shared. Such a private note is not
  repeated while Slack asks to wait; the next try of the stored reply asks about the
  channel again.
- **Metadata** `lumi_reply` marks answers to commands, so that `request` leaves
  them out of what the model reads.
- **Forms** store nothing before they are sent. What a form is about travels in its
  metadata with the fingerprint of the settings it shows, and the rights are
  checked again.
- **Restart and mute** are columns of `conversations`. `epoch` counts the
  conversations with the model in one thread: a message belongs to one, and only
  those of the current one are read. `muted` is checked in `run.Accept`: a run
  starts in a muted thread only if its kind is `Asked`. What starts runs by itself
  needs no check of its own.
- **A fork** is a conversation with `forked_thread` and `forked_ts`; `request`
  reads that thread for the first request of every epoch.

**To add a command,** write one file in `internal/bot` with a function that calls
`Bot.OnCommand`, and call it in `addCommands` in `commands.go`; `threads.go` is the
smallest example. `Direct: true` lets it work in a direct message. `Name` may have two words, `Args` is what the list of commands shows
behind it, and without `Args` the command takes no text. `Members: true` when only full
members may use it, which every change of settings needs. `errUsage` answers with the
syntax. Confirm a change with `confirmation`, tell the sender alone with `tells`. Text
of a person or a service goes into `literal`, `render.Plain` or through `render.Escape`.

## Settings pages and API

`ui` is one `http.Handler` and holds no state of its own except what Slack told
it a moment ago (`directory`): lists of channels and names of bots. `app` puts the
health checks and the [webhooks](#runs-without-a-message) in front of it. Every
process serves pages, also one that waits for another one to stop working, because
pages only read and write the database.

- **Who.** Each address is registered with a role: `anybody`, `member` or
  `admin`. `visit.enter` finds the account by its session, or by its token under
  `/api/`, with every request, so a disabled account or a closed way in counts at
  once. A page and the API route next to it call the same function of `settings`.
- **Members of a channel.** What only people in a channel may change, such as its
  skills, is registered for `member` and calls `visit.mustBeInChannel`: it asks Slack
  for the account with the e-mail address of the single sign-on, each time.
  `visit.editor` does the same for what runs as the person who changes it, and also
  says who that is in Slack. `visit.lockedOut` gives the reason to a page that hides its
  buttons. A password account is nobody in Slack.
- **Direct messages** use the parts of a channel's pages with the ID `direct`. The list
  `servesDirect` in `direct.go` names the addresses that take it, and `visit.enterPlace`
  refuses all others, members, and the ID of a single chat. An address that direct
  messages need goes into that list. A page for everybody that shows changes, budgets or where
  something is used leaves these settings out for members (`ChangesForMembers`, `users`).
- **Changes** go through `settings` or `accounts`, which check and record them. What
  two people may edit at once carries a fingerprint of what the page showed, and
  the write compares it under the lock of the row.
- **From a browser** a change must come from this address
  (`http.CrossOriginProtection`), and the cookie is bound to the host. Pages have no
  script and the policy in `ui.go` forbids it, so text of others that slipped
  through the escaping of `html/template` could not run either.
- **Figures.** `usage.Store.Report` computes everything on **Analytics** in one
  transaction from `model_requests`. It first sums the requests of each run into the
  temporary table `parts`, which most figures read; without it a year with a million
  requests takes longer than a page may. The page adds names, links and charts. A chart
  (`draw` in `figures.go`) is HTML with an SVG for each column, whose sizes are
  attributes, because the policy forbids styles in the page. A colour belongs to a
  series and comes from the style sheet.
- **Errors.** `explain` turns the errors of the lower packages into a status and a
  sentence. Anything it does not know is logged, and the page says only that
  something failed.

**To add a setting,** take a column in a new migration, a field in `settings.Defaults`,
`Choices` or `Channel`, and its check in `internal/settings`. For all connections it is a
field in `settings.Connection` and its column in `connectionColumns`. A change goes
through a function there that records it with `settings.Record` in the same transaction.

**To add a page or a section,** write one file in `internal/ui` and a template of the same
name, like `trustedbots.go` and `trustedbots.html`. An `add…` function, called in
`New`, names the addresses, each with who may use it: `u.on("POST /…", member, f)`.
`u.addCard(page, template, load)` puts a section below an existing page (`defaults`,
`channel-settings`, …) and `u.link` a page into a menu. `f` gets a `visit` with the
session, the workspace of the address and the parsed form. It ends with `v.show`
for a page, `v.done` after a change, or `v.again(err, page)`, which shows the page
with the reason; there the template fills its fields with `.Typed`. Use the parts in
`parts.html`, `confirm` for whatever loses something, and no script or inline style.
The same change for scripts is a route in `api.go`.

- A tab of a channel is `u.link(ofChannel, …)`, a handler that ends with
  `u.showChannel(v, "schedules", fill)`, and the template `channel-schedules.html`; see
  `triggers.go`. `showChannel` takes its data from a field of `channelPage`.
- A new name in a path, like `{id}`, also goes into `pathNames` in `visit.go`, so that
  text that cannot be an ID answers 404 before the handler sees it.
- The fingerprint of a form is as in `saveDefaults`; `retype` when a refused save keeps
  the text.
- People are shown with `u.people`, which asks Slack for all names at once.
- A secret that is shown once is part of the answer to the form, without a redirect
  and never in `v.done`, whose text goes into a cookie. What it belongs to is removed
  again when that answer cannot be sent (`addTrigger`).

Test it with `signedIn(t, …)`, `open` and `submit` in `internal/ui/browser_test.go`.
`TestWhatAMemberMayDo` lists every address that changes something. Add an entry with
`hostile` text to `furnish`: the tests that follow every link then check the page.
Look at each page once, on a phone's width and in dark mode too. With
`LUMI_TEST_PAGES=<an empty folder> go test ./internal/ui -run TestName`, every page
the test opens is a file there, and `….after.html` the answer to a form.

## The import

`internal/settings/legacy` reads the store of the TypeScript version, SQLite and
PostgreSQL through the same `database/sql` statements, in one read-only transaction.
What it writes happens in one transaction of the new database, and a dry run is the
same work with a rollback at the end.

- `records` lists one function for each kind of record. It reads with `each`, writes
  with `put` and says with `comes`, `stays` and `then` what the report shows. Large
  tables go through `copy`. It joins `installations` and `channels`, because old rows can
  outlive both.
- `rest.go` names what does not come over, table by table, with the reason. A table
  that is in none of its lists is reported as unknown, so nothing is lost in silence. To
  take over more, move its tables from `staying` to `taken`, change `testdata/report.txt`
  and test with `both`, which runs on both old stores. A new kind of connection comes over
  by itself.
- The old store has the names and hashes of the tools of an MCP server, not their inputs.
  Both versions hash a tool the same way, so a selection stays valid. The rows wait
  without inputs until `ListTools` has the first list (`Server.Listed`).
- `vacant` refuses a database with rows. It takes the lock of the working server
  (`db.Unused`), so neither a server nor a second import can write meanwhile.
- A SQLite file without a `-wal` file is in use by nobody and is read as immutable,
  because SQLite would otherwise leave files of this user next to it. If it changes
  during the import, nothing is imported.

`testdata` holds one old store of each kind. `make.mjs` says what is in them; all values
are synthetic. `make.sh` made them with the image `admin` of the TypeScript version, which
the [cutover](cutover.md#the-typescript-version-in-this-repository) says how to build.

## A model request

A conversation is a list of messages in neutral blocks (`llm.Block`). What a
provider wrote is kept beside them in its own form. `llm.Catalog.Send` does the
same for every route:

1. Leave out what another route wrote for itself. When the request allows no
   searches, put a record in place of each earlier one (`withRecords`): a call that
   carries its own result in `Text`, so nothing separates or shortens the two.
2. Leave out files over the limit, shorten the conversation to the model's
   budget, and give every tool call a result. The outcome depends on the
   conversation alone, so the next step begins with the same content and is read
   from the cache.
3. Let the route encode it, send it and read the stream. Nothing is shown or run
   before the reply is complete, so a broken one is simply asked for again.
4. Hand each attempt to `usage`, which stores one row with its tokens and price.

`llm.Catalog.Ask` is the same for one short JSON answer. A caller names itself in
`Request.For`; that is what a row is counted for.

**What costs the cache.** A provider reads from its cache only what begins like an
earlier request, in the order tools, instructions, messages. Claude's cache is lost from
the first change on:

| Change | Read again at the full price | Claude's earlier thinking |
| --- | --- | --- |
| `System`, a tool that is declared in full, `Searches` | everything | is left out |
| `NoTools`: the last step, too little time, the second try of an answer that missed its form | the messages | stays |
| an earlier message, such as when the conversation is shortened | from there on | from there on it is left out |
| a tool that a search loads | nothing | stays |

The last row is why Claude gets the tools of `Request.Findable` as deferred
([D69](decisions.md#d69-claude-gets-every-tool-at-once-most-of-them-deferred)). `antTools`
declares them behind all others, the same ones in the same order at every step, and
`antMessages` puts a `tool_reference` for each name of `Block.Loads` in place of the text
of the search. `tool.WithLoads` reads these names from the stored result before each
request, and nothing of it is stored, so older conversations, another model and a restart
need no care. The `seal` holds a deferred tool where the first reference to it stands,
and leaves one that nobody has found out of it. So does the provider.

`Reply.Sent` holds marks of what the accepted request began with; the engine compares them
with those of the step before and logs the result.

## Coding

A thread that works on code gets a sandbox: a container with checkouts, a shell,
Docker and a browser. What is in it can be lost at any time. What counts is in the
database, and no credential ever goes in.

```mermaid
flowchart LR
    GitLab -->|clone, with the credential| Depot[coding/depot, scratch]
    Depot -->|bundle| Sandbox[lumi sandbox]
    Sandbox -->|bundle of the changes| Depot
    Depot -->|checked| DB[(checkouts.bundle)]
    DB -->|restored| Sandbox
```

| Package | Owns |
| --- | --- |
| `coding` | the tools, the stage of a thread, the life of a sandbox, secrets in files, stored work |
| `coding/plan` | what a plan is, its check against the clones, its text for Slack and for the model |
| `coding/publish` | what a thread has at GitLab: branch, merge request and its description |
| `coding/follow` | what becomes of a merge request: its state in the thread, repairs, the end of the draft, requests from a comment |
| `coding/review` | a review as comments on a merge request, and the reviewer that reads a change before it is published |
| `coding/depot` | clones, bundles, the check of what a sandbox hands back, commit and push |
| `coding/box` | what a runtime does: `Create`, `Look`, `List`, `Delete`, `DropCache`; `docker` and `kubernetes` are the two |
| `sandbox` | the messages between server and sandbox, and the client |
| `sandbox/daemon` | the other end: commands, files, search, Git, dockerd, Chromium |
| `sandbox/shim` | `docker` and `docker compose` in the sandbox, which put every container on its network |

- **The daemon** is `lumi sandbox`. It answers calls on port 17080 and starts
  nothing by itself. Every call that changes something carries the ID of the tool
  call, and the daemon keeps the outcome, so a server that lost the answer or was
  restarted asks again and gets it. Raise `Protocol` in `sandbox/wire.go` with every
  release that adds, changes or removes a call: only that number tells a server that a
  sandbox is of another version (SBX-38).
- **Commands** are started and then followed with long polls. The name of the last
  one is stored before it starts. After a restart the same call finds it running or
  finished; if the sandbox is gone, the model reads that nobody knows what the
  command did, and it is not started again.
- **Life.** `sandboxes` has a row for each thread. The name is stored before the
  container is made, so whatever a runtime lists beyond that is an orphan. Each tool
  call goes through `Service.open`: may the channel still read the projects, is the
  sandbox there, and if not, a new one with the stored work. One lock for each thread
  keeps saving, retiring and tools apart. `Sweep` runs every 30 seconds. `Config.boot`
  waits for a sandbox; `lumi sandbox-check` uses it too, with an installation of its own,
  so that no server takes that sandbox for an orphan (`isolation.go`).
- **Files of the thread** that `provide_attachment` placed have a row in `provided_files`
  (`coding/attachments.go`). `session.expect` writes it before the first byte is sent, and
  in the same transaction takes the package cache away from other threads and marks the
  earlier checks. No row is deleted alone: the row says that content of the file may be in
  the sandbox, the stored changes or the results of checks, also when it is `gone`.
  `cacheFor` and `Follower.fit` ask for it. What else keeps something from a sandbox
  beyond its thread, or shows it to others, must ask too.
- **Recordings** of scripts lie in `.acceptance/` of a checkout, which the daemon hides
  from its own Git and from that of the commands. `publish` has it `attach` one: the
  daemon converts it as the user of the commands and keeps it under a name made from its
  content, so asking again gives the same file.
- **Secrets in files** go through `session.mask` on the way to the model and
  `place.restoreSecrets` on the way back (D21). A tool that shows output of the sandbox
  must use them. What goes to GitLab goes through `session.hide`, which leaves no
  markers either, and `session.newSecrets` looks for secrets in a change.
- **Rule files** are shown once for each `epoch` of the conversation, and once more
  to a coding model that starts afresh with a plan and to a request from a merge
  request comment, which do not see what was read before (`session.reader`). The daemon
  keeps which ones, because a new sandbox shows them again anyway.
- **The rules of `tool`** hold here too, with one addition: `Spec.Changes` marks a
  tool that changes the sandbox and nothing outside. It is not an effect, because the
  daemon knows the call, and it is left out where a run may only read.

- **Stages.** Before each step `Service.stands` reads from the database where the
  thread stands: answering, planning or changing. That decides which tools the run
  has, its model, and what this model is shown (`run.Stage`). Nothing is handed from
  one run to another (D24). A run that asked about a plan stays in planning when the
  models of its channel change, so the plan can still be answered. `Service.tools` pairs
  each tool with the stages it exists in. A run nobody asked for (`Run.Unprompted`) has
  no tools for code. An app has no tool that plans, because only a person can ask for a
  change. A run that may change code can search the web in every channel
  (`Offered.Searches`), until the conversation is private.
- **Plans.** `propose_plan` checks a plan against the clones, stores it in `plans` and
  puts it in force in the same call (D73). It has no row in `questions` then, so never join
  the two without an outer join. When it runs again after a crash, it finds its plan in
  force and asks nothing. The plan in force is the last one that was asked about or
  confirmed, if it is confirmed and nobody canceled since: the view `plans_in_force`. Its projects are in
  `planned_projects`. A row in `publications` refers to the row of its project there,
  so the database refuses one for a project or a target outside the plan. The next plan
  of a run is compared with the one it showed last (`lastAsked`). Only a plan whose
  question has a `message_ts` or was answered by a press counts as seen, so any other is
  shown in full, and a message does not confirm it.
- **Which projects may change** is decided by code, not by the model. `session.unnamed`
  lets a project pass when the thread has a publication of it, when it stands in
  `allowed_projects`, or when a person typed its name. For that `Service.typed` reads the
  thread from Slack again, because what the model was shown mixes people with apps, quotes
  and pages, and `plan.Typed` leaves out what a person only quoted. Every doubt, such as an
  error, a longer thread or two projects of one name, counts as not named, and then the
  person has to press **Allow changes**, or **Build it** when the plan is shown first. Nothing but
  such a press writes `allowed_projects`, with whoever pressed.
- **Publishing** always goes the same way, after a crash too (D26). `session.snapshot`
  takes the files, checks and stores them, `session.evidence` decides from the table
  `checks` whether a failed check holds them back, and `Publisher.Publish` reads what is
  at GitLab and does what is missing: push, uploads, merge request. `job.admit` asks
  before each write whether it is still allowed. `publications.commits` has each commit
  before it is pushed, and `sending` is true while an outcome is open. `base` is the commit
  the published clone is based on. It is emptied together with that clone, so nothing is
  published from a new one.
  `Publisher.Claim` looks at both before an error may say that nothing was published.
  `publish` is therefore no tool with `Writes`: the engine calls it again, and it finds
  its own work.
- **What the thread shows** of a change comes from `Service.Calling`, which observes
  the calls of a run and pins the steps on its status message.

- **Following** (D63). `Follower.Tend` passes every 30 seconds, asks the database which
  merge requests are due and reads the To-Dos in every other pass. A GitLab that says
  its rate limit is reached is asked nothing more in that pass. Nothing is subscribed or
  kept in memory: a merge request is followed because it stands in `publications`, and
  `followed` says what the thread was told, when to look again and how often the bot
  repaired. `stop` stores its time there, `stopped_at`, and counts for every publication
  that began before it, also for one whose push is on its way. `look` reads GitLab without
  a lock, `judge` turns what it read into a verdict, and only then is the
  conversation locked (`run.Lock`), looked at once more and the state stored together
  with what follows from it: a message (`bot.News`, which stores it as an event of the
  thread) or a run. So a crash repeats a look and never a message.
- **Where the state stands** (WCH-45) is worked out at every look and stored nowhere: the
  newest run of the conversation with a delivered answer that has the project in
  `runs.published` (`place` in `state.go`). `store.done` fills that column in the transaction that
  closes the run. `followed.wanted` is the state as it should be and `shown` what Slack
  confirmed, both with the buttons; `shown_run` is the place that was dealt with last and
  `seen_run` the one at the start of the last look, so a new place is due at once and an error
  waits for `look_at`. `show` edits the new place first, then clears the old ones, and
  stores that it is done last: whatever breaks off is repeated. `State` gives
  an answer its first state before there is a look. The state is stored as Markdown;
  `slack` turns what this package writes into the format of a context block.
- **The press** (WCH-48) only stores who pressed, `followed.ready_by`, and makes the merge
  request due. `alone` compares it with what the look read, so a look never clears a press it
  has not seen, and `follow` leaves `look_at` alone when somebody pressed meanwhile.
  `publications.draft` becomes `ending` before GitLab is asked. From then on the end is finished
  before anything else, whatever the pipeline does, and only then is the verdict settled.
- **The reminder** (WCH-42) is the last step of a look, in `remind.go`. It does not go
  through `bot.News`, which tries for hours and could deliver it at night or after a mute.
  Everything is checked once more and the message posted at once with `Guard.PostOnce`,
  whose key names the thread and the project; `reminded_at` is stored after that. A
  crash in between, and the next look finds the message by its key.
- **Repairs** are runs of the kind `Repair` with the pipeline in their event key.
  `bound` names the one project such a run may publish; `Service.bound` asks it.
- **The end of the draft** and everything else the bot writes on a merge request that is
  no publication goes through `publish.Desk`, which holds the access of one channel to
  one project. A write that may have arrived is looked up, never sent again blindly.
- **A comment that asks for a change** waits as a row in `gitlab_comments` until its
  thread is free, then becomes a run of the kind `Comment` (`Apart`). `Follower.Compose`
  gives that run its whole prompt and checks everything again that let the comment in;
  `Service.Adopt` takes on what somebody pushed meanwhile. The reply is stored
  before it is sent, and a note on GitLab is looked for before it is sent twice.
  GitLab marks all To-Dos of a merge request as done when the bot replies there, so
  `overlooked` then finds later comments by their text. That is why `asksIn` has to know
  code blocks, although GitLab makes no To-Do for a name in one.
- **Comments of a review** are effects of their own, one for each text and place, under
  a key with the project, the merge request and the commit. `reviewed_commits` lets one
  run comment on a commit. The tools need no sandbox.
- **The review before publishing** (D62) runs in `Service.publishOne` on the checked
  tree. `review.Reviewer` is a small loop of its own over `llm.Catalog.Send`; its calls
  go through the dispatcher as `Request.Use`, which marks them as `Nested`, so that they
  take nothing the author has yet to be told. The report is kept in `change_reviews`.

**Tests** start the daemon as a process through `e2e/boxes`, with a real Git server
in `e2e/fakegit` that also takes pushes. `e2e/fakegitlab` reads its branches and can
lose an answer before or after it did what was asked. It has pipelines, comments,
To-Dos and members too, and tells what GitLab would have taken for a command or sent
as a notification. `e2e/coding_test.go` goes from the message in Slack to the merge
request and the reply to a comment on it, and kills the server on the way. The model of
the author and the one of the reviewer are apart in `internal/coding`: `bench.second`
answers what `publish` asks.
`internal/coding/docker_test.go` uses containers of the engine the gate runs in: it
has the build tag `docker`, and the gate gives the socket of the engine only to the
tests with that tag. `e2e/fakekube` is the API of a cluster.
`go run ./e2e/sandbox <image> <runtime>` tries an image with the rights of the template
for Kubernetes under any runtime Docker has, such as `runsc`; the workflow that
publishes the images does it under gVisor. No test covers a real cluster or a real
GitLab.

## Code Mode

Model-written TypeScript runs in QuickJS compiled to WebAssembly, inside the
server: 64 MiB, 15 seconds, no file, network or environment access. A script can
only call the read tools of its run. `tool.Reads` is its way to them: it looks up
the assigned tools again for each call and goes through the dispatcher.

`codemode` first starts the program itself again, only for this script, without
its environment and with a limit on its memory, to remove the types with esbuild
([D4](decisions.md#d4-code-mode-inside-the-server)). Then it starts a fresh
interpreter in one of four reserved blocks of memory. `guest.go` is the JavaScript that runs around the script. It writes calls, log
lines and the result as lines of JSON to its standard output and reads answers
from its standard input; `bridge.go` is the other end and trusts nothing it
reads. An empty line there means that no answer has come yet, so the script can go
on. `inZone` is the one question that is answered at once, between two reads, with the
data of the time zones in `cron`; the interpreter has neither zones nor locales, so
`guest.go` refuses the calls that would ignore them. Four scripts need up to 300 MiB,
on top of what the server uses.
