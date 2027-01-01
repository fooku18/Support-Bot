# Slack tool

The model follows a link to a message, looks for earlier threads of the channel,
searches public channels and looks up a person. A channel has these tools when
the Slack connection is assigned to it.

Everybody in a channel reads an answer there, so what the tools read is bound to
what the channel and the requester may see.

## Behaviour
- **SLT-1** A link to a message gives the message with its thread: author, time and text of each, with the blocks and attachments of apps. The linked one is marked and always there. A folded message of the bot has its old text (FLD-13). The list of threads, a search and a cross-post show its line.
- **SLT-2** A message is read when the channel is public, belongs to this workspace alone, and the bot and the requester are both in it. A private channel, or one shared with another organization, is read only in a request from that same channel, and a direct message never. The bot need not be on in that channel.
- **SLT-3** A refusal says what a person can change. For a private channel elsewhere it says only that the channel cannot be read, exactly as for one that does not exist.
- **SLT-4** Access to the channel of a link is checked before the read and again after it, before the model gets anything.
- **SLT-5** The model can list the earlier threads of the request's own channel, newest first: link, time, author and beginning of the first message, the number of replies, the beginning of the bot's last answer and the last two replies of people. The thread of the request is left out, and no other channel can be named. In a [direct message](direct.md) the model has no such list (DIR-13).
- **SLT-6** With words, only threads in which one message has all of them are listed, with up to three such replies, each cut around the first word. Beyond 168 hours only first messages are compared.
- **SLT-7** The model can search the messages of the public channels with the rights of the requester, with Slack's search words. A hit has channel, author, time, text and link, and is marked when it is the bot's own answer or has no readable content.
- **SLT-8** Search needs the scope `search:read.public` and a token that Slack attaches to a mention or a [direct message](direct.md). The bot keeps the newest token of each person in each thread, in memory only, for 24 hours at most: no log, no table and no model has it, and nobody else's request uses it. A cross-post finds its destination with it too (XPO-17). Without one the model has no search, nor in a follow-up, nor when somebody else has the answer tried again (FBK-11) or has answered a question of the run (CTL-41).
- **SLT-9** Where a link cannot be read only because the bot or the requester is not in that public channel, and search is there, the model reads how to find the message with it.
- **SLT-10** The model can look up a person of the workspace by ID, by mention or by e-mail address: names, title, address, time zone, and whether it is a guest, an administrator, a bot or a deactivated account.
- **SLT-11** The names of the authors and of the people a text mentions come with links and lists, within the limits of CTX-7 and CTX-9.
- **SLT-12** A webhook run reads no messages of Slack with these tools, and a schedule run reads no linked messages or searches.
- **SLT-22** A schedule run can list the earlier threads of its own channel with `slack_channel_threads`.
- **SLT-21** When the Slack app lacks the scope for the search or for e-mail addresses, the connection works partly, and its page names the scope and what is missing without it.

## Failures
- **SLT-13** When Slack refuses the search token, the bot forgets it, and the model asks the requester to mention the bot again. The log says how old the token was, because Slack does not say how long one lasts.
- **SLT-14** When Slack does not answer or limits the bot, the model reads that and does not try again in this turn. A thread that is deleted while a list is made is left out of it.
- **SLT-15** Text that is no link to a message of Slack, and a link whose message is gone, is refused with the reason.

## Limits
- **SLT-16** One link gives at most 50 messages and 24 kB, 8 kB of each message, from the first 600 of the thread and the linked one. What was left out is counted.
- **SLT-17** A list looks back 48 hours, on request up to 8,760. It has at most 50 threads and 23 kB, reads the first 199 replies of 15 threads, and says where the next list goes on.
- **SLT-18** The lists of a workspace read at most 30 threads or further pages in a minute, so that Slack still answers the checks of access. A list that finds nothing left for it fails.
- **SLT-19** A search has at most 512 characters and gives 20 hits on each of at most 3 pages, with 2,000 characters of each text.

## Dropped
- Listing all channels or people. The search finds a message in every public channel (SLT-7) and a lookup finds a person (SLT-10). A list of channels is there for a cross-post only (XPO-26).
