# Request progress in Slack

The adapter adds an hourglass reaction to an admitted Slack request. It
removes the reaction after presentation or a terminal outcome. While a run
works, one status line in the thread says what it does ("Thinking…", then
the tool it calls); the adapter deletes it after presentation, also when
the run ends without an answer. Every post of that line needs the request's
message, checked within the run's serialized status step: a request deleted
before a line would be posted gets none, as it gets no answer, and the
cleanup at the run's end waits for a step still in flight. The line follows
the run for as long as it works: at most one update every 3 s, the latest
line always shown, with no count limit. Only a segment's first 8 lines may
post the message. Later lines only edit it, so a line that arrives after the
cleanup leaves nothing behind. While Slack is slow, only the latest line
waits. Reactions and status lines are best-effort indicators. For the request's current state, use `status`
in the same thread.

After an adapter restart, the adapter can find its status line by the run ID in
Slack message metadata. It reads up to ten pages of the original thread. If
Slack cannot return the line, it may remain visible after the run ends.

During a deployment fence, a requester who mentions the bot or tries to resume
work sees “The assistant is being updated. Try again in a few minutes.”

Use `cancel` to stop work or `continue <answer>` to answer the agent's
outstanding question. Anyone in the original thread can use these controls if their own
authorization allows it. A continuation checks current authorization and requires
an answer. Pass files with a normal work request.

In an existing thread, `stop` cancels the active run and ends its current CI
watches. [`!restart`](channel-commands.md#thread-commands) starts the
thread's next request in a fresh model conversation that rereads the thread;
it is refused while a run works or a question waits. An authorized participant can also close the thread's task merge
requests with the [requester controls](sandbox.md#the-pipeline-watch).

While a run works, its requester can correct it: mention the assistant in the thread
with the correction, for example `@assistant use the staging branch`. 👀 on the
message means the run queued it; the run reads queued corrections before its
next model call. A planning run that has handed its plan to the coding model
reads none; its answer names them as late. With automatic thread replies on, an unmentioned reply
corrects a read-only run outside planning and coding the same way, unless the
[reply decider](thread-replies.md#reply-decider) skips it. A planning or
coding run, or a channel with automatic replies off, needs the mention. If
the run finishes before it reads the correction, its answer ends with a line
that says so; reply again if it still applies. A correction queued before the
run asks a question reaches it when it resumes. Once the question is posted,
an unmentioned reply or `continue <answer>` answers it; a mention answers only
a pending plan. A correction the run has not read yet
is lost if the run fails or the agent restarts. Files and messages of other
participants don't correct a run; for the requester's unmentioned reply, the
thread reply explains how to add to the run or stop it.

The agent can suspend a run with Mastra's `ask_user` tool. The question and
its continuation state are retained across a restart. The app checks the
current suspension and resumes it once on an authorized continuation.
While the run is waiting for input, the requester's next unmentioned reply
in the thread is the answer; a reply of just `cancel` stops the run.

Inspect execution in [Mastra Studio](mastra-studio.md). For authenticated
stack inspection, use the [deployment runbook](production-recovery.md).
