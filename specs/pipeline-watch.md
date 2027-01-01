# Following a merge request

After a thread has [published](publish.md) a change, the bot follows its merge request:
it reads the pipeline, repairs what a change can repair, and shows in the thread where
the merge request stands. "The requester" is the person whose request published last.

## The status message
- **WCH-1** The thread gets one message for each merge request. It has the number and address, whether it is a draft or ready for review, what its pipeline does, how many comments it has, and a line on what happened last. The bot edits this message in place, also after a restart, and never posts a second one beside it. If somebody deleted it, a new one takes its place. When Slack refuses its form, it comes in a simpler one, like an answer (SLK-22).
- **WCH-2** A merge request whose pipeline runs is looked at every minute, every other one every 5 minutes, and once an hour when a week has passed since the last publication. After 90 days without a publication the bot stops.
- **WCH-3** When the merge request is merged or closed, the thread gets one message that says so, and the bot stops following it. It posts none when it closed the merge request itself for the thread. One that is reopened from the thread is followed again, and one that a person reopened from the next publication on.
- **WCH-4** While a request works in the thread or waits for its turn, the bot neither looks nor posts, so an answer never competes with it.

## The pipeline
- **WCH-5** The pipeline that counts is the one of the last commit the bot published. A pipeline for merged results or in a merge train counts too, if it began after the publication. One of an earlier commit never does.
- **WCH-6** A pipeline that passed changes the status message and posts nothing.
- **WCH-7** When only a person can go on, the thread gets one new message with the merge request, the reason and what to do: a manual job waits, the pipeline was canceled or skipped, it failed outside its jobs, in more than 10 jobs, in a job that deploys or releases, or for another reason than the script of a job, whose reason it names. No pipeline within 30 minutes and no result within 24 hours are such cases too. Each is told once, also across a restart.
- **WCH-8** A failed job that is allowed to fail counts as passed.
- **WCH-9** If somebody else pushed to the branch, the status message says so. Nothing is posted and nothing is repaired until the thread publishes again.
- **WCH-10** In a project that runs no pipelines at all, none is missed.

## Draft and ready
- **WCH-11** `publish` opens a new merge request as a draft. A person ends that draft with **Ready for review** (WCH-47), and the bot only after such a press: it then marks the merge request as ready once it sees that the pipeline of the commit at its head passed, or that the project runs no pipelines. Without a press it stays a draft, however long its pipeline has passed. The bot ends only a draft it began: one that a person marked as a draft stays one, also when a person ended the bot's own draft before, and one that is ready stays ready when it is published again.
- **WCH-12** The GitLab connection of a channel can name up to five reviewers. They are asked for a review when the merge request becomes ready, beside those who were asked before. If GitLab does not take one of them, the thread is told who has to be asked by hand.
- **WCH-13** If GitLab refuses to mark it as ready, the thread is told the reason and that a person has to do it. If GitLab gives no answer, or its rate limit is reached, the bot looks again before it says or tries anything. It never replaces a title or description that was saved in between.

## Repairs
- **WCH-14** When up to 10 jobs failed in their scripts, the bot starts a repair in the thread, a request of its own. It has the conversation of the thread, so it knows the request, the plan and the answers, and it reads the failed jobs with the last 6,000 characters of the first three logs, marked as untrusted. It fixes the cause, checks it and publishes to the same merge request.
- **WCH-15** The repair is told which of the failed jobs also failed in the last finished pipeline of the target branch, with the end of that log. It leaves alone what fails there for the same reason, and says so. A report that repairs have ended names those jobs too.
- **WCH-16** A repair has only the tools of the sandbox, and `publish` for this one project. It cannot clone another repository, propose a plan, read another service or the web, close a merge request or offer one.
- **WCH-17** When a repair would go against what the requester asked for, it asks in the thread before it publishes.
- **WCH-18** After three repairs in a row without a pipeline that passes, the bot stops and the thread is told. Something a person asks for that publishes starts the count again. One pipeline starts at most one repair, also across a restart, and none starts 24 hours after the last publication.
- **WCH-19** A repair that publishes nothing says why in its answer, and the status message says that a person has to go on. It has no **Try again** button.
- **WCH-20** Instead of a repair the thread is told of the failure when the plan is no longer in force, when the merge request merges into another branch than the plan says, when the sandbox holds changes that nobody published, when a request in the thread stopped and can be tried again, or when a monthly [budget](budgets.md) is used up. While a question waits in the thread, both wait.
- **WCH-21** `stop` in the thread ends the repairs until somebody publishes again, also when nothing works at that moment and for what was published a moment ago or is on its way to GitLab.
- **WCH-37** `cancel` ends only the request that works, also when that is a repair. The merge request is followed as before, and the next pipeline that fails gets its repair, unless the plan ended with the request (PLN-10).
- **WCH-38** After `!restart` the merge requests of the thread are followed and repaired as before, in the same status message.
- **WCH-41** A repair that is the first to work after `!restart` reads the thread again (CMD-31), also the request that published last.
- **WCH-39** A thread that `!fork` started follows none of the merge requests of the old thread. They stay there, and `stop` in the new thread does not end their repairs.
- **WCH-22** After `publish` the model knows that the pipeline is followed and repaired, so the answer can say so.
- **WCH-35** A job that was run again in GitLab and failed again is a new failure: the thread is told, or it is repaired, like the first time. The pipeline still gets only one repair.

## The reminder
- **WCH-42** When an open merge request has been quiet in GitLab for three working days, the thread gets one new message that reminds the requester of it. There is never a second one for the same merge request, also after a restart, a crash or a later publication. Every change GitLab counts as an update starts the time again. After `stop` the reminder still comes, because the merge request is still open.
- **WCH-43** The reminder mentions the requester, unless that is an app. It names the merge request, for how many whole working days it has been quiet, what is missing, and that it can be closed if nobody needs it. When the pipeline needs a person, what is missing is the line of the status message. Otherwise it is the end of the draft, or a review or a merge.
- **WCH-44** The reminder comes from Monday to Friday between 9:00 and 17:00 in the time zone of the requester, in UTC when the zone is unknown. Working days are Monday to Friday in that zone, public holidays too. None comes after more than ten quiet working days, in a muted thread, after somebody else pushed to the branch, while the pipeline runs, in the same look as another message about it, a new status message included, or while the thread works, delivers an answer or a question, publishes, or holds a repair that waits. All of this is checked again right before the message is posted. What does not hold then is looked at again the next time.

## Access and text
- **WCH-29** Before every look, message, write and repair the bot checks that the requester may still use it in the channel, and that the channel still has a GitLab connection that reaches the project. If not, nothing is read, posted or repaired. It goes on when the access is back.
- **WCH-30** What comes from GitLab is shown as plain text. It cannot mention anybody in Slack, hide a link or look like formatting.
- **WCH-31** In a muted thread only the status message changes. Nothing new is posted and no repair starts.

- **WCH-34** The next request in the thread reads what the bot told there about a merge request, so that "what does that mean?" can be answered.

## Failures
- **WCH-32** When GitLab or Slack does not answer, or GitLab leaves out the commit of the merge request, the status message stays as it is and the bot looks again a minute later. One merge request that cannot be read holds up no other.
- **WCH-36** When GitLab's rate limit is reached, the bot asks this GitLab nothing more about comments and other merge requests until it looks the next time, half a minute later.

## The sandbox meanwhile
- **WCH-33** While a pipeline runs, the sandbox of its thread is not removed for idling, so that a repair finds everything set up. Another thread that needs the place still gets it.

## Dropped
- Ending the draft as soon as the pipeline has passed (until D71). A pipeline says that the change runs, not that it is what somebody wanted, and nobody in the thread ever had to say so.
- Keeping the draft after `stop` (WCH-40). It held back the end that came by itself. Now a person ends the draft, and whoever presses after `stop` wants it.
- A second reminder, and a setting for when it comes. Whoever let the first one pass knows of the merge request.
- `accept`, and items a person has to accept before a merge request becomes ready. If a job fails that fails on the target branch too, the thread is told, and **Mark as ready** in GitLab is one click.
- Proving line by line that a failure is the same as on the target branch, from the messages of the known test runners. "Inconclusive" was the usual result. The model reads both logs.
- Not repairing at all when every failed job also fails on the target branch. A second failure in the same job would go unnoticed. The repair says what it found.
- New comments of a merge request in the thread, in batches, after `watch !7`. Nothing told people that this existed. The status message counts the comments and links to the merge request (WCH-1), and a comment that names the bot is worked on in any case ([MEN-1](gitlab-mentions.md)). Whoever wants to read the others in Slack asks for a repeated [follow-up](follow-ups.md) that reads them.
- Settings for the number of repairs, drafts and the status message. Three repairs were the usual setting. Drafts and the status message are always there.
- Repairs with a conversation of their own, and none in a thread with several repositories. The conversation of the thread knows what was asked, and the tools of a repair reach nothing beyond the confirmed plan.
- "CI passed" as a message of its own. The status message says it (WCH-6), and a result that needs nobody is no reason to call people back to the thread. A merge request that nobody touches for three working days is one (WCH-42).
- Telling people that there is a watch, or that it ends. When a pipeline fails after `stop`, the thread is told why nothing repairs it.
- Following a merge request the database does not know, such as one from before the [cutover](../docs/cutover.md#before-the-day), which is finished or closed there. For one that stays open, people look at the pipeline in GitLab, or have a new thread open a new one.
