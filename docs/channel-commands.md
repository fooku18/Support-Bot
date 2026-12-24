# Channel commands

Mention Support Agent directly at the start of a message, then use a command:

- `@Support Agent !help`, `@Support Agent help` or `@Support Agent what can you do here?`
  (see [help](#channel-capability-help))
- `@Support Agent !config`
- `@Support Agent !feedback` or `@Support Agent !feedback <text>` (see
  [feedback](#feedback))
- `@Support Agent !mute`, `@Support Agent !unmute` and `@Support Agent !restart`
  (in a thread; see [thread commands](#thread-commands))
- `@Support Agent !fork <prompt>` (in a thread; see [fork](#fork))
- `@Support Agent !memory` or `@Support Agent !memory list [page]`
- `@Support Agent !memory remember <literal text>`
- `@Support Agent !memory replace #<id> <literal text>`
- `@Support Agent !memory delete #<id>`

Keywords are case-insensitive. Leading `!` syntax is reserved; an unknown or
invalid command returns usage without running a model. Quoted examples,
mentions of another app, and commands in the middle of ordinary text do not
invoke this surface. Use the [request controls](agent-progress.md) to
cancel or continue agent work.

A Slack app that posts for a person (such as Claude's Slack app) ends the
message with `*Sent using* @app` (bold or plain). One such attribution at the
very end of a command, on its own line or after a space or tab, is ignored:
the command works as typed, and a new memory note or feedback draft does not
contain it. Only that last attribution and the one line break, space or tab
before it are removed; everything else in a note stays literal. Notes saved
before this change keep any attribution they contain.

The native adapter routes these commands directly to the admin command service,
including private configuration interactions and durable receipts; the
[thread commands](#thread-commands) go to the agent instead. No command
starts an answer run. Keep a space after the mention so Slack sends its
mention event. An unmentioned thread reply starting with `!` stays silent;
mention the bot directly to invoke a command or receive usage.

Commands follow the same access as answers. On invocation, opening an
editor and saving, the settings service checks that the requester is a
current member of the Slack channel, that the workspace is enabled and
paired, that the channel is enabled, and that the compiled authorization
policy lets the requester start a task there. The internal service credential
authenticates the controller; it does not replace these checks.

`!config` (invocation, opening the form and saving) and the memory writes
(`remember`, `replace`, `delete`) also need a full member of the installing
workspace: Slack's `users.info` must name that workspace (or list it among an
Enterprise Grid user's workspaces) and the user must not be a guest, a bot or
deactivated. Guests and people from another organization in a shared channel
get a private refusal; `!help`, `!feedback` and `!memory list` stay open to
every channel member. If `users.info` fails, the command fails like a failed
membership check.

## Thread commands

`!mute`, `!unmute` and `!restart` change one thread. They must stand alone
after the mention, in any case; other text after them returns usage. They
work only in a thread where the bot already has a task. At a channel's top
level, or in a thread without a task, nothing changes and the sender gets a
private hint. Anyone the policy lets start a task in the channel can send
them; the agent checks the sender's own command message. The requester has
no extra rights.

**`!mute`** stops the bot posting in that thread unless asked. While muted:

- unmentioned follow-ups, corrections and answers to a pending question get
  no reply, and the [reply decider](thread-replies.md#reply-decider) is not
  asked;
- a CI fix run is not started; the pipeline watch ends with its report;
- a due [scheduled follow-up](native-answer.md#slack-and-operations) is skipped, and a recurring one
  moves to its next time; `stop` cancels them. An occurrence that came due
  while muted is skipped by the unmute at the latest, so it never fires late.

The agent checks the mute where it accepts an unmentioned input, under the
same task row lock `!mute` takes: a correction or an answer that arrives
while a `!mute` commits is either accepted before it or refused silently. The
adapter reads the mute when it starts handling a reply, so a reply it was
already handling when the mute took effect may still go to the reply
decider; the agent then refuses it.

The requester's controls (`stop`, `cancel`, `continue`, `status`, `accept`,
closing a merge request), question buttons, mentioned answers, plan
handoffs, Create MR and Resume clicks, GitLab mention runs, CI-watch reports
and merge request status messages still work, and none of them unmutes. The
thread stays muted until someone mentions the bot there with a new request
(also `retry`) or sends `!unmute`. A mentioned correction of a running answer
does not unmute.

**`!restart`** makes the thread's next request start a fresh model
conversation that rereads the thread and its files, as after a change of the
channel's model, but without the model-change notice. The coding phase, a
confirmed plan, the sandbox workspace, merge requests, CI watches, scheduled
follow-ups and an outstanding stop are kept, and so is the
[web lookup latch](native-answer.md#web-lookups-after-private-reads): the
new conversation rereads the thread, the bot's earlier answers included, so
after a private tool ran in the thread its web lookups stay restricted. While the bot works in the
thread, waits for an answer to a question or hands a plan over, `!restart` is
refused privately; wait for the answer, or answer the question, then send it
again.

A real change gets a public confirmation in the thread. `!mute` in a muted
thread answers "Already muted." privately, `!unmute` in an unmuted one "Not
muted.", and a redelivered command changes nothing: a `!mute` or `!unmute`
older than the message that last changed the mute never applies again, also
after a later change. GitLab mention runs and CI fix runs keep their own
conversation; they never take the fresh conversation a `!restart` starts for
the thread's next request. A file counts as shown only once the current
conversation has seen it. The state lives in the
agent store (`native_agents.thread_state`); its log lines name the actor and
the task, never message text.

## Fork

`!fork <prompt>` in a thread where the bot has a task continues that thread
in a new one in the same channel. One space, tab or line break after
`!fork` separates the prompt; the rest of the message is the prompt, as
typed. Anyone the policy lets start a task in the channel can send it, as
for any request; it works in private channels and is refused in shared ones.
It also works from a muted thread or while the bot works in the source
thread, and whether or not the channel answers every new thread: that
setting covers only unmentioned top-level posts.

The bot posts a new top-level message, the new thread's root: "🔀 @sender
continued [a thread] here:" with a link to the `!fork` message and an
excerpt of the prompt (at most 500 characters, broadcasts removed, shown as
plain text so mentions in it stay inactive). It then starts the sender's
request with the full prompt in that thread and posts "Continued in
<link>." in the source thread. Without a permalink from Slack the root says
"a thread" and the link-back "Continued in a new thread.".

The new thread is the sender's own, as if they had started it: their
unmentioned follow-ups, Create MR, scheduled follow-ups and `stop` work
there as in any thread they started. It is not muted and inherits no
follow-ups, CI watches, merge requests or files of the source thread. The
first request of each model conversation in the new thread (also after
`!restart` or a model change) gets the source thread's messages before the
`!fork` message as untrusted background, read with the sender's access;
files of the source thread are not attached. GitLab mention and CI fix runs
in the new thread get no background. The fork's first request uses the
prompt stored when the bot first took the `!fork` message, also if the
message was edited before the request started. Retry, Resume and a
re-answer of that request use the stored full prompt, not the excerpt, and
are refused when the `!fork` message was edited or deleted since. The
root's app-written Slack metadata ties it to the sender: a message with that
metadata from a person or another app is no fork root. The agent records a
root only after the adapter reads it in Slack and confirms it is this app's
live top-level message with that fork's metadata.

Every refusal is private (`chat.postEphemeral` to the sender, in the thread
when sent in one), and nothing public is posted:

- at the channel's top level, in a thread without a task, with files
  attached, without a prompt, or with another channel's mention as the
  prompt's first word (`!fork <prompt>` only continues in this channel);
- when the sender may not start a task in the channel, or with the
  channel's or workspace's monthly budget used up (the budget's usual
  wording). The budget is checked before anything is posted.

If the request in the new thread is refused for good after the root was
posted (used-up budget, revoked access, a disabled channel or model), the
bot deletes the root and tells the sender privately. If
someone mentioned the bot in the new thread first, the root stays, the fork
starts no request of its own, and the sender gets "The new thread is open;
mention me there to continue.". On any other failure the bot keeps what it
posted and does not acknowledge the Slack event; Slack's redelivery resumes
the fork from the agent's stored state (`native_agents.forks`), finds the
root and the link-back by their metadata, and posts neither twice. A
redelivered `!fork` creates no second root, run or link-back; a new `!fork`
message is always a new fork.

The agent keeps a row in `native_agents.forks` for every fork it recorded,
finished or not, with the prompt, the source thread, the root and the
outcome: a failed fork keeps its refusal code and, after its root was
deleted, the time of the deletion, so requests in that thread stay refused.
Rows are never deleted, like the store's task and request records.
A `!fork` refused before it was recorded (a hint, a used-up budget, no
access) leaves no row.

When Slack stops redelivering before the fork finished (the agent or Slack
stayed unavailable through Slack's retries), the fork stays as far as it
got. These tails are accepted, best effort:

- a root without a request: a mention there starts an ordinary request that
  also gets the source background;
- a root posted but not yet stored: a mention there starts an ordinary
  request without source background;
- a definite refusal whose root deletion did not finish: the root stays, and
  requests in it are refused silently;
- a second root, posted by an attempt that lost a race for the same fork
  (only when two attempts at one `!fork` run at once): it is kept and
  logged, never deleted, and a mention there starts an ordinary request
  without source background;
- an admitted request without its link-back in the source thread;
- a redelivery the receiver drops because the sender has left the channel or
  is no longer a trusted sender.

The agent's log lines name the fork, the task and the actor, never the
prompt.

## Configure

`!config` answers its requester privately with the channel's settings in one
sentence (when the bot answers, how many tools it has, the model and effort,
the coding model where it differs and a GitLab tool is assigned, and whose
instructions it follows), a warning line only when an assigned tool or MCP
server is not ready, an **Edit settings** button and, when the admin has a
public URL, an **Open full settings** link to the channel's **Settings** page.
Tools, skills, schedules, webhooks and the budget are changed only there.
The summary is read live and not stored with the command. The button expires
after 15 minutes and cannot be used by someone else. Ephemeral messages can
disappear on reload or fail to arrive; invoke the command again. Opening the
button creates a private editor valid for 60 minutes. Canceling or opening
changes no settings.

The editor writes a subset of the **Settings** tab of the channel page:

- **When I answer**, two checkboxes. **Follow-ups in a thread where I was
  mentioned** (on by default): after the bot is mentioned in a thread it
  responds to clear follow-ups there without a new mention. Off stops it in
  every thread of the channel, including joined ones; mentions always work.
  **New top-level messages in the channel** (off by default): each new
  top-level message starts an answer as if the bot was mentioned
  ([thread-replies.md](thread-replies.md#new-threads)).
- **Model**, with the catalog's labels. **Workspace default** uses the
  workspace's model, else the deployment default. The model must be in the
  deployment's current allowlist.
- **Coding model**, only when a GitLab tool is assigned to the channel. One
  choice sets both the planning and the coding model; **Default** clears both.
  When the channel sets only one of them or different ones, or both are
  inherited and resolve to different models, the editor names the models runs
  use read-only and a save leaves both unchanged.
- **Effort**, applied to every model; **Workspace default** clears it. A
  form opened before this field existed keeps the stored effort.
- **Instructions** in two boxes: runs receive them after the workspace
  instructions; leave both empty for none. Clearing previously saved text
  removes it, and whitespace-only text also counts as empty. The two parts are
  joined exactly and normalized once, with a combined 4,000 UTF-16-unit limit.

A save that changes something posts a public receipt that mentions the editor and names
only the changed settings. Instructions appear as "set", "edited" or "removed"
with their length, never their text.

Admin forms, API clients and Slack editors use a fingerprint of the channel's
own overrides. A concurrent channel edit makes an older editor conflict;
reopen it. A workspace-default change does not stale an inherited draft.
API clients read the fingerprint from the channel `/tools` response and
include `fingerprint` with every channel `/model`, `/prompt` or `/replies` PUT. An omitted
fingerprint is refused; single-field writes preserve the other field.

The save commits before the modal success acknowledgement. A timeout can mean
an unknown outcome: check the public receipt, or retry the same form. Exact
retries return the committed result; changing an already saved form requires
reopening. A no-op consumes the form without a public change receipt or a
configuration-version change. Changed settings apply through normal config
refresh and later runs, never by switching an in-flight run.

## Feedback

`!feedback` sends written feedback about the bot to the people who run it,
for example "it never checks the runbook" or what was wrong with an answer. It
works at a channel's top level and in threads. No model run is involved.

1. `!feedback`, alone or followed by text, returns a private **Send feedback**
   button to its sender. The text after the command is a draft, kept with the
   private entry until it expires or the form is sent, and deleted then. The
   entry expires after 15 minutes; send the command again if it disappears.
2. The button opens a form prefilled with the draft (at most 3,000 characters;
   a longer draft is cut, and the form says so). Opening keeps the form valid
   for an hour; the button opens forms only during its first 15 minutes.
3. **Send** stores one report and posts a private "Thanks, your feedback was
   sent." where the command was sent. **Cancel** stores nothing; the button
   works again until the entry expires.

A report contains the sender's Slack user ID, the channel, a link to the
thread if the command was sent in one, and the text. Messages of the thread
and run IDs are not attached. The text is stored as written, with line breaks
normalized; empty text, more than 3,000 characters and control characters
other than tab and newline are refused in the form, and the form stays open.
A form can send one report: a second **Send** of the same form, an expired
form, a form from before the workspace was paired again, or a sender who left
the channel or lost access stores nothing.

The same access checks as for the other commands run when the command is
sent, when the form opens and when it is sent. Reports appear on the settings
UI's [Analytics](application-settings.md#analytics) page under **Written
feedback**. Everyone who can open Analytics, guests included, can read them,
and the form says so; only admins can
delete one, and the audit log records the deletion without the text. Reports
stay when their channel is removed from the settings and are deleted with the
workspace.

## Explicit memory

Memory is never learned, summarized, refreshed, expired or changed by a
model. Only an explicit command changes it. Notes are workspace/channel
scoped and have non-reused channel-local IDs. Accepted text is literal,
including spaces and newlines. Exact no-op replacement preserves revision,
content hash and confirmation time. Reads do not confirm a note.

Limits are 50 active notes, 1,000 UTF-16 units per note, 12,000 total raw units
and 24,000 rendered units. Writes exceeding a limit are refused, never
truncated or pruned. Lists show at most ten notes per page in a native Slack table with ID, note
and last-confirmed columns. Note text stays literal and wraps; confirmation
shows a UTC time and mentions the last writer. Lists label
their revision and page and split long pages into bounded receipt parts.

A real inference run pins an authoritative snapshot at its first claim.
Retries and repairs keep that snapshot. Later newly pinned runs see new
notes. Notes are reference material below fixed rules and effective channel
instructions. They grant no tool authority. Direct command messages and command receipts are
excluded from operational conversation history.

If memory cannot be read, the run stays queued and the runner continues
serving other tasks. A durable five-minute outage deadline fails the run
without making a model call. There is no empty or stale fallback. Simulated
runs do not require the memory service.

## Persistence and receipts

Memory, command deduplication, grants, sessions and public receipt intents
live in the settings store (PostgreSQL in production, SQLite in the Compose
stack), outside execution-state purge and thread expiry. Backups of the
settings store include them. Disabling a workspace/channel
retains notes and holds receipts. Re-pairing retains notes but invalidates
old grants/editors. Explicit workspace deletion removes these records.

Memory changes and authorized help/list/error responses are public in the
source thread. Configuration drafts and access denials are private; committed
Slack configuration changes have public receipts. A receipt of a made change
starts with a mention of the person who made it; the rest, including any markup
in a note, is literal text. A refusal names nobody. A receipt has a stable
part identity, a persisted delivery lease and reconciliation after ambiguous
posts. Delivery is not exactly-once. Failed/uncertain delivery does not roll
back committed state. Admins can inspect the latest 200 receipt statuses at
`GET /api/channel-command-receipts`. Confirmed receipt bodies are scrubbed
from the queue; compact command outcomes and source identities remain for
purge-safe replay prevention.

Deleting a note removes active memory, not Slack history, earlier answers,
pinned run evidence, prompt audits or backups. This is not secure erasure.

# Channel capability help

`!help`, `help` and `what can you do here?` give the same formatted reply:
the channel's ready tools (built-in tools and MCP servers, by label), the
built-in tools that are not assigned or not ready here, with a link to the
channel's **Tools** tab (when `ADMIN_PUBLIC_URL` is set), up to three example
questions and a short command list. MCP server labels are escaped, so they
cannot mention anyone or use Slack's `<…>` link markup; formatting characters
(`*`, `_`, `` ` ``) and bare URLs in a label still format or link that label.

While remote MCP servers are switched on, the reply also names the
workspace's servers that are not assigned to the channel, under **In this
workspace, off here**: those that channel members (not guests) can add, and
those that only an admin can add
([who can add a server](mcp.md#let-channel-members-add-a-server)). An assigned
server that does not work is in neither list. A long section names as many
servers as fit in one Slack section and counts the rest. A channel shared
beyond the workspace, or one whose sharing status Slack does not report, gets
the reply without this section; the adapter checks that right before it posts.

An unknown or invalid `!` command returns the full command syntax as plain
text.
