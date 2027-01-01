# Commands

A person mentions the bot with a word that starts with `!` and sees or changes
how the bot works in this channel or thread. No model takes part. `!fork`, which
goes on with a thread in a new one, has its own spec: [fork](fork.md).

"The thread" is one the bot has worked in. "Full member" is a member of the
paired workspace who is no guest, no bot and not deactivated.

## Calling
- **CMD-1** A mention followed by `!` and the name of a command, in any case, runs that command. It starts no request, corrects none and answers no question, also while the bot works or a question is open. `help` and `what can you do here?` after a mention mean `!help`. In a [direct message](direct.md) no mention is needed, and only two commands work (DIR-10, DIR-11).
- **CMD-2** `!` inside a sentence, in a quoted line, or after the mention of another app calls nothing. Neither does a reply without a mention that begins with `!`; it starts no request either.
- **CMD-3** An unknown command, and one whose text does not fit, changes nothing. Only its sender is told, and gets the list of all commands with their syntax.
- **CMD-4** The text of a command counts as typed, with its spaces and line breaks. Only the one space or line break in front of it, and the "Sent using" line that an app adds at the very end, do not belong to it.
- **CMD-5** Everybody who may use the bot in the channel can use the commands. Only full members can open and save the form of `!config` and change notes; guests, bots and people of other organizations are told so privately.
- **CMD-6** The rights of a person are checked when the command arrives, when a form is opened and when it is sent. What Slack said about a person counts for up to 60 seconds (ACC-9).

## What a command answers
- **CMD-7** A change is confirmed in the thread, once, by a message that names who made it. `!help` and the list of notes are for everybody too. Everything else is told only to the sender.
- **CMD-8** A confirmation is stored together with its change, so a restart in between loses neither and repeats neither.
- **CMD-9** A note, an instruction and the name of a tool appear literally: they mention and notify nobody, whatever they contain.
- **CMD-10** Commands, their answers and other notes of the bot, such as the one about a used-up budget (BUD-8), are left out when the model reads the thread.
- **CMD-44** Every [MCP server](mcp.md) of the channel counts as a tool of its own and appears with its label: in `!help` when it works, and in the warning of `!config` when it does not.

## `!help`
- **CMD-11** `!help` names the tools that work in the channel, the kinds it lacks or that do not work, three questions to try and the commands, and how to ask for a cross-post where the workspace allows it. Below the missing kinds it links to the channel's tools, when the settings pages have a public address.
- **CMD-45** Below that `!help` names the MCP servers of the workspace that the channel does not have, by label: first those that members of the channel can add and guests cannot (MCP-43), then those that only an administrator can. It says where to add one. A server of the channel is not among them, whether it works or not, and neither is one that is turned off, because it cannot be added. Without such a server this part is missing.
- **CMD-46** In a channel that is shared beyond the workspace this part is missing too, because outsiders do not need to know which servers there are. What counts is what Slack says right before the post, also when the answer is posted late or after a restart. It is posted without this part unless Slack said within the 5 seconds before that the channel is neither shared, nor about to be, nor shared within an organization.

## `!config`
- **CMD-12** `!config` tells its sender in a sentence when the bot answers here, how many tools it has, the model with its effort, the model for code changes if that is another one and the channel has GitLab, and whose instructions it follows. A second line names tools that do not work. Below stand **Edit settings** and, when the settings pages have a public address, **Open full settings**.
- **CMD-48** `!config` lists up to 5 untrusted bots that the bot recently ignored in the channel (SET-35), each with its name and ID, and says how many more there are. It says that members of the channel, but not guests, can trust them in the full settings or, when the settings pages are off because `ADMIN_PUBLIC_URL` is not set, that an operator must enable those pages first. The names appear literally (CMD-9), in the notification too. When no bot was ignored, the line is missing.
- **CMD-49** That line is there only when Slack said within the 5 seconds before the answer is delivered that the channel is not shared beyond the workspace, as for CMD-46. In a shared channel, and without that word of Slack, it is missing from the message and from its notification.
- **CMD-13** The form changes when the bot answers without a mention, the model, the effort and the channel's instructions, and where the channel has GitLab the model for code changes. It shows what holds now and what "default" means at the moment.
- **CMD-14** The form has one choice for planning and coding. When they were set apart, it names both and leaves them alone.
- **CMD-15** The confirmation of a saved form names only what changed. Of the instructions it says "set", "edited" or "removed" and how long they are, never the text. A form that changes nothing posts nothing.
- **CMD-16** A form that was opened before somebody else changed the settings is refused and says so (SET-22). A form that is sent again because its first answer got lost is accepted and changes and posts nothing more.
- **CMD-17** What the settings refuse is said in the form, which stays open.

## `!memory`
- **CMD-19** `!memory remember <text>` saves a note for the channel, `!memory replace #<id> <text>` changes one and `!memory delete #<id>` deletes one. Numbers are never used again. A note replaced by the same text counts as unchanged.
- **CMD-20** `!memory` and `!memory list <page>` show the notes in a table with their number, text, and when and by whom they were last confirmed.
- **CMD-21** A run reads the notes of its channel, below the workspace's and the channel's instructions, as information to check and not as instructions. A note cannot leave its place there, whatever it contains. A change counts from the next request, and for one that waited for an answer as soon as it goes on.
- **CMD-22** Only these commands change notes; the bot never does. They stay when the channel is turned off, and go when its settings are reset.
- **CMD-23** The record of changes says who changed which note and how long it is, not its text.

## `!feedback`
- **CMD-24** `!feedback` gives its sender a button that opens a form, filled with the text after the command. Sending it stores a report for the people who run the bot, and the sender is thanked privately.
- **CMD-25** A report holds the sender, the channel, the thread if the command was sent in one, and the text. No message of the thread and no run belongs to it, and the form says who can read it.
- **CMD-26** One `!feedback` gives one report, however often its form is sent.
- **CMD-27** Reports stay when their channel is reset and go with the workspace. Deleting one is recorded without its text.

## `!mute`, `!unmute`, `!restart`
- **CMD-28** In a muted thread the bot does nothing it was not asked for: a message without a mention starts, corrects and answers nothing and gets no note, and no run starts by itself.
- **CMD-29** The words that control (CTL-1), `continue <answer>` and the buttons work in a muted thread, and it stays muted. A run at work finishes and posts its answer.
- **CMD-30** `!unmute` ends it, and so does a new request by mention, also `retry`.
- **CMD-31** After `!restart` the next request of the thread starts a new conversation with the model, which reads the thread, the bot's answers in it and its files again. Everything else of the thread stays, such as a request that can be tried again, a plan in force with its files, projects that were allowed (PLN-47) and merge requests, the mute, and the limits on web lookups after private data (TOL-11).
- **CMD-32** `!restart` is refused while the bot works in the thread, a request waits or a question is open.
- **CMD-33** These three work inside a thread the bot has worked in. Elsewhere, and when nothing would change, only the sender is told.

## Failures
- **CMD-34** When Slack cannot say who the sender is, a command changes nothing and is tried again (CTL-38). A form that could not be handled is not acknowledged (CTL-25).
- **CMD-35** When Slack does not confirm a confirmation, the bot looks for it in the thread and posts it again only once it is certainly absent, a minute later. Meanwhile the bot reacts to the thread as always.
- **CMD-41** Confirmations and lists appear in a thread in the order of their commands, also when one of them has to wait, so that the last one says what holds.
- **CMD-42** After the first message of a thread was deleted, no confirmation is posted there (ACC-10). The change stays.
- **CMD-43** The bot tries to post a confirmation for about six hours, as it does for an answer (CTL-39), also across a restart. After that, or when the sender has lost access, only the log says that it is missing; the change stays. An answer for the sender alone is given up after two minutes, because it can be asked for again.
- **CMD-36** When Slack does not open a form, the sender is told whether to press the button again.

## Limits
- **CMD-37** A channel has at most 50 notes of 1 to 1,000 characters each and 12,000 together, because every request carries them. A change over a limit is refused as a whole.
- **CMD-38** A page of notes has at most ten notes and 8,500 characters, an emoji counted as two; Slack takes 10,000 in a table.
- **CMD-39** A report has 1 to 3,000 characters, which Slack allows in an input. The form says so when it cut a longer text.
- **CMD-40** The form has two boxes for the instructions, because Slack allows 3,000 characters in one and the settings 4,000 together. The parts are joined as they are.
- **CMD-47** The list of servers in `!help` has at most 3,000 characters, which Slack allows in a section, counted with its escapes. It names whole labels and then says how many more there are. When members can add some servers and only administrators others, neither list takes the place of the other.

## Dropped
- Refusing `!config` itself to guests and people of other organizations. What it says is no secret in the channel, `!help` names the same tools; the form stays closed to them.
- Posting the syntax, a refused note and "nothing changed" for the whole thread. Only the sender needs them.
- Buttons and forms that expire. The form always opens with the current settings and is refused when they changed, and rights are checked each time.
- A list of confirmations that did not arrive. The bot keeps trying for hours, and one that is given up is in the log.
- Changing tools, skills, schedules, webhooks and budgets in the form. The settings pages do that.
