# Folding

In a thread about a code change the newest result should be the one that is read. What it
replaced becomes one line with a button that shows the old text. "The line" is that line,
"to fold" is to edit a message so that it shows nothing else.

## Behaviour
- **FLD-1** In a thread with a code change, a result folds once every merge request that it published was published again by later answers in the thread. A result for two merge requests stays whole, with its buttons, until both have a newer one. So the message that holds the state of a merge request (WCH-45) never folds.
- **FLD-2** The questions that were answered in a run, its plans included, fold when the answer of that run stands in the thread, not at the press.
- **FLD-3** When a request that stopped or failed was tried again and that got its answer, the notices of the tries before fold. Every other notice stays, also "Stopped."
- **FLD-4** Only an answer in the thread folds something. A run that stopped, failed, was withheld, or answered a comment on GitLab folds nothing, and nothing folds in a thread without a code change.
- **FLD-5** The line of a result is "Replaced: " and its first line. That of a question is its first line, ✓, who answered and the answer. A plan that was shown reads "✓ Plan confirmed by" with the person and the goal, or "Plan changed: " and the goal when it was not confirmed. A notice reads "Stopped, then tried again".
- **FLD-6** The line has at most 150 characters. What is too long is cut at its end, never the mention of the person, and at least 40 characters of an answer stay. It notifies nobody (SLK-18), and what a person or the model wrote in it mentions nobody and has no marks of headings and bold text.
- **FLD-7** A folded message shows the line and one button, **Details**. It has no other buttons, so nobody can vote on it any more. Votes that were given stay.
- **FLD-8** No message folds before the one that takes its place stands in the thread. Folding happens a few seconds later and does not hold up any answer. A restart in between goes on with it.
- **FLD-9** The bot edits as the requester of the answer that took the place. So it does not matter whether an earlier requester has left the channel.
- **FLD-10** **Details** opens a form for whoever pressed it, with the whole old text: the answer, the notice with its hints, or the question with its options, who answered and what. Below stand links to the merge requests of the thread.
- **FLD-11** Everybody who may use the bot in the channel can open it. A button with the value of another thread or channel opens nothing and gets the private note of a refused click. When the form does not open, the note says so.
- **FLD-12** The form shows bold text, links, lists and headings as Slack writes them, and tables and code as code. Marks inside inline code stay, here and in the line (FLD-5), and so does a `#` that belongs to the text of a heading, as in `C#`. It notifies nobody. A cut between two parts of the form falls between lines and leaves code as code. A longer line is cut too, and no character of it is lost.
- **FLD-13** The model reads the old text in place of the line: with the thread after `!restart`, with the old thread after `!fork`, behind a link to the thread, and when it decides whether a reply is meant for the bot. Of a question it reads the question.
- **FLD-14** A change of the state of a merge request never brings a folded message back, also when both happen at the same time.

## Failures
- **FLD-15** When Slack does not take the edit, the bot tries again after 1, 2, 4 minutes and so on, at most an hour apart, and gives up after 24 hours. It gives up at once when Slack refuses the edit, the message is gone, or the requester may not use the bot any more. The message then stays as it is.

## Limits
- **FLD-16** The form holds at most 95 parts of 3,000 characters and 200 kB of text, because Slack takes 100 parts and 250 kB. Whoever reads a longer text is told that the rest is cut.

## Dropped
- Folding answers that published nothing, threads without a code change, and results from before this was there: nothing says which of them is outdated.
- Folding a notice after another message: nobody knows whether the stopped request was taken up.
