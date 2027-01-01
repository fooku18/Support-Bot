# Publishing

How a change from the [sandbox](sandbox.md) becomes a merge request. A thread has one
merge request for each project of its confirmed [plan](plans.md): "its" merge request
below. The bot works on that one only and never merges it.

## The merge request
- **PUB-1** `publish` commits the files of a checkout as they stand, pushes them to a branch of the thread and opens a merge request into the branch the checkout was cloned from. Published again, in the same request or a later one, the change is one more commit and the same merge request is updated. With nothing changed, no commit is added. If the change was taken back completely, nothing is published, and the model reads that the merge request still holds it and can be closed.
- **PUB-2** The commit holds exactly the files the server checked (SBX-18). The server makes it from its own copy, in the name of the user the access token belongs to. Commits made inside the sandbox do not show up.
- **PUB-3** Only a project of the confirmed plan is published, and only if the plan says so: a plan for the sandbox alone publishes nothing. The target is always the branch the plan showed, and never a `support-agent/` branch: `clone_repository` refuses one as the base of a change. Whether the plan is still confirmed is asked once more right before the push.
- **PUB-4** The branch is `support-agent/` and 16 digits that belong to the thread. The commit has the title of the merge request and a line `[task:<id>] run-<n> tree:<tree>`. The title is the first line the model gives, without a draft mark, at most 240 characters. Whether the merge request is a draft is said by WCH-11. Merging it keeps the branch, unless the person who merges chooses otherwise.
- **PUB-5** Before each write to GitLab the bot asks again: may the requester still use it in this channel, does the channel still have this GitLab connection, does the project still exist for it? If not, nothing more is written, also after a wait.
- **PUB-6** No secret gets into a branch name, title, description, commit message, log line or error. Secrets are replaced in everything the model wrote, also in the commands it ran, and so are the markers that stand for one (SBX-15).
- **PUB-30** A value that looks like a secret and is new to the project holds the publication back until the model has said for each such file why the value is no real credential. The merge request shows that reason. A secret of another project of the thread is not published at all.

## The description
- **PUB-7** The bot writes one marked section of the description. What a person writes around it stays, and so does a title a person changed. Nothing the model writes can end the section early, start another one, or hide what the bot or a person wrote below it, for example in a comment, an open code block or a folded part. A line such as `/merge` in it is text and no command to GitLab. If somebody doubled or broke the markers, nothing is updated and the model reads why.
- **PUB-31** GitLab carries out a command such as `/merge` with the rights of whoever sends the description, and the bot sends the text of others along with its own. If their text has a line that could be one, for example in a code block that ends elsewhere after the update, nothing is published, and the model reads which line a person has to change.
- **PUB-8** If a person saves the merge request while it is being updated, their text is not lost. The bot reads the merge request right before it writes. For a save in between, GitLab refuses the update, and the bot reads and writes once more. An older GitLab than 19.7 has no such check, so there a save in that moment is lost.
- **PUB-9** The section says what changed and why, shows up to four pictures and videos from the sandbox under their captions, also what a script of the model filmed (SBX-37), and names the run, the commit and the tree. A picture that GitLab does not take is left out, and the model reads why.
- **PUB-10** **How I verified** lists every check the thread ran on the project with its last result, and, if it also ran before the change, the result from then. A result on exactly the published files counts more than a later one on other files. It says when files were changed after the check or by it, and when a check ran only before the change. A check that the plan names and nobody ran is listed as not run. Failures come first.
- **PUB-11** **Changes beyond the plan** lists each changed file that no confirmed plan of the thread names, and each file the plan names that was not changed, with the reason the model gives or "no reason given". Lockfiles, minified files and source maps do not count.
- **PUB-12** A check whose last result (PUB-10) is a failure holds the publication back until it passes. It does not when it failed both before the change and after it, or when the model says why it fails without the change; the merge request shows that. A check that failed before the change and was not run again since holds it back too: it was meant to show that the change works. No check has to be run again only because a file changed since.

## What the thread learns
- **PUB-13** After a publication the model knows, and is asked to report, what nobody tested or verified on the published files, which conflicts are open, and which projects of the plan have no merge request yet. It also knows the number, the address and the target of the merge request; the thread reads those in the state below the answer (WCH-45), and everything else in the merge request.
- **PUB-14** If the change conflicts with what is on the target branch by now, the merge request is opened all the same, and the model reads which files conflict, because a person has to resolve that.
- **PUB-15** A run that published and then ends without an answer says so in its notice, with a link to the merge request. If it is not known whether the change arrived, the notice says that.
- **PUB-32** The answer of a run that published is short and has a fixed form: a first line in bold that says what changed, a line that begins with `Works:`, and a line that begins with `Not tested:`, where "nothing" is an answer too. Code checks these three and that it has at most 120 words, counted as in REP-46, before it is posted. An answer that misses goes back to the model once (REP-47). The labels count with and without bold, and stay English when the rest is in another language. A run that published nothing, and one that answers a comment on GitLab, have no such form.
- **PUB-33** The model is told more than code checks: at most two sentences after the first line, a line `I assumed:` only when it chose a default nobody had confirmed, at most 100 words, and that everything else belongs into the merge request.

## When others changed something
- **PUB-16** The branch is never overwritten. If somebody else pushed to it, also a moment before, nothing is published, and the model reads whose commit is there. If the bot's commit had arrived first and theirs is on top of it, the model reads that too. A comment on the merge request that asks the bot for a change is the exception: the bot takes on the commit that is there and adds its own (MEN-8).
- **PUB-17** If the merge request was merged, closed, deleted or given another target, or its branch was deleted, nothing is published, and the model reads what a person has to decide. One that was closed from the thread is reopened there first (PUB-23).
- **PUB-18** A project that was renamed or moved is found again, and published where it is now.
- **PUB-19** If the target branch is gone, nothing is pushed.
- **PUB-20** When GitLab refuses the push or the merge request, because of a protected branch or a push rule for example, the model reads GitLab's reason. If the branch had already been pushed, it reads that too.
- **PUB-27** When the clone of a thread was deleted after 30 days without use (SBX-25) and the project is cloned again, the new clone lacks what was published before. Nothing is published from it, and the model reads that a further change needs a new thread.

## Interruptions
- **PUB-21** After a crash or restart at any moment of a publication, the same run finishes it. In the end there is one branch with one commit for it and one merge request. What reached GitLab is asked there, before anything is sent again. While something keeps it from being finished, the model reads that an earlier publish broke off, and not that nothing was published.
- **PUB-22** When GitLab does not answer a write, or its answer is cut off, the bot looks whether the write took effect. If that cannot be told, it says so and claims neither, and the next `publish` looks first. A push counts as refused only when GitLab says so about the branch or turns the request away, whatever else the texts of its hooks say.
- **PUB-29** The published files are stored with the thread at the same time. A sandbox that is lost afterwards does not bring back older ones, which the next `publish` would send.

## Closing
- **PUB-23** `close_merge_request` and `reopen_merge_request` change the merge requests of the thread when somebody there asks for it: one, or all, also one whose opening GitLab did not confirm. Any other merge request is refused. One that a person closed is left for a person to reopen, and a merged one stays as it is.

## Rights
- **PUB-24** The access token needs the scope `api` and at least the role Developer in the project. If something is missing, the model reads what. A project of the confirmed plan that was archived meanwhile is named as such.

## Limits
- **PUB-25** The effort depends on the change, not on the size of the project: only new files, folders and the commit are sent.
- **PUB-26** The description takes 8,000 characters from the model, 8,000 of checks, 4,000 of files beyond the plan and 4,000 of files with values that look like secrets; what is left out is counted. A caption has 80 characters.
- **PUB-28** A file that is too large for the server's copy of the changes (SBX-19), and a repository inside the project, are not in the commit. The model reads their names.

## Dropped
- Holding a publication back until every check ran again on exactly the final files (D25). After an edit of one line whole suites ran again, for up to 20 minutes, and found nothing the pipeline would not find. The merge request says what was checked and when, and the pipeline checks the rest.
- Holding it back when a command failed in `exec`. Such a command is no check, and people wondered which one was meant.
- Holding it back until each file beyond the plan has a reason. The merge request shows "no reason given", and the model is asked to add it.
- `close the MR` and `close it` as controls that work without the model. A mention that asks for it gets the same (PUB-23), except in two states. Right after a run that stopped without an answer, the next mention has no tool that changes something (CTL-8), so a person mentions the bot once more. While a run works, the mention of its requester corrects that run (CTL-16), which closes the merge request and goes on; `stop` ends it. A person can always press **Close merge request** in GitLab.
- Removing the sandbox as soon as every merge request of the thread is merged or closed. It goes an hour after its last use anyway (SBX-25), and earlier when another thread needs the place.
- A switch between a bot that publishes and one that only works in its sandbox. The access token of the channel's GitLab connection decides that, for each channel. With one that can only read, no answer offers **Create MR** (PLN-22), a plan with a merge request is refused before any work (PLN-15), and a plan for the sandbox alone still works.
- Continuing a merge request the database does not know, such as one from before the [cutover](../docs/cutover.md#before-the-day), which is finished or closed there. A request in a new thread opens a new one.
