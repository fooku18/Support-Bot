# Requests from a merge request comment

Somebody who reviews a merge request of the bot asks for one small change where they
found it: in a comment on GitLab that names the bot's GitLab user, for example
`@lumi-bot please rename this helper`. "The requester" is the person in Slack whose
request published the merge request last; "the author" is the person who wrote the
comment.

## What it does
- **MEN-1** A comment that names the bot on an open merge request of a thread starts one request in that thread, within about two minutes, also when it was written while the bot worked on another one. The model works on one comment once, and it gets at most one reply, also across a crash.
- **MEN-2** The name counts only as a whole name in the text. In a code block, in a code span, in an address or at the beginning of a longer name it asks for nothing. A comment that names a group the bot belongs to asks for nothing either, and gets no reply.
- **MEN-3** The request changes the merge request it was asked on and nothing else. It works under the confirmed plan of the thread, with the tools of the sandbox and with `publish` for this project. It proposes no plan, asks nobody, and reads no other service and no web page.
- **MEN-4** The model reads the plan, the title and description of the merge request, the comment and the rest of its discussion. All of it is marked as text of other people. It reads nothing of the thread in Slack: no message, no file, not what was asked there, not the name or the topic of the channel, not its notes (`!memory`) and not its [skills](skills.md), because everybody in the project can read the answer.
- **MEN-23** Of a comment of more than 12,000 characters the model reads the beginning and what stands around the name of the bot. When its discussion is too long to go beside it, the earliest notes are left out. The model sees in both cases that something is missing.
- **MEN-5** Its answer is one reply in the discussion of the comment, of at most 8,000 characters. When it published, the reply ends with "Pushed" and the link to the commit, or says that the push is unconfirmed when GitLab gave no answer to it. It notifies nobody, and no line of it works as a command to GitLab. A request that ends without an answer replies with the reason.
- **MEN-6** Slack shows it only in the status message of the merge request (WCH-1): that a comment asked for a change, and that it was answered. There is no ⏳, no progress and no answer in the thread.
- **MEN-22** A comment is worked on and answered in a muted thread too. The thread stays muted.
- **MEN-7** While the thread works on something else or a question waits there, the comment waits. Several are taken in the order they were written. While the bot works on a comment, no message in Slack corrects it: a new request waits until it is done. `stop` ends it and says so only to the person who wrote it.
- **MEN-8** If somebody pushed to the branch since, for example by applying a suggestion or by merging the target branch into it, the bot goes on from their commit. It never overwrites it. The thread gets a new sandbox for that, as after an hour without use (SBX-25).
- **MEN-9** What the bot publishes for a comment is followed like any other publication (WCH-11, WCH-14).

## Who may ask
- **MEN-10** The author needs an active account with at least the role Developer in the project. Otherwise the reply says that only project members with this role can ask.
- **MEN-11** The author needs the same role in every other project the sandbox of the thread holds, because the request can read them all. Otherwise the reply says so without naming a project.
- **MEN-12** The request has the access of the requester. If that person may no longer use the bot in the channel, or deleted the request, the reply says that the bot cannot take this on with the access of the request. It says the same when an app asked for the last change that was published (PLN-29), because a comment never runs with the access of an app.
- **MEN-13** On a merge request that no thread opened, or that is merged or closed, the reply says that the bot only changes merge requests it opened. A comment there that is more than a day old when the bot first sees it gets no reply and stays a To-Do, so that connecting a GitLab user answers nothing of the past.
- **MEN-14** If the thread has no confirmed plan in force for the project, if the merge request merges into another branch than the plan says, if its sandbox holds changes of the project that nobody published, if the clone is no longer there, or if a file of the thread was ever put into its sandbox (SBX-46), also when it is deleted by now, the reply says that the bot cannot do it now and names the thread as the place to ask.
- **MEN-15** Everything is checked when the comment is taken on, and again when the work begins. When GitLab or Slack does not answer such a check, nobody gets access: the comment waits for the next minute, and after a day it gets the reply of MEN-14.
- **MEN-18** When a monthly [budget](budgets.md) is used up, the reply says so and that an admin can raise it.

## Failures
- **MEN-16** If GitLab does not confirm the reply, the bot looks whether it is in the discussion before it sends it again.
- **MEN-17** A request that is stopped, withdrawn, or loses its access before it answers still replies once, with what it had published. When the requester has no access any more or deleted the request, the reason is the one of MEN-12, however the request ended; otherwise it is the one of MEN-14.
- **MEN-20** A To-Do that GitLab does not mark as done holds up no other comment.
- **MEN-21** When the channel through which a comment was found gives GitLab up, the comment is answered with the access of the channel that published the merge request.

## Load
- **MEN-19** The bot reads the To-Dos of a GitLab user once a minute, however many channels use it and however many merge requests there are. A comment that waits for its thread costs no request.

## Dropped
- A clean workspace beside that of the thread, for comments where a file of the thread was put into the sandbox. Everybody in the project can read the answer, and the content of the file can also be in the stored changes, the packages and the results of earlier checks. Such a comment is refused instead (MEN-14); the repair of a pipeline goes on, because it belongs to the requester and answers in Slack.
- A switch. The bot answers a comment when the channel has a GitLab connection that can write.
- A run without a confirmed plan. The comment approves the change inside the plan of the thread; a change of code always has a plan somebody confirmed.
- A model conversation of its own, thrown away afterwards. The next request in the thread knows what was changed for the comment.
