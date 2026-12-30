# Remote MCP servers

An administrator connects a server that speaks the Model Context Protocol, decides
which of its tools the bot may use and in which channels, or leaves the channels to
their members. The bot only reads. The
server is somebody else's: what it says about its tools, and what they return, is
data from outside.

## Adding a server
- **MCP-1** A server is a connection with a label, a slug the model uses for it, an address and one way to sign in: a bearer token, or a token URL with client ID and client secret. The slug is unique in the workspace. The slug and the way to sign in stay as they were added.
- **MCP-2** The address is public HTTPS on port 443, without a login, query or fragment. The token URL has the same host as the address, because the secret goes there. Every connection is checked again when it is made (EGR-14), and redirects are not followed.
- **MCP-3** A new address needs the token or the secret again, and so does a new token URL or client ID: a stored secret never goes to another place or for another client. A new address also clears the permissions, the texts and the list of tools.
- **MCP-4** The page of a server says whether it works, and otherwise which check failed: name, address, TLS, signing in, start of the session or list of tools.
- **MCP-5** A server that worked before and does not answer now stays in use. Its next call says what is wrong. Only a clear refusal counts as not working: of the sign-in, of the address, or a protocol the bot does not speak.

## Signing in with client credentials
- **MCP-6** The bot gets the access token from the token URL (RFC 6749, section 4.4, with HTTP Basic and no scope) and keeps it in memory only. Punctuation such as `!` and `*` in the client ID or the secret is sent as it is, because some servers do not decode it.
- **MCP-7** After half of its lifetime the next request renews it in the background. Shortly before the end, a tenth of the lifetime and at most 30 seconds, requests wait for the new one. A renewal that fails changes nothing while the token is valid.
- **MCP-8** When the server refuses a token with 401, the bot drops it. A list of tools is asked for again with a new one. A call is not repeated, the next one uses the new token.
- **MCP-9** The bot asks for a token at most once in 15 seconds, or later when the server says so in `Retry-After`, up to an hour.
- **MCP-10** The page says that the sign-in failed when the token URL answers 400 or 401, and that it gave no token after anything else: another status, no answer within 10 seconds, more than 16 KB, no `expires_in`, another type than `Bearer`, a token shorter than 16 characters.
- **MCP-11** Neither the secret nor any token appears in what a tool returns, in the log or on a page (TOL-13).

## Which tools a server may offer
- **MCP-12** A new server starts with **Custom** and nothing selected: an administrator picks the tools. **Auto** offers every tool the server marks as read-only, also later ones, except those an administrator unchecked.
- **MCP-13** Never offered, in both modes: a tool the server marks as destructive or as not read-only, one that only runs as a task, one whose name is listed twice or has other characters than letters, digits, `.`, `_` and `-`, and one whose input is not an object schema or larger than 16 KB. The page shows the reason.
- **MCP-14** A verb such as `execute`, `run` or `delete` anywhere in the name blocks a tool whatever the server says. **Custom** can still select it, for a server that refuses writes itself; the record of the change names such tools. **Auto** never offers them.
- **MCP-15** A selection in **Custom** holds for the inputs and outputs the administrator saw. When the server changes them, the tool is no longer offered until somebody selects it again.
- **MCP-16** The page and the overview show tools that are new since the last save, selected ones that changed and selected ones that are gone. The first list of a server is no news. A save takes note of the tools that were on the page, not of one that came meanwhile.
- **MCP-17** A save is refused when a tool on the page changed or went away meanwhile, or when somebody selected or withdrew a tool or changed between **Auto** and **Custom**. So nobody allows what they have not seen or undoes a colleague's choice unseen.
- **MCP-18** Permissions apply to every channel of the server and count from the next call, also in a running request.

## Using them
- **MCP-19** The model has two tools for all servers of a channel together. `mcp_describe_tools` lists servers and tool names and gives the inputs of one tool. `mcp_call` runs one. Neither shows a description of the server, also not inside the inputs, because the server could steer the model with it. Of the inputs only the known words of JSON Schema stay.
- **MCP-20** Under **When to use** an administrator writes one sentence per tool. The model reads with every request which servers the channel has, by slug and label, with the administrator's note on each and these sentences. A tool without one is only found with `mcp_describe_tools`. A server without a tool it may offer is named as such.
- **MCP-50** The note on a server can hold a whole guide to it: at most 8,000 characters, with their line breaks. A longer one is refused with the limit and never cut, and the page keeps what was typed.
- **MCP-51** Every request that can use the server carries its note in full, however long the notes and sentences of all servers are together. A request in a channel without the server carries nothing of it.
- **MCP-52** A note of several lines stands between two marks, and the first names its server. Nothing in the note can end it.
- **MCP-46** The model also reads which other MCP servers the workspace has that are off in this channel, also when the channel has none at all: each by its label, with who can add it, a full member of the channel (MCP-43) or an administrator. When a request names or clearly means one, it can so say that the server exists, is off here and who can add it. The label is all it learns, and it can call none of their tools. In a [direct message](direct.md) it reads none of this (DIR-15).
- **MCP-47** That list names only servers that would work: none that is turned off, has a problem or has no tool it may offer. `!help` names those with a problem or without a tool too, because it tells what can be added (CMD-45).
- **MCP-48** The list is not offered where people from outside read along: in a channel that is shared beyond the workspace, also when it became shared during the request, and in requests from a comment on a merge request and repairs of a pipeline. An answer that was written before the channel became shared is not checked again: it is posted once an administrator has confirmed the channel (ACC-11), and may name a server. Schedules and webhooks do not get the list either, because nobody asked. A follow-up does, because people read it in their thread.
- **MCP-21** A sentence stays when its tool is not offered any more, marked as such on the page, but the model does not get it.
- **MCP-22** What the bot shows of a server comes from its last list, which is read when somebody saves or checks the connection and every 5 minutes. Listing and describing tools, a script or a restart does not ask the server.
- **MCP-23** A script can call the tools too, except those that can run a query: one selected in spite of its name and one with an argument `confirmed`.

## Expensive calls
- **MCP-24** The argument `confirmed` is a person's word. A call of the model that has it, in capitals or not, is refused, whatever the tool's inputs say. The model does not see it among them, and a tool that requires it, or lists it in another spelling, is never offered.
- **MCP-25** When a tool selected in **Custom** with a boolean `confirmed` answers `{"error": "confirmation_required"}`, the requester gets a card with server, tool, the server's figures as an estimate and every argument, and the buttons **Run** and **Cancel**. The texts stand there exactly as they would be sent; characters nobody sees are written out.
- **MCP-26** Only the requester's click on **Run** runs the call, once and exactly as shown. A typed answer, also `Run`, declines it like **Cancel**. A reply to somebody else is no answer (REP-6).
- **MCP-27** Before the call is sent, access, the assignment, the connection, the permissions and the tool are checked again. When something changed since the card, nothing is sent and the requester learns why.
- **MCP-28** Nobody is asked in a script, in **Auto**, in a request of another bot, in an answer that somebody else had tried again (FBK-11) and in a run nobody asked for. The model reads the server's answer, and the call does not run.
- **MCP-29** When the bot stops, the connection breaks or the server answers with an HTTP error after an approved call was sent, its end is unknown. The requester learns that, and the call is never repeated by itself. Only 401, 403, 404, 413 and 429 say that it was not run.

## Daily limits
- **MCP-30** An administrator limits how often a tool is called per day (UTC): for the workspace on the page of the server, for one channel on its Tools page. A call has to be under both. `0` blocks the tool, no number means no limit. It counts from the next call on, with the calls made earlier that day. All [direct messages](direct.md) count as one channel, whose limit is on their page (DIR-19).
- **MCP-31** Every call that is sent counts, also one that fails and one of a script. One the bot refuses itself does not, and neither does an answer that only asks for a confirmation. Two calls at the same moment cannot share the last free one. A call that cannot be counted is not sent.
- **MCP-32** At the limit the call is not sent. The model learns whose limit it was, the channel's or that of direct messages (DIR-19) first, and that it ends at midnight UTC, or that an administrator blocked the tool.
- **MCP-33** The page shows the limits and the calls of today. Resetting a channel removes its limits, but its calls still count for the workspace. Taking a server out of a channel keeps them.

## Channels
- **MCP-34** A channel can use several servers, at most 16. Only an administrator gives them to a channel or takes them away, except those opened to the members of a channel (MCP-43). Members see the others on the page of the channel, and no save of theirs touches them.
- **MCP-35** A new channel gets a server only if **Give to new channels** is on for it. It is off for a new server. A channel that is shared beyond the workspace gets none this way. At most 16 servers can have it on, so a new channel gets all of them (MCP-34); the next one is refused.
- **MCP-43** With **Channel members can add this server** on, the members of a channel give the server to it and take it away again, on its Tools page. The record names who did. The switch is off for every server until an administrator turns it on. It changes neither the permissions nor the channels that have the server, also when it is turned off again.
- **MCP-44** Whoever does that is a member of the channel (UIX-44) and no guest of the Slack workspace. Nobody else changes anything, and neither does anybody while Slack does not say who they are (UIX-51). The page gives the reason. In a shared channel see UIX-42.
- **MCP-45** What a member may change is read when they save, not from the page. When somebody changed the servers of the channel since the page was shown, or opened or closed one, the save changes nothing and the page shows what holds now. So a server that was opened meanwhile is not taken away because its box was locked, also when the person saves again after Slack did not answer.
- **MCP-36** Everything else about a server is an administrator's: adding, changing, permissions, texts, limits, checking, deleting and both switches. Members read it.

## API
- **MCP-37** A script manages servers, their permissions, sentences and limits and the servers of a channel with the addresses and names in [operations](../docs/operations.md#api). A change of a server names the `configRevision` it was made on, one of the servers of a channel its `fingerprint`, and is refused with 409 when that is no longer so. The revision changes with everything but the sentences, **Give to new channels** and **Channel members can add this server** (`membersCanAssign`). A change counts as a whole or not at all.

## Failures
- **MCP-38** A failed call tells the model what happened: signing in, refusal, too many requests, no answer in time, too large, or the tool's own error.
- **MCP-39** When one server of a channel does not work, the model is told which one, and the others go on.

## Limits
- **MCP-40** A call takes 20 seconds, an approved one 50. A server lists at most 1,000 tools. A sentence has 300 characters, and the list of them in a request 6,000, not counting the notes: past that the last sentences are left out, never a server or a note.
- **MCP-49** The list of servers that are off has at most 2,000 characters. Past that it names whole lines only and says how many more there are.
- **MCP-41** A card holds 8,000 characters. A longer call is refused, never cut, and the model is asked for a shorter query. A call with something in it that looks like a credential gets no card either.
- **MCP-42** The numbers of calls are kept for 30 days. Whether a call was approved is in the log, with server, tool and requester but without arguments.

## Dropped
- A switch for all remote servers of the deployment. Nothing happens until an administrator adds a server and allows some of its tools. **Turn off** on the page of a server stops it from the next call on, in every channel, and keeps its permissions and channels. A workspace has a handful of servers, so stopping all of them is as many clicks.
- Checking arguments and results against the server's schema in the bot. The server checks its arguments and its error reaches the model; the schema would only tell the model twice.
- The two switches of a server in the form that adds it. They are on the page that follows, and until an administrator has chosen tools there, the server offers none to anybody.
- How many tools a server offers, in the list of connections. Its page lists them, and the list says when one does not work.
- Looking for changes every minute. It is every 5 minutes, like for all connections, and at once with **Check now**.
- Signing in as a person in the browser. Everybody in a channel uses the same server, so its account belongs to the channel and is one whose access an administrator chose.
