# Mastra application

The default deployment in `deploy/compose.yaml` runs the shared Mastra agent,
the native Slack adapter, PostgreSQL and the credential-owning CLI runtime.
Slack and Studio share one agent for answers and on-demand read-tool discovery.

## Runtime ownership

The agent package is `apps/agent`. Its source has explicit owners:

- `mastra/agents/coding.ts` defines the agent, with shared configuration for model,
  memory and bounded defaults. Mastra owns execution.
- `mastra/tools/` binds framework tools to current application authority.
- `application/` composes trusted configuration, service bindings, agent service,
  HTTP endpoints and Studio. `bootstrap/` contains executable entrypoints.
- `integrations/` owns GitLab, Slack, Atlassian, Datadog, Cloudflare, model providers
  and credential-service adapters. `infrastructure/` owns storage and process helpers.
- `domain/authorization`, `domain/files` and `domain/delivery` own current
  policy, exact file receipts and delivery.
- `contracts/` owns canonical wire vocabulary. The generator produces standalone
  admin/Slack clients so those process images retain their own dependencies.

The Slack receiver runs in `apps/slack`. The credential-owning CLI runtime
runs in `apps/tool-runtime`. Studio and Slack use the same agent definition.

Native diagnostics use Mastra's `ConsoleLogger` with bounded segment IDs,
durations and token counts. Studio persists bounded traces, metrics and logs. Slack persists these signals
when the [shared telemetry store](#shared-telemetry) is enabled. Exporters
omit prompts, answers, tool payloads and arbitrary metadata. Application
delivery receipts remain authoritative.

One small version-specific suspension decoder remains in `mastra/runtime/inspection.ts`:
the pinned public observation API does not recover a cold question when its
replay cache is empty. Keep the cold-inspection regression when upgrading Mastra.

Mastra's pinned Agent/createDurableAgent, Memory/PostgresStore, top-level
`ask_user`, native resume/abort, processors and workflow inspection own execution.
Automatic durable/workflow recovery stays off. The `native_agents` tables
retain identity, admission/input provenance and external-effect receipts,
including the merge request receipts in `publications`. Answer attachments use
`nativeInputHandler` and `createNativeInputClient`, then native inline messages.
No file sandbox or FileUploadProcessor is created.

Where the application keeps its own mechanism instead of a Mastra feature:

- Each segment builds its own `Mastra` instance. The agent is assembled from the
  run's pins: instructions, tool and MCP pins, model binding, guard and workspace.
  Mastra's workers (schedules, recovery, background tasks) would need a long-lived
  instance with `startWorkers()`, and none of them is used.
- Every tool that reads data or has an external effect checks current authority
  itself: read tools, MCP tools, Code Mode, coding tools,
  `schedule_followup`, and the workspace tool hooks. `ask_user` and `chart` have no external effect.
  Agent-level tool hooks are not used, because under `createDurableAgent` Mastra
  does not apply them to tools loaded through `ToolSearchProcessor`.
- Slack runs through the own Socket Mode adapter rather than Mastra channels.
  Channels need Mastra's HTTP server and an Events API webhook, keep their dedupe
  in memory, and leave the check of who may talk to the agent to the application.
  The adapter acknowledges an event only after durable intake and rechecks Slack
  authority before every post.
- Prompt text stays out of `native_agents` (`accepted` keeps no text) and out of
  telemetry, with one exception: `forks.prompt` keeps the prompt of a
  [`!fork`](channel-commands.md#fork), so Retry, Resume and a re-answer of the
  fork's first request can use it in full (the new thread's root shows only an
  excerpt). The first request uses it even if the `!fork` message was edited
  before it started; Retry, Resume and re-answer use it only while that
  message stands unedited. Rows of failed and unfinished forks stay, as
  [Fork](channel-commands.md#fork) describes. Mastra memory keeps each thread's input and response messages,
  including tool results, in `framework` for the 40-message history, and
  `deliveries.text` keeps the answer.

The application resolves the selected key in the deployment catalog and
binds the route, model, connection and hosted-search capability to the
admitted segment. All model SDKs share a guarded in-process HTTP transport.
It checks the exact inference endpoint, request and attachments, current
authority and cancellation at dispatch. The credential files are mounted
in the execution process only. The ledger reports attempts and available
token usage to admin, with billed USD marked unavailable.

Startup uses validated admin synchronization/ETag transport directly,
refusing unavailable, regressing or conflicting config. The existing authenticated
channel-memory proxy/client runs on loopback, with admin as the source.

Read tools reuse Mastra `createTool`, typed catalogs, validators, and the
credential-owning CLI runtime clients. GitLab reads, Atlassian reads, Datadog
reads, Cloudflare reads and Slack user lookups remain bound to current channel
policy and the assigned instance. Code Mode is available when it is assigned.

Provider web search is available in Slack and Studio when the
channel has a ready assigned `webSearch` instance and the actor has `tool.use`
authority. The selected model must enable hosted search. OpenAI Responses uses
`web_search` with a one-call limit per request. Anthropic Messages and
Vertex Claude use `web_search_20250305` with `maxUses: 1`.
Hosted search executes inside a model request, so current search authority
is rechecked at the final dispatch boundary rather than an application tool hook.
Revocation or replacement fences subsequent dispatches and delivery.

A model request that fails before its answer starts is sent again at most
three times, within the request's own deadline. Every dispatch checks current
authority again and has its own row in the cost ledger.

- A dropped or refused connection is retried after 250 ms, 1 s and 3 s. So is
  an egress proxy that closes the connection without answering the CONNECT.
- A CONNECT that the egress proxy refuses with a 5xx status, 504 included, is
  retried after 2 s, 5 s and 15 s: the proxy could not reach the upstream, and
  nothing of the request was sent. No retry starts later than 2 minutes after
  the first dispatch; when the next wait would pass that, the request fails at
  once. Any other status, such as 403 for a host that is not allowed, is final.
- HTTP 429, 502 and 503 are retried after 2 s, 5 s and 15 s, or later when
  `Retry-After` asks for it. A `Retry-After` above 30 s ends the request, and
  no retry starts later than 2 minutes after the first dispatch.
- HTTP 404 without a JSON content type is retried the same way. A proxy in
  front of the provider answered it, not the provider. When no retry is left,
  it fails as `transient`. A 404 with a JSON content type comes from the provider, an
  unknown model for example, and fails at once as `model_unavailable`.

Any other status, and a failure after the answer started, ends the run with
the failure notice. No other model takes over. Each failed dispatch is logged
as `model dispatch failed run_id=… attempt=… status=…`; `retry_in_ms=none`
marks a refusal that is not retried. Without an answer, `status=0` comes with
the error's `code=…`, and `reconnect=false` marks a failure that is not
retried. `connect_status=…` is the status with which the egress proxy refused
the CONNECT.

Actual provider-executed call/result pairs produce counts-only receipts in the
existing native action records. Queries and result bodies are not copied there.
The live `tests/live/scenarios/web-search.json` scenario requires a new confirmed
search for its first question, service-dependent facts and source URLs. It runs discovery
through the shared agent. Search results do not prove direct page retrieval.
After a GitLab read latches the conversation, its last question must complete
without a search.

Direct page fetching uses the Mastra `web_fetch` read tool.
`NATIVE_WEB_FETCH_MODEL`, `NATIVE_WEB_FETCH_API_KEY` (or `_FILE`) and
optionally `NATIVE_WEB_FETCH_BASE_URL` read pages with Gemini's URL context
tool. Google retrieves the page, so nothing in this network does. Current
assignment/actor checks surround each read. Without reader configuration or a
ready assignment the tool is absent. The base is the Gemini API's
`https://generativelanguage.googleapis.com/v1beta` by default; a gateway must
serve `POST /models/<model>:generateContent` with `x-goog-api-key`. Use a Flash
model: the request turns thinking off. `web_fetch(url, question)` then returns
the reader model's answer to one question, not the page. It fails unless the
API itself reports the requested page as retrieved. The URL and the question go
to Google; pages behind a login or in a private network cannot be read. Reader
requests are not in the cost ledger. HTTP 429, 502 and 503 from the reader are
retried after 1 s and 3 s, or later when `Retry-After` asks for it. The whole
call, waits included, ends after 45 s; a wait that would pass that ends it at
once.
On the Compose stack, `native-deployment.mjs` selects
`deploy/compose.web-reader.yaml` in gateway mode when `NATIVE_WEB_FETCH_MODEL`
is set: the key comes only from `NATIVE_WEB_FETCH_API_KEY_FILE` as a Compose
secret, and the egress proxy admits the reader's API host on 443 from the
tools network.

The pinned Mastra built-in fetch tool is not used: it owns raw
Node HTTP requests and DNS lookup with no proxy injection. Native fetch
receipts retain hashed call/URL/content identities and byte counts, never page
bodies. `tests/live/scenarios/web-fetch.json` requires fresh direct reads of the
fixture URL before and after a GitLab read latches the conversation, and
refuses search substitution. Between them, a page without a posted link must
not be fetched.
Studio uses the same binding.

### Web lookups after private reads

A web lookup could carry private tool output out in a URL or a search query,
for example after a prompt injection in a thread, a file or a tool result.
One policy in [`web-access.ts`](../apps/agent/src/application/web-access.ts)
guards Slack runs and Studio:

- **Private tools.** Every tool counts as private except `web_fetch`,
  `web_search`, `ask_user`, `update_steps`, `chart`, `offer_change`,
  `schedule_followup`, `stay_silent`, `propose_plan`, `route_to_coding` and
  the tool search's `search_tools` and `load_tool`. So the service reads,
  MCP, skills, coding, workspace and sandbox tools, the channel webhook and
  schedule tools and `execute_typescript` latch, and so does a tool added
  later until it is listed.
- **The latch.** Before a step's tool calls run, a private one sets the
  conversation's latch and commits it. A run that cannot store it ends
  before the tool runs, in every mode, and logs
  `web_lookup_latch_unconfirmed` with the run ID, the tool and the reason.
  A Slack thread keeps it as `web-taint:<epoch>` in `native_agents.actions`
  for the whole thread, across model changes and `!restart`: a new
  conversation reads the thread from its first message, the app's earlier
  answers included. So a new Slack thread starts clean, and after
  `!restart` the next conversation starts clean only if no earlier
  conversation of the thread was latched (and each has a clean marker).
  A GitLab mention or CI repair run keeps its own
  state and is private from its start. A `!fork` thread reads its source
  thread, so a new conversation in it starts latched when the source is
  latched or has a conversation without a clean marker, also from before a
  `!restart` in the source; it records the
  latch, so a fork of the fork inherits it. A Studio chat keeps it in
  `native_agents.studio_web_access`, keyed by Studio's resource and the
  chat's Mastra thread; a trigger refuses to turn a private chat back.
  Every turn and every resume loads the state first, and a Studio chat's
  first turn records it, with or without links or hosted search. Studio
  keeps one policy per framework run: a later turn starts from the stored
  state, not from an earlier run's search results. A conversation without
  a marker from before this policy counts as private; a missing identity or
  a storage error allows no lookup.
- **Hosted search.** Once latched, `web_search` leaves the steps, including
  a coding run's, and the model transport refuses any request that still
  carries it, on every dispatch and retry. A request without hosted search
  also leaves out the conversation's earlier hosted search blocks and their
  encrypted data, also in citations (Anthropic refuses the blocks without the
  tool), and keeps the answers' text. In place of each finished or failed
  search still in its history it holds an ordinary call `earlier_search` with
  the query, and a result: the search ran or failed, and search is not
  available now. For Claude's empty result list it adds only that nothing was
  found. For any other finished search, also an OpenAI one without sources, it
  also says that the page contents are gone and the record is incomplete, so a
  detail missing from it is neither made up nor confirmed. It lists title,
  page age and URL of at most ten results, cited pages first, as untrusted web
  data and cut to fixed lengths; a URL that is too long, holds credentials or
  isn't http(s) is left out. A result also holds the passages that the text of
  the search's own response cites from it: at most eight per search, 200
  characters each. Text of a later step adds none, and neither does a search
  without text after it or one that OpenAI ran. The full page contents exist
  only encrypted, so a constant instruction where search is assigned asks the
  model to call search alone and to write down what it needs before the next
  tool. `earlier_search` is history, not a tool, and its URLs open nothing to
  `web_fetch`.
  [`search-history.ts`](../apps/agent/src/mastra/runtime/search-history.ts)
  builds it from its own search and response only, so later requests repeat it
  unchanged while the search is in their history. The search is gone after a
  switch to another provider, whose requests Mastra builds without it, and
  when the context budget leaves out its turn.
  An interrupted search without a result leaves nothing. If the model calls
  `web_search` anyway, nothing runs: the
  next request holds the call and one fixed error, which tells the model to
  say so and answer the rest. The same holds without a search assignment, and
  for a search that Claude called together with a private tool: the provider
  would run it only in the next request, so the latch cuts it off. A result
  that arrives in a response without hosted search is dropped.
  A later request that offers search leaves that failed call out.
  The answer still completes.
- **Page reads.** `web_fetch` reads only a public URL exactly as a person
  sent it in the conversation: the request, earlier requests, corrections
  and free-text answers to a question. Slack's `<url>` and `<url|label>`
  forms count exactly as given. Slack text counts with its entities
  (`&amp;`, `&lt;`, `&gt;`) decoded once, as the adapter delivers it (a
  reply to a pending plan arrives raw and is decoded once); Studio text
  counts literally. A plain URL counts once, as it ends before
  its trailing `.,;:!?'"*_~` and before a `)`, `]` or `}` it did not open; no
  shorter or longer form counts. The requester counts. A trusted bot sender
  counts for the request it sent: it sends for a person, and its links were
  fixed before any private output of the run. Its earlier posts don't count,
  nor do other bots' messages and the app's own posts. Neither does a
  prompt assembled from model output: one the agent, a follow-up, a hand-off,
  a re-answer or a GitLab event wrote, a Create MR run's or its retry's, or
  an option a person pressed to answer a question (the model wrote its
  label). Before the latch, a URL of the same run's web search results is
  also read, as the provider returned it. Anything else is refused before
  any request, with a fixed message. Slack keeps the
  links as hashes (`web-url:<hash>`); Studio reads them from the chat's own
  messages.
- **Code Mode** never offers `web_fetch` (see [Code Mode](code-mode.md)).

`WEB_LOOKUP_TAINT_MODE` sets the mode, see
[Kubernetes runtime](kubernetes-runtime.md#coding-switches):

| Value     | Effect                                                                                                                                        |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `enforce` | The default. Refuses what the policy does not allow and logs `web_lookup_taint_blocked`.                                                      |
| `log`     | Allows it and logs `web_lookup_taint_would_block run_id=… tool=… reason=…` once per run, tool and reason. Use it to measure before `enforce`. |
| `off`     | Allows it without a line. Code Mode still has no `web_fetch`.                                                                                 |

Every mode keeps the state: each turn records it, a private tool commits the
latch and a person's links are kept. `off` and `log` only stop refusing
lookups, so switching back to `enforce` finds no conversation clean that ran
a private tool meanwhile. A private tool also needs its latch stored in
every mode.

`log` changes nothing the model sees; it only reports. Only `enforce` gives
`web_fetch` a description that names the URLs it reads (a link a person sent,
or this run's search results) and tells the model never to build one. In
`off` and `log` the description is the one from before the policy, so the
model still calls `web_fetch` with a URL it built, and the `log` lines count
what `enforce` would refuse. Code Mode has no `web_fetch` in every mode.

The lines name the run, the tool (`web_search`, `web_fetch`) and the reason
(`latched`, `not_human`, `unknown_origin`), never a URL or a query.

The shared agent uses Mastra's `ToolSearchProcessor`. Only the bound read tools
enter its catalog, along with Code Mode when it is assigned.
Code Mode's generated signatures load with its tool. Clarification and provider
search stay directly available when configured. Native keyword search auto-loads at most three matches for the next
model turn. Full service schemas are withheld initially; there is no injected
catalog or separate load turn. Loaded tools derive from framework conversation
context (`storage: 'context'`), survive restart while the discovery result is
retained, and disappear when that context is trimmed. The model can search again.
Search adds one inference before a first read; a retained loaded tool can be
called directly on a follow-up.

The discovery filter checks current policy before exposing tools. Provider
dispatch and service execution also check their own authority. A tool
unassigned or replaced while a run executes is refused at its next call; the
run continues. See [Settings and authorization changes](#settings-and-authorization-changes)
for what a change does to a running request. See the
[development guide](development.md) for workspace and dependency ownership.

## Storage and prerequisites

Provision a **fresh dedicated** native PostgreSQL cluster/database using the
maintenance identity and `native-provision` entrypoint. It refuses an existing
`native_answer` database/role or framework/app schema. Preserve retained databases and require a fresh destination for provisioning. The framework DDL runs only in
maintenance. On an existing store, the `upgrade` maintenance entrypoint
(`native-upgrade` in Compose) runs the framework's own `init()`: it creates
missing tables, columns and indexes and runs the framework's built-in
migrations of its own tables. Then it grants the runtime DML on framework
tables. It requires the store's seal at the current version, applies the
pending [application migrations](database-migrations.md) and reapplies the
runtime's application grants; roles and the seal stay unchanged. It waits at most 10 s for a
table lock, so a busy store fails it instead of blocking. Take a dump before
running it on retained data. `test:stack:up` runs it before the agent starts. Runtime uses `disableInit`, a non-owner `native_answer` role, no
schema/database creation rights, framework DML and narrow application grants.
The schema seal marks a native application store; `schema_migrations`
records its version. Runtime also holds one
database advisory lock for the selected native execution authority, so a second
runtime on the same database is refused. Current Slack source/root authority is
checked on every request.

The Compose file runs the agent, adapter, CLI runtime, PostgreSQL, the settings
service and the egress proxy. It requires explicit secret paths, image tag,
trusted models, the settings service configuration and three private subnets.
Compose creates internal frontend, tools and database networks. The egress
proxy connects the frontend and tools networks to its outbound bridge.
Admin also joins a non-internal ingress bridge for the settings UI, the
only port published by the base stack, on host loopback. The agent uses the
tools-network proxy for outbound provider requests. The maintenance socket is not mounted
into runtime. No credential is created implicitly by application startup.
See the [live test setup](live-test-setup.md) for every value.

For activation, ensure exactly one Socket Mode receiver owns the Slack app. Follow the
[deployment runbook](production-recovery.md) for stop, drain and recovery.

## Slack and operations

The installation registry validates admin installations and Slack
`auth.test`; the existing receiver enforces installation and membership before
mention intake. Native authority also checks channel sharing, current requester
membership, root/source accessibility and source author. Input source/hash checks
remain unchanged. The sender uses the installation's actual bounded Slack client
and exact answer text with delivery metadata.

Mention the bot to start a conversation. An hourglass reaction marks an admitted
request while Mastra runs; it is removed after result/question presentation or
failure. Slack reactions are best-effort UI, not proof of successful execution.
Once a run has settled, delivered or not, the same requester can send ordinary
replies in that thread without mentioning the bot while **Automatic thread
replies** is enabled.
Admission checks the channel's current setting; turning it off silences later
ordinary replies in existing threads. Explicit mentions and `continue`, `cancel`
and `status` remain available. An already admitted run is not canceled by this
preference. Replies use the same Mastra memory. Other
threads, other authors and arbitrary bots do not trigger a follow-up; the exact
configured test sender remains supported. Explicit mentions can start a new
request under normal policy.

The model gets each request with a line ahead of it: the channel's name, the
requester as a mention (`Requester: <@U0123456789>.`) and the current time, also
in the requester's time zone when Slack gives one. The requester lets the model
tell who asked from who posted something in the thread, so a review mentions the
person who posted the merge request when someone else asked for it. A trusted bot
sender without a Slack user ID is not named, a GitLab mention run gets only the
time, and Studio adds no such line.

A second line gives the [channel's current topic](slack-tool.md#channel-topic) as
untrusted data, so the model can name a person the topic names. New threads,
thread replies and `schedule_followup` runs get it. The runs of a channel's
[webhooks](application-settings.md#channel-webhooks) and
[schedules](application-settings.md#channel-schedules) get the topic line too,
without the line above. The topic is read when the run starts and is not stored
with the accepted request. A resumed question or approval continues with the
topic its run started with. GitLab mention runs, CI repairs and Studio get none.

Direct `@bot !config`, `!help` and `!memory` channel commands use the retained
admin command service before agent admission. Configuration buttons and modals
remain private; committed changes and usage use the durable command receipt
worker. Commands make no inference run. See
[channel-commands.md](channel-commands.md) for authorization, expiry, conflict and
retry semantics. Unmentioned thread replies starting with `!` stay silent.

In an existing conversation, `continue <answer>`, `cancel` and `status` work with
or without a mention. The question notice shows the model's options as buttons;
the requester's click answers with that option. The choice replaces the buttons
once the run takes the answer; if the answer is refused, the buttons stay and can
be used again. Others who click get a private note that only the requester can answer. Multi-select questions, more than 25 options and labels over 75
characters are listed as text instead. The requester's next unmentioned reply
answers a suspended question, with or without `continue`; other people answer it
with `continue <answer>`. Continuation obtains the current `ask_user`
suspension from framework inspection, including after restart, and resumes only
once. Controls with files or an empty answer refuse without consuming the resume.
While a run is busy or its posted question is open, an ordinary reply starts
nothing; use a control or a new mention.

Every final answer ends with **Helpful** and **Not helpful** buttons. Any channel
member may vote; the adapter stores the click through the admin
(`/internal/channel-commands/feedback`, table `answer_feedback`, one vote per
user and run, a later click replaces it) and confirms a Helpful vote privately.
The admin **Analytics** page lists the latest 50 voted answers with their counts
and reasons. A vote is about one answer; [`!feedback`](channel-commands.md#feedback)
sends written feedback about the bot, listed on the same page.

**Not helpful** also opens a form: one required reason (wrong or outdated,
incomplete, didn't answer the question, too long or hard to follow, no answer
needed, other) and optional details of up to 500 characters. Closing it leaves a
plain vote. The reason is stored with the vote (a Helpful vote clears it); the
details are not. A vote never posts anything public. After the form, the voter
gets a private thanks with buttons to answer again:

- **Try again**: the same model and effort.
- **Think harder**: one effort step up, at most `xhigh`.
- **Upgrade to …**: the next model up in the answer's family of `REANSWER_LADDER`.
- **Try …**: the model at the same position in the other family.

A button shows only when it changes something. Only the thread's current,
delivered answer to a plain request qualifies (not a coding thread, a stopped
answer, a CI fix, follow-up, GitLab mention or Create MR run, or a request with
files); otherwise, and for the reason **No answer needed**, the voter gets only
the private thanks. Every voter gets the buttons while the answer is current;
the first press starts one run (event `reanswer:<answer run>`) whose answer
appears in the thread, later presses get a private notice. The run
keeps the original requester's identity and source message, as a retry does,
and its prompt carries the reason and the details as quoted, untrusted data.
Pressed by someone other than the requester, it runs read-only, without the
requester's Slack search token and without requester-only tools (Create MR,
webhooks, follow-ups). The model and effort are pinned on the run
(`accepted.boost`) and covered by its execution policy. A model button starts a
fresh model conversation, with the usual notice; later runs in the thread stay
on that model until `!restart`, so the conversation isn't reset again.

An answer that names a concrete code fix can also have a **Create MR** button,
where the channel can publish merge requests. Any member of the channel can
click it; the click starts a run that proposes a plan, with that person as its
requester. See [Create MR](sandbox.md#sandbox-mode).

With `FOLLOWUPS=on` the agent offers `schedule_followup` in runs the requester
started: a requester can ask for something later in the same thread, from one minute to
seven days ahead, or on a recurring five-field cron schedule in a named IANA
time zone, at least 10 minutes apart, until an end (default seven days, at most 30) or for at most 50 runs (about eight hours at 10 minutes); at most three pending per thread. The follow-up is stored in
`native_agents.followups` with its instruction until it fires, is cancelled or
is skipped. A one-minute pass admits each due follow-up as the requester who
scheduled it (its prompt names the requester's mention, for "tag me"), under that requester's current authority, with the continuation
checks of a CI fix run (an existing thread owner, no open question, the
previous answer presented, no plan handoff or restart continuation pending),
read-only and with the thread read up to the moment it fires. In a thread with a
confirmed plan it runs on the thread's planning or coding model and conversation,
still read-only: no workspace, no push, no merge request. The admitting transaction marks it fired, or moves a
recurring one to its next run, so a crash before admission leaves it pending
and an admitted run is never replayed (each run has its own event ID). A
revoked origin or authorization, or a thread with an
[old file record](slack-files.md#threads-with-an-old-file-record), ends it;
another refusal leaves it pending.
One not admitted within an hour of its time is skipped silently; a recurring
one moves to its next run instead. A follow-up can't schedule another, has no Slack search, and can't be
retried with `retry`; one stopped at its step or output limit leaves no
outstanding stop. It shows no status line. It is offered `stay_silent`: when its
instruction says to post nothing this time ("tell me once it is deployed"), it
calls the tool, records the action `silent` and posts nothing, no answer and no
notice; restart recovery skips it. A run the requester steered a message into
is never silent. `stop` in the thread cancels its pending follow-ups.

The adapter calls result/inspection and one-shot presentation for each admitted
request. It runs no redispatch/recovery poller. Confirmed answers use the existing
delivery receipt. Question/failure/cancel notices use admission and acknowledgement
receipts in `actions`, with a deterministic external operation ID. A missing ACK
remains unknown and is never automatically replayed. An unavailable presentation
requires an explicit authorized inspection/status action; no recovery queue is
invented. Private endpoints and all source/recipient boundaries are authenticated.

A person who mentioned the bot gets a reason when the presentation is refused
or the answer is withheld: one private message, "I can’t show the result here,
because access to this thread or its files changed. Ask again in a new thread."
(a thread with an old file record gets
[its own text](slack-files.md#threads-with-an-old-file-record)). It never
contains the result. The agent marks a refusal `unsent` only when it decided
the refusal itself, no answer of the run was sent or may have been, and no
notice of the run has an unknown outcome, so this message never follows an
answer that may have arrived.
Everything else is only logged: a failed or timed-out check, an unknown send,
a duplicate event, a refusal because the run is still active, was cancelled or
has a new owner, and every run started without a mention, by a button or by
`!fork`.

### Settings and authorization changes

Settings changes apply to new requests. A running request finishes under the
settings it was accepted with. Authorization changes apply immediately.

- **Settings** are the channel's model, prompt, channel memory instructions and
  tool assignment, plus the deployment's limits, versions and built-in
  instructions. Admission stores their hash as the run's execution policy, and
  a second hash for its questions (see **Questions**). Execution records the model key and
  effort it runs with (`model:<key>` or `model:<key>:<effort>` in `actions`);
  the answer footer names that model and effort, not the channel's current ones,
  for example `✅ Done · Claude Opus 5.5 High`. A run whose last step had no
  text (for example at its step limit) never delivers its step narration. Its
  answer is a notice naming the cause ("I used all 150 steps before I could finish."), plus any
  publication receipts, and its footer reads `⚠️ Stopped · Claude Opus 5.5 High`
  (the run's `stopped:no-answer` action).
- **Before execution starts**, a changed hash refuses the run. The admitted
  request still returns its handle, the agent records the action
  `refused:settings-changed` and logs
  `native run refused run_id=… reason=execution_policy_changed_start_fresh`, and
  the failure notice opens with "The settings of this channel changed before I
  could start." The user retries and gets the new settings. A run refused for
  another reason keeps "Something went wrong and I couldn’t finish this." The
  agent never starts a refused run again by itself.
- **A mention that adds the bot to a channel** causes two Slack events, the
  join and the mention, in no fixed order. The join turns the channel on,
  unless it is shared beyond the workspace. The first time, the channel gets
  its default tools in the same transaction; a channel with saved settings
  keeps its tools, and one whose defaults can't be assigned is turned on
  without them ([Default tools](application-settings.md#default-tools)).
  When the agent refuses a mention with
  `authorization_revoked`, the adapter waits up to 3 s for a join of the same
  workspace and channel to arrive, or uses one that finished in the last 10 s,
  then waits for its settings request (at most 10 s). If the join turned the
  channel on, the adapter sends the mention once more and logs
  `mention sent again after the join event_id=…`; the refused admission stored
  nothing. Otherwise the requester gets the private refusal notice. Follow-ups
  and new-thread messages without a mention don't wait.
- **During and after execution**, a change does not stop the run. Its answer
  and long-answer file (`answer.md`) are delivered under the accepted
  settings. The agent logs
  `native delivery policy_changed_delivered run_id=…` once. A tool unassigned
  or replaced during the run is refused at its next call, because its
  credentials are revoked; the run continues without it. Provider web search
  runs inside the model request, so unassigning or revoking it refuses the
  run's next model call, and the run ends with the failure notice.
- **Tool readiness**: each segment asks the tool runtime whether it serves
  every assigned runtime tool (GitLab, Atlassian, Datadog, Cloudflare, Slack)
  with the instance's current credential version. A tool it cannot qualify
  (runtime down or restarting, sync error, instance not yet synced, another
  credential version or contract) is left out of that segment; the model is
  told it is unavailable and the agent logs
  `native tool left out run_id=… tool=<kind> reason=…`. The run answers
  without it. An unassigned or revoked tool is not readiness: it is absent
  from the settings and refused at every call.
- **Questions**: an open question or plan stays answerable after a release that
  changes only the built-in instructions and after a new channel note; the
  resumed run keeps the text it started with. Its hash covers everything else: the
  model, effort, output limit, tools, skills, limits, versions, and the
  workspace and channel instructions. Admission records it as the action
  `answer-policy:<hash>`; a run without that action keeps the strict
  comparison. After a change of what it covers, or once the model is removed,
  an answer is refused, and presentation posts the failure notice instead of a
  question the user could not answer. An answer to a question that was already
  posted (button, reply or `continue`) makes the adapter request that
  presentation, so the notice appears once, the question ends and the thread
  takes new requests. It opens with "My setup changed since I asked (an update
  or this channel’s settings), so this question can’t be answered any more."
  (`native failure notice run_id=…; question withdrawn reason=execution_policy_changed_start_fresh`).
  - **Release rule**: a release whose new built-in text must apply to every run
    from then on, for example a safety rule, has to raise
    `NATIVE_AGENT_VERSION`, or for coding deployments the version in
    `sandboxVersion()`. Otherwise an answered question goes on with the old
    text. Raising it does not bring the new text into open questions: it
    expires them, and the person asks again under the new text.
  - **Channel notes**: a note deleted or changed while a question is open still
    applies to that one run once it is answered. New requests no longer get it.
- **Authorization** is the paired installation, the channel being enabled,
  the authorization policy, the thread's current
  owner, Slack membership and source authority, cancellation and the thread's
  input receipts. Every execution step, notice and delivery checks it again.
  Once a segment is admitted, an execution step's Slack check reuses a
  membership the adapter confirmed in the last 60 s and a check of the same
  request confirmed in the last 10 s, never past that membership, which eases
  the Slack rate-limit pressure of a run's several checks per step. Notices,
  delivery, controls and a mention run's checks always read the request again.
  A run refused during execution retains nothing; the agent logs
  `native run refused run_id=… reason=<code>`. What the thread gets depends on
  the presentation, which checks authorization again. If that is refused too,
  for example because the channel was turned off, nothing is posted in the
  thread, and the person whose mention started the run gets the private message
  [above](#slack-and-operations). If it is allowed, for example because only a
  skill the run had loaded was unassigned, the thread gets the usual failure
  notice and nobody a private message.
  An answer whose recipient is refused at delivery time is **withheld** for
  good: the delivery outcome becomes `withheld`, nothing is sent, and the
  agent logs `native delivery withheld run_id=… reason=<code>`. A withheld
  answer no longer counts as undelivered, so the instance becomes idle, and a
  later grant does not revive it. The Slack adapter's membership, source and
  input checks answer over HTTP and cannot tell a refusal from an outage: such
  a failure leaves the answer retained and is logged as
  `native delivery refused run_id=… reason=<error class>`. The agent then
  tries to deliver a Slack run's retained answer up to three more times,
  waiting 30, 60 and 120 seconds before each try, until the answer is no
  longer retained or the agent shuts down. When the third retry fails it logs
  `native delivery retries exhausted run_id=…`, and the answer waits for a
  `status` mention or the next start.

The candidate admits at most eight concurrent task segments. Admission reserves
a slot before acquiring a task lease or changing request ownership. The pool
includes a singleton-lease connection and two additional connections for storage
and authority queries. Excess requests are refused without an admission receipt
and can be explicitly retried after capacity becomes available; there is no queue.

`GET /livez` answers `200` without authentication and without any check: it only
shows that the process serves HTTP, so Kubernetes liveness never restarts a busy
agent over a slow dependency. `GET /healthz`, `/readyz` and `/native/status`
identify `runtime=native-answer`. Health and readiness check actual restricted
storage, validated current admin config, channel memory and authenticated adapter
authority, and nothing else. Native status includes admitted work, active runs, framework suspension waits, unconfirmed
execution, retained/uncertain answers and unacknowledged notices. These receipts
are not execution snapshots. The [deploy drain](#deploy-drain) uses native
status; it cannot infer idle from old task tables. Suspended questions
are reported separately under the retained `never` policy. On a fenced agent,
status still returns HTTP 200 with `ok: false`, `accepting: false` and a `fence`
object containing the owner and remaining seconds. An unfenced agent reports
`fence: null`. `blocking` counts the work a deploy waits for: `runs` (active
runs a shutdown does not cut, any run inside a publication, and a run that is
still preparing, for example reading its attachments, or has finished its
model stream),
`channelRuns` (webhook and schedule passes, from the claim to the end of the
run), `admissions` (requests accepted but not yet started) and `deliveries`
(answers being sent). A Slack coding or planning run in sandbox mode counts only until it has started.

Shutdown disconnects intake, cuts the Slack coding and planning runs (below),
joins the other admitted native execution/presentation and
HTTP delivery, then closes memory, provider ledger and storage dependencies. The
adapter keeps its authenticated byte/delivery listener and installations alive
while admitted work drains. The candidate grants a 180-second container stop
window; live shutdown latency remains unqualified.

### Coding runs continue after a restart

In sandbox mode with Slack delivery, a shutdown cuts each active Slack coding
or planning run instead of waiting for it: it records the action `preempted`,
then aborts the run. The run retains no answer and posts no notice. Runs
with `savePerStep`, so the conversation holds every completed step; the
workspace and a confirmed plan are on the coding store. Not cut: answer
runs, channel runs, GitLab mention runs, CI-fix runs, scheduled follow-ups, a
run whose outcome is already final and a run that recorded a plan handoff.
They finish within the stop window or get the failure notice as before.

A run that is still preparing is cut once its request is in the conversation.
A run whose model stream has ended (an answer, a question or a failure) is
not cut and ends as usual. A run inside a publication (from its receipt until
the publish tool returned) is aborted only once the tool returned, so a
shutdown turns no publication uncertain; from the cut on, every other tool
call and model request of the run is refused. While the agent is fenced, a new publication of such a run waits
before its receipt: it goes on when the fence is released, and the shutdown
refuses it ("the assistant is being updated … nothing was published") and
cuts the run; the continuation publishes.

After the restart, the recovery pass (at startup and once more 300 seconds
later, for cuts up to six hours old by the database's clock) admits one
continuation per cut run that still owns its thread and got no notice: a new run of the same requester in the same thread, with
the event ID `deploy-continue:<cut run>`, the cut run's phase, plan
confirmation and change target, and a fixed prompt to continue the task. The
thread gets one line, "I was updated and am continuing.", and the run's
progress and answer as usual. A redelivery is a duplicate. The requester's
newer message, `stop` or `cancel` takes the thread first, and then nothing
is continued. A continuation that cannot be decided yet (storage or settings
unavailable, the thread or the agent busy) is tried again on the second pass;
if that pass cannot decide it either, it is refused for good. While the
agent is fenced or shutting down, it waits for the next pass. One that is
refused for good (the budget, a disabled channel, the limit of three
continuations per request) records `continuation-refused`, and the cut run
gets the failure notice with Try again. A process that is killed without the
shutdown (no `preempted` record) gets that notice too.

## Deploy drain

Select one pod and record its name and UID. Use `kubectl exec` into that pod for every request to `http://127.0.0.1:9879`. Set `Authorization: Bearer <SERVICE_TOKEN>` from the pod environment and send POST bodies as JSON. Keep the token out of job logs.

| Request                    | JSON body                                                            | HTTP 200                                                                                                                                    | Conflict                                                                    |
| -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `POST /native/fence`       | `{"owner":"<CI_PIPELINE_ID>"}`                                       | `{"epoch":"<uuid>"}`                                                                                                                        | `409 {"error":"fence_held"}` for any live lease, including the same owner's |
| `POST /native/fence/renew` | `{"owner":"<CI_PIPELINE_ID>","epoch":"<uuid>"}`                      | `{"ok":true}`                                                                                                                               | `409 {"error":"fence_lost"}` for a missing, expired or mismatched lease     |
| `POST /native/unfence`     | `{"owner":"<CI_PIPELINE_ID>"}` or operator-approved `{"force":true}` | `{"ok":true}`, including when already unfenced                                                                                              | `409 {"error":"fence_held"}` when another owner holds the lease             |
| `GET /native/status`       | None                                                                 | Existing operational JSON plus `fence`, either `null` or `{"owner":"<CI_PIPELINE_ID>","secondsLeft":900}` with remaining seconds rounded up |                                                                             |

Poll `blocking` until its counts are all zero, for at most 3 minutes; then log what still blocks and deploy anyway: Slack coding and planning runs [continue after the restart](#coding-runs-continue-after-a-restart), and the stop window covers the rest. The CI watch starts no ready write of a draft merge request while fenced or shutting down; it tries again on its next pass. Renew every 60 seconds and once more before the deploy. Leave the lease held on success. Fail on any failed renewal or pod-exec failure. Against a release whose status has no `blocking`, poll every 15 seconds for `idle: true` instead, and after 35 minutes release the job's own lease and fail. The lease expires 900 seconds after acquisition or the last successful renewal. A replacement process starts unfenced.

Invalid credentials return HTTP 401 with an empty body. Invalid lease request bodies return `400 {"error":"invalid_body"}`. An authenticated acquisition against the old release returns HTTP 404 with an empty body. Stop and follow the [manual first rollout procedure](production-recovery.md#manual-first-rollout-for-an-agent-without-a-fence).

## Bounded qualification

Use the [test guide](testing.md) for the release checks. The native
integration suites use real PostgreSQL and synthetic service peers:

```sh
npm run test:native:integration -- --suite application
npm run test:native:integration -- --suite backup --image-tag <tag>
npm run test:native:integration -- --suite telemetry --image-tag <tag>
```

The default and `application` suites run the agent from source in one Node
process per phase. `backup` runs the provision, application and adapter
entrypoints, bundled from the current source, inside the `native-answer`
image with the tag you give. `telemetry` runs the telemetry maintenance
entrypoint in that image.

Qualify the designated Slack test instance and direct model connection separately. Record the tested
revision and the evidence with the operator's notes, outside the repository.

## Quiesced logical backup and fresh restore

Use the same application/framework locks and PostgreSQL 17, a quiesced source,
and a fresh isolated destination. Stop and
fence intake, execution **and delivery** writers before the snapshot; wait for
joined shutdown and verify no runtime database sessions remain. Keep the source
fenced throughout inspection and any explicit destination continuation. There
must be one active owner across both stores: the database advisory lock cannot
fence a different cluster. No post-snapshot external effects may be omitted from
the archive. An arbitrary stale backup is not safe to replay external writes.

Back up the whole dedicated `native_answer` database. Mastra owns `framework`,
including messages, threads, durable snapshots and memory/run ownership fences.
Keep every `native_agents` table, for example `tasks`, `requests` (including
input provenance), `actions`, `deliveries`, `publications`, `followups`,
`merge_requests`, `thread_state`, `gitlab_mentions`, `forks` and
`schema_migrations`: dump the whole schema, not a list of tables.
Preserve schema comments, ownership, constraints and table/column/database ACLs.
Do not select individual framework tables or reconstruct framework state.

Use standard [pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html) and
[pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html), with private
maintenance service/password files outside the evidence/archive directory:

```sh
umask 077
PGSERVICE=native-source-maintenance pg_dump --dbname=native_answer \
  --format=custom --file="$archive"
sha256sum "$archive"
pg_restore --list "$archive" > "$archive.toc"
# Destination: fresh dedicated cluster, native_answer database absent.
# Prepare only the native_answer non-owner LOGIN separately, with a fresh secret:
# NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION, no role memberships.
PGSERVICE=native-restore-maintenance pg_restore --dbname=postgres \
  --create --exit-on-error --verbose "$archive" 2> "$restore_report"
```

The archive contains no cluster roles/passwords; do not add `pg_dumpall` globals,
env files or secret mounts. Keep it private: conversation/input bytes are data.
Use maintenance owner `postgres`; keep the restored runtime login `native_answer`
non-owner. Do not use `--clean`, `--no-acl`, or `--no-owner`. A failed target is
retained for inspection, never overwritten or implicitly reset. Initial source
setup uses `native-provision`; do **not** run its schema creation over the restore.

Retain the archive hash, exact source/image/lock identity, schema seal,
full logical row hashes/counts and ACL/ownership inventory. Compare source before
and after dumping, then destination before runtime; every framework/application
row and grant must match. Keep **current** admin policy outside this restore;
never replace it with a backup-era copy. A schema seal mismatch requires
operator resolution, not changing the seal to make startup pass. Existing
readiness checks restricted grants, framework access and current admin/adapter
dependencies.

Begin with authenticated status/inspection only. Startup and inspection must
produce no inference, recovery or send. Keep automatic workflow/durable recovery
disabled. Inspect the retained answer, `ask_user` suspension and delivery/notice
receipts; preserve uncertain outcomes without retry. Only a new explicit action
by the currently authorized original owner may resume the exact saved question
once. Current revocation and source authority still apply.
This does not reconcile effects absent from a stale archive or authorize cutover.

`npm run test:native:integration -- --suite backup --image-tag <tag>` follows
this recipe with synthetic services. It compares rows and catalog before and
after the dump and after the restore, refuses credentials in the archive, and
checks cold inspection, current revocation and one explicit continuation.
Check release-specific restore evidence before authorizing a cutover.

## Tool service and egress

The base stack starts the `native-cli-runtime` image for typed service
operations. Configure the approved host allowlists. The egress proxy decides by
source network: the application and tool service reach it as
`egress-tools`, an alias that exists only on the tools network, so their
tunnels get the tools policy. The Slack adapter uses `egress` on the frontend
network. Credentials remain in the tool runtime, outside model memory.

## Attachments

The shared agent accepts UTF-8 text (`text/*`, JSON, XML and YAML), PDF,
PNG/JPEG/WebP and MP4/QuickTime/WebM video inputs within the
[Slack input limits](slack-files.md#limits).
Text goes to the provider as `text/plain` without a leading byte order mark;
the receipt keeps the original bytes' hash. A PDF goes inline as a base64
`application/pdf` file part on the `anthropic`, `vertex-claude` and
`vertex-gemini` routes, after [unpdf](https://github.com/unjs/unpdf) has read
its page count and refused an encrypted or unparsable file or one of more than
100 pages (the provider's limit). One parse runs at a time, in a short-lived
worker thread with a 128 MB heap and a 5-second limit. It ends early when the
run is cancelled or the process has grown by 512 MB, because decompressed PDF
streams live outside the heap limit. A worker that fails or runs out counts the
file as unparsable. The context
budget counts a PDF at 3,000 tokens a page. The provider request gate admits only that
inline form, never a PDF URL or remote file. Anything else, and a PDF on the
`openai` route, is skipped and named to the model, never refused.
A video is described once at acquisition by the `web_fetch` page reader
(`NATIVE_WEB_FETCH_*`): the video goes inline to the reader model with fixed
instructions and no tools or request text, with the reader's retries and a
90-second limit, and the description is capped at 12,000 characters. The
answering model, on any route, gets one text part with the provenance and the
description framed as untrusted data. Selection reserves 4,000 tokens for a
video and returns what its description does not use. Without the reader, or
when it fails, times out or answers nothing, the video is skipped. The receipt
keeps the video bytes' hash, so the input checks stay the same. Reader
requests are not in the cost ledger.
Mastra Memory retains the bytes sent, or a video's description, and their
provenance. Current source, requester, channel sharing and byte checks apply
before delivery, result reads and inspection. During a run they apply before provider and tool dispatch at
most once a minute, since each one walks the thread and downloads every input
again; authorization and channel policy are still checked at every dispatch.
Read-only Slack authority calls honor a definite bounded
`Retry-After`; writes and unknown transport failures are never retried there.

Saved-artifact recovery remains disabled. The @2 application seals require fresh
stores; no upgrade of retained @1 evidence is performed.

## Shared telemetry

Persisted Slack-agent telemetry is optional. Set `NATIVE_OBSERVABILITY_SOURCE=native`
and `NATIVE_OBSERVABILITY_PASSWORD_FILE` to an absolute private file containing a
separately generated database password (at least 24 characters). It must differ
from the primary runtime password file. Omitted or `off` leaves native persisted
telemetry disabled. Never place secrets in source control or command output.

Compose bind mounts retain the secret's host ownership and permissions. The
image drops filesystem-bypass capabilities and runs as UID/GID 1000. A
root-owned file with group 1000 and mode 0640 supports Compose and Studio
without making it world-readable. Keep its host directory
private. `test:stack:up` refuses a file unreadable by the selected image user
before any Docker call.

Use a qualified current image, stop the designated test stack through
`test:stack:down`, update the private instance configuration, and start it through
`test:stack:up`. The normal supported restart remounts the current PostgreSQL HBA
file. The observability overlay starts a network-disabled maintenance service
before the agent; do not run `native-provision` against existing data.

This additive provisioner creates only `native_observability`, its restricted
role, and Mastra's official signal tables and partitions. It does not alter
primary application/framework schemas, credentials or configuration.
Existing observability passwords are not rotated. The runtime receives telemetry
DML and sequence usage, without deletion, DDL or primary schema access. Maintenance
uses only the existing PostgreSQL Unix socket, creates future partitions every
six hours, and receives no application/network credentials.

The application flushes exporters at shutdown; supported test shutdown stops
intake, drains application work, then stops application, telemetry maintenance and
PostgreSQL in dependency order. Telemetry and old application records are retained.
See [Studio source selection](mastra-studio.md#metrics-traces-and-logs) to inspect
Slack and Studio activity together without sharing their conversation stores.
