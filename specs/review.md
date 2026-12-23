# Reviews

Two uses. A person asks in Slack for the review of a merge request and gets the points as
comments on GitLab. And before the bot publishes a change of its own, another model reads
it.

## A review as comments
- **REV-1** When a person asks for a review of a merge request, the model shows a card with the addresses of the merge requests and one button, **Start review**, before it reads them. The card says that a comment on a line of code can block the merge until somebody resolves it.
- **REV-2** Only the requester's own press of the button starts the review. A typed reply starts nothing, not even "Start review", and somebody else's press gets a private note.
- **REV-3** Every verified point becomes a comment of up to 2,000 characters, at most 10 in one call and as many calls as it takes. The answer in Slack is short: how many comments there are, a link, and what was not checked. If somebody else posted the merge request in the thread, it mentions that person first.
- **REV-4** A point about a line of code is placed on that line. The line is found by its text, at most 20 lines from the number the model gives. A text without a letter or digit counts only at exactly that number. A point without a line is a general comment.
- **REV-5** The comments of a call are all checked before the first is posted. If one has no place in the diff or breaks a rule, none is posted and the model reads which one and why.
- **REV-6** Only the merge requests on the card of the same request get comments, whatever a merge request or a page says. They have to be open, must not come from a fork, and must still have the commit that was reviewed.
- **REV-7** One review comments on one commit. A second request, a retry or another thread posts nothing to the same commit, and the model reads that a review is already there.
- **REV-8** The same comment is never sent twice. When GitLab does not confirm one, the bot looks for it. If it still cannot tell, the answer says that the comment may be on the merge request.
- **REV-9** A comment notifies nobody, is no command to GitLab, and holds no secret.
- **REV-10** What could not be posted stands in the answer in Slack, with the reason. If the token of the channel can only read, or the access was taken away, that is every point.
- **REV-11** A run that ends without an answer after its first comment says in its notice that comments may be on the merge request, naming at most five.
- **REV-12** Only a person's request by mention can start a review, also when that person has it answered again (FBK-11). A reply without a mention, an app, a repair, a comment on GitLab, **Create MR** and everything that starts by itself cannot.
- **REV-13** No comment starts when less than 15 seconds are left before the time the run keeps for its answer. The rest is reported as not posted.
- **REV-14** The bot never approves, resolves or merges.
- **REV-21** When a restart interrupts a call and it cannot go on afterwards, for example because somebody pushed meanwhile, the model reads that comments of the call may already be on the merge request, not that nothing was posted.

## A second pair of eyes
- **REV-15** When `publish` is called, a separate model request with nothing of the conversation reads the change before it goes to GitLab: the plan with what was asked, and what a later request asked for on top of it; the difference to the commit the change is based on, at most 60,000 characters and without lock files and other generated files; the checks with their results; and the rule files of the repository that apply to the changed files. Secrets are hidden as everywhere. It can read the checkouts and changes nothing. It has 15 steps and 5 minutes.
- **REV-16** What it finds stands in the merge request, folded in under **Independent review**: at most 12 findings with file, line and reason, each `blocking` or `follow-up`, marked as advice. The findings never hold the publication back. The model reads them too.
- **REV-17** Without a result the merge request says "Review: unavailable" and why, and the change is published all the same. That is also so when less than 3 minutes of the run are left; 2 minutes always stay for the publication.
- **REV-18** The review uses the planning model of the channel, otherwise its answer model, if that is another one than the model that wrote the change. Otherwise it uses the same one.
- **REV-19** The same files with the same checks are reviewed once in a request, however often `publish` is called.
- **REV-20** For a request from a comment on GitLab the reviewer gets that comment as what was asked, and nothing of what was asked in Slack, because its findings are visible on GitLab.

## Dropped
- `GITLAB_REVIEW_COMMENTS` and `CODING_REVIEW`. Comments need a press of the button for every review and a token that can write. The review before publishing is always there: it was switched on wherever the bot published, and it holds nothing back.
- Not showing the card when comments are switched off. There is nothing to switch.
