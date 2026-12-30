# Access

Who may use the bot, and how that is checked while it works. Settings decide
which workspaces and channels it serves; Slack decides who is a member.

## Behaviour
- **ACC-1** Every member of an enabled channel in a paired workspace may use the bot there. Nobody else gets an answer. A [direct message](direct.md) has a rule of its own (DIR-4).
- **ACC-2** Access is checked again before every tool call. After the channel is disabled or the requester has left it, the next call is refused and the run ends without posting in the thread.
- **ACC-13** Who mentioned the bot is told once, privately, when the result cannot be shown because access was lost meanwhile (ACC-2, ACC-8, ACC-10): "I can’t show the result here, because access to this thread changed. Ask again in a new thread." The note holds nothing of the result. It also comes for `!fork` and for a request that is tried again. It does not come to somebody who has left the channel, for a request that was deleted, or for a run that began without a mention. It is sent once: when Slack does not take it from the run, only the log says so. Neither does it come when the run itself finds the first message of the thread gone before the bot has handled the report of the deletion. In a [direct message](direct.md) it needs the word of Slack that the chat is the requester’s (DIR-5).
- **ACC-3** Access is checked again before every Slack post.
- **ACC-4** A deleted request is withdrawn: its run stops, and nothing more is called or posted for it. An edit changes nothing.
- **ACC-14** As soon as Slack reports that a message was deleted, no request message in that channel counts as confirmed any more (ACC-9): the next call and the next post ask again, also while an earlier message of the thread is still being handled.
- **ACC-5** A post never relies on a check older than 5 seconds, also when Slack asks to wait before it takes the post, and a check counts only for the person and message it was made for.
- **ACC-6** The bot posts only in channels it is a member of, also when it posts for nobody, such as its greeting. Only a [cross-post](cross-post.md) may go to a public channel without the bot. It answers in a [direct message](direct.md) too, which has no membership of its own (DIR-4).
- **ACC-10** After the first message of a thread was deleted, nothing more is called or posted in that thread.
- **ACC-11** A channel that is shared beyond the workspace is served only after an administrator turned it on or confirmed it while it was shared. One that is shared later stops being served with the next check, and whoever mentions the bot, presses a button or sends a form there reads privately that an administrator has to turn it on.
- **ACC-12** The confirmation holds until the channel is no longer shared. Shared again, it has to be confirmed again.

## Failures
- **ACC-7** When Slack cannot say whether somebody is a member, the bot treats it as unknown: nothing is called or posted, and the check is tried again. A run waits for it (RUN-22).
- **ACC-8** A finished answer whose recipient has lost access is withheld for good. One that could not be checked is kept and delivered once Slack answers again.

## Limits
- **ACC-9** During a run a confirmed membership and a confirmed request message are reused for 60 seconds, because Slack limits how often it answers: about 50 times a minute for each kind of question, for all runs of a workspace together.

## Dropped
- Roles and permissions for the members of a channel. All of them have the same rights, so the channel's own settings say everything.
- Telling somebody whose request was deleted that its result cannot be shown. Who deletes a request does not wait for its answer.
- Telling a colleague who answered a question of the bot that the result cannot be shown. Who asked for the work is told.
