# Slack

What a thread shows of a request: that the bot works on it, what it does, and
the answer. And the connection that brings messages in.

Who may see a post is in [access](access.md); when an answer is posted, and that
it is posted once, is in [runs](runs.md).

## Connection
- **SLK-1** The bot opens the connection to Slack itself and needs no public address. When it breaks, or Slack asks for a new one, the bot connects again, and a message sent in between is answered once.
- **SLK-2** Events are stored one after the other in the order they arrive, also when the connection changes in between.
- **SLK-3** What arrived before the connection broke is still handled: Slack never repeats a click on a button.
- **SLK-32** When the database fails, messages and clicks wait up to 10 seconds for it, in their order. So a short disturbance loses no click, and a `stop` does not overtake the request it was meant for.

## While a run works
- **SLK-4** While a run works, its request carries ⏳ and the thread shows one status message in italics: "Thinking…", then what the run does, such as "Reading merge request !123…", "Searching Slack…" or "Working…".
- **SLK-5** The status message is edited in place, at most every 3 seconds. The newest line always gets shown.
- **SLK-6** ⏳ and the status message go away once the answer is posted, when the run ends without one, and while a question waits for its answer. When the run goes on after a question, they come back without the checklist from before.
- **SLK-7** After a restart or a crash the run goes on with the status message it has. What an ended run left behind is removed, also when a crash or a late Slack hid whether the message was posted.
- **SLK-29** Once a run has ended, no status message is posted for it any more, however long Slack held it up before.
- **SLK-8** For work of several steps the model reports them with `update_steps`, and the status message becomes a checklist: `*Working* · 1/3 done`, a line for each step (`✓` done, `▸` in progress, `✕` failed, `–` skipped, `○` pending) and the current activity below. The first checklist appears at once.
- **SLK-9** A status message quotes nothing it cannot trust: from a tool's input only the number of a merge request or issue and a Jira key, and a step's title without formatting, links and mentions. The notification of a checklist holds no titles.
- **SLK-10** Status messages and ⏳ are best effort. A slow or failing Slack neither delays nor fails the run and its answer.
- **SLK-11** A request that is refused gets no ⏳ and no status message.

## The answer
- **SLK-12** An answer is Markdown that Slack formats, with the footer in small print below.
- **SLK-13** The first Markdown table that fits becomes a native table. Links, bold text, inline code and `<br>` work in its cells; a table in a code block stays as it is.
- **SLK-14** With the tool `chart` the model puts up to two charts into an answer: line, bar, area or pie, each where its block stands.
- **SLK-15** Notifications, and apps that cannot show blocks, get the answer as text without the footer: a chart as `[Chart: title]`, a table as a list if that is shorter.
- **SLK-16** An answer that is too long for a message arrives as the file `answer.md`, followed by a message that says so and shows the beginning. The beginning ends at a paragraph or a line, and never inside an open code block; a chart further down is only in the file. Later requests in the thread know the whole answer.
- **SLK-30** Slack may show a file later than it confirms it. The message about the file waits for that, up to 10 seconds, so that it stands below the file.
- **SLK-17** A long answer arrives once, the file and the message, also when a crash or a lost connection hides whether Slack took one of them.
- **SLK-18** An answer never notifies a channel or a group: `<!here>` and its kind become plain text such as "@here", in every spelling and also in a table and in the title of a chart. People can be mentioned.
- **SLK-33** The same holds for a question of the bot. Its options are the model's words: when Slack refuses the buttons and they arrive as text, they are shown as they stand and mention nobody.
- **SLK-19** Links in an answer get no preview.
- **SLK-20** The buttons of an answer stand below its footer, also when Slack gets the simpler form.
- **SLK-21** The message of an answer can be found from its run and the run from the message: the run keeps the message's timestamp, the message's metadata names the run.

## Failures
- **SLK-22** When Slack refuses an answer, for whatever reason, it gets the answer without table and charts, and if it rejects that too, as plain text.
- **SLK-23** When the file of a long answer cannot be attached, the message says so and offers the rest in the thread. A refusal counts at once; otherwise the bot tries for about two and a half minutes.
- **SLK-24** A chart that breaks a limit, and every chart after the second, is replaced with "Chart not shown."
- **SLK-31** However long Slack fails, the bot goes on trying to remove ⏳ and the status message of an ended run, and needs no restart for it.

## Limits
- **SLK-25** A message takes 12,000 characters of Markdown, its notification 3,900. The beginning of a long answer has at most 3,000. Slack sets the first bound.
- **SLK-26** A native table has at most 100 rows with its header, 20 columns and 10,000 characters, and a message has one. Others appear as a list, or as written if that is shorter. Slack sets the bounds.
- **SLK-27** A chart has a title of at most 50 characters, 1 to 20 categories and 1 to 12 series with names of at most 20, axis labels of at most 50, and one number per category and series. A pie has one series of positive numbers and at most 12 categories. Slack sets the bounds.
- **SLK-28** A checklist has 2 to 8 steps with titles of at most 80 characters. A run may update it 6 times, and again after its question was answered.

## Dropped
- The hash of `answer.md` in the message's metadata, and the check that the file arrived with it. Nobody saw it; Slack confirms the upload, and the run keeps the whole answer.
- Giving up on `answer.md` after one uncertain upload. The bot now looks whether the file arrived, so nobody has to ask for the rest because of a short disturbance.
- Only the first eight lines of a run could post the status message, which kept late lines from leaving one behind. The lines of a run now go through one worker that also removes the message.
- Looking for a status message in ten pages of the thread after every restart. The run remembers its message and looks only when a crash hid it.
- The switch `SLACK_SOCKET_MODE`. Without `SLACK_APP_TOKEN` the bot does not connect.
