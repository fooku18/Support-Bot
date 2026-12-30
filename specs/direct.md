# Direct messages

A member of the workspace asks the bot alone, in the chat that Slack opens between the
two. An administrator turns this on and picks the tools once, for the direct messages
of all users.

A direct message (DM) is recognised by its place: the ID of its channel begins with `D`.
What the other specs say holds there too, except where this one says something else.

## Behaviour
- **DIR-1** While DMs are on, every message of a full member there is a request, with or without a mention of the bot, and gets one answer in the thread of the message. No model decides whether it was meant for the bot.
- **DIR-2** A message outside of a thread begins a new conversation, and one in the thread goes on with it. The request of one person holds nothing of what somebody else wrote in their DM.
- **DIR-3** While DMs are off, and for a guest, no tool is called and no model asked. The writer is told once for each message, privately: "I can’t answer direct messages from you at the moment. Mention me in a channel instead." When Slack does not take that, nothing more happens. A deactivated person and one of another organization get no answer either.
- **DIR-4** What a membership is in a channel is here that Slack calls the chat a DM of this person and the person a full member. Both are checked wherever a membership is ([ACC-2, ACC-3, ACC-5](access.md)). So a request ends before its next tool call or post when an administrator turns DMs off or the person is no full member any more.
- **DIR-5** When Slack does not say that the chat is a DM or whose it is, or names somebody else, nothing is called and nothing posted there, not even a private notice, also after a click.
- **DIR-6** Edits, messages of apps and bots, and messages in a group DM start nothing. Deleting a request withdraws it (ACC-4).
- **DIR-7** The words that control, `retry`, corrections, files, votes, **Try again** and **Think harder** work as after a mention in a channel.
- **DIR-8** While a question of the bot is open in the thread, a message that is only text is its answer and no request of its own. One with a file, with or without text, changes nothing, and its writer is told that a question waits, as in a channel (CTL-34).
- **DIR-9** The first answer in a DM says below it who can read the chat: "Only you and I see this chat. The people who run me can look up your questions and my answers until they are deleted, 90 days after the last question in a thread. If an answer could help others, ask in a channel." Later answers do not, in other threads neither.

## Commands
- **DIR-10** `!` at the beginning calls a command, without a mention too, and `help` alone means `!help`. `!help` and `!restart` work. Such messages are left out when the model reads the thread, as in a channel (CMD-10).
- **DIR-11** Every other command, also an unknown one, changes nothing and is answered privately with "This command doesn’t work in direct messages. Use it in a channel."
- **DIR-12** `!help` says there that no mention is needed, which tools work, what to try, and the two commands. It links to no settings and names no server that is off.

## What a run may do
- **DIR-13** A run in a DM only reads. It gets no tool that changes something outside, and none for schedules, webhooks, follow-ups, cross-posts and recording an operational note, and none that lists the threads of a channel. That holds for corrections, **Try again**, **Think harder** and scripts of Code Mode as well. An MCP server offers what an administrator allowed on its page, as in a channel.
- **DIR-14** Nothing of the work on code is there: no plan, no offer of one, no sandbox, not even to read code, and no **Create MR**. The reading tools of GitLab are.
- **DIR-15** The request tells the model that it is a direct message, instead of the name and the topic of a channel. It holds neither notes of a channel (CMD-21) nor the list of MCP servers that are off (MCP-46).

## Settings
- **DIR-16** A workspace has one set of settings for all its DMs: on or off, model, effort, instructions, tools, MCP servers, skills, budget. The instructions of the workspace and its skills for every channel count there too.
- **DIR-17** DMs start off and without tools: in a new workspace, after an update and after an import. Turning them on adds no tool. Pairing a workspace again keeps their settings.
- **DIR-18** All DMs share one budget. Once it is used up, everybody's next message is answered with "Direct messages have used their monthly budget. I can start new work again next month (UTC) or when an admin raises the budget."
- **DIR-19** A daily limit of an MCP tool counts the calls of all DMs together, and at the limit the model learns that it is the one of direct messages.
- **DIR-20** The page **Direct messages** of a workspace holds all of that. Its first sentence says that the settings apply to the direct messages of all users. Instructions and model are saved apart from the tools.
- **DIR-21** Only administrators open and change it. For everybody else, and for every page a channel has and DMs have not, the address answers like that of an unknown channel. So does the ID of a single DM, for administrators and the API as well.
- **DIR-22** The page chooses skills from the library of the workspace. A skill of its own cannot be created for DMs, neither there nor with the API.
- **DIR-23** The page names the scopes that the Slack app lacks for DMs. Without them no message arrives.
- **DIR-24** The API reads and sets the same with `direct` as the ID of the channel. A reset is refused.
- **DIR-25** Direct messages are no channel: no list and no count of channels has them, no warning says that the bot is missing there, and `lumi ask` does not take them as a channel.
- **DIR-26** Where a connection or a skill says where it is used, "Direct messages" stands with a link to the page; somebody who is no administrator reads the name without the link. A connection that DMs still use is not deleted.
- **DIR-32** Somebody who is no administrator reads nothing about these settings elsewhere either. The audit log and the recent changes on the first page leave out every change of them and show as many others instead, and the budget of DMs is missing on the first page and in Analytics. What such a person may see is that DMs use a connection or a skill (DIR-26), and their usage (DIR-27).
- **DIR-31** **Add to Slack** and the definition of the app ask for the scopes `im:history` and `im:read`. The definition has the event `message.im` and lets people write in the Messages tab.

## Analytics
- **DIR-27** The usage of all DMs is one entry, "Direct messages", in the table of channels, in the filter and in the exports. The most expensive threads leave them out, and a vote on an answer shows neither a link nor who asked.
- **DIR-28** No page, export or answer of the API holds the ID of a DM, a link to one or the name of somebody who used one. Only the log of the server names the ID, as it does for channels.

## Failures
- **DIR-29** A message that cannot be handled in all its attempts is answered with the notice that a mention gets.

## Limits
- **DIR-30** 90 days after its last request a conversation in a DM is deleted entirely: requests, corrections, questions, answers and votes, also one that was refused or never got an answer. One with a newer request or one that still works stays whole. Only the usage records stay, for 400 days, with who, when and cost and without text. A later message in the thread begins a new conversation, which reads the thread in Slack again. Who presses a button under a deleted answer is told that it cannot be used any more, also when the deletion runs at that moment.

## Dropped
- Group DMs. Everybody in one reads the answers, so neither the rule of a channel nor the one of a DM fits.
- Settings, a budget or a list of allowed people for each person. An administrator would have to keep them for everybody, and people would appear by name.
- Changing code, schedules and posts elsewhere. Colleagues should see and be able to stop them.
- `!memory` and `!feedback`. A note would reach everybody's DMs, and a report shows the person and a link to the thread.
- A DM that the bot begins.
