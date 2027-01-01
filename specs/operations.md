# Operations

What an operator can rely on when the bot starts, runs, fails, stops and moves,
and `lumi ask`, which answers one question on the terminal. How to do it stands in
[docs/operations.md](../docs/operations.md).

## Start
- **OPS-1** A server whose settings are missing or wrong does not start. One message names every wrong setting, or the entry in it, and what it has to be, and never shows the value of a secret. Spaces and line ends around a value do not count.
- **OPS-2** `lumi check` checks the same settings and needs neither the database nor the network. So a wrong setting is found before the running server is stopped.
- **OPS-3** The server does not start on a database that does not answer or lacks a migration, and says what to do. On a database that a newer version has migrated it starts and names in the log what it does not know, so the version before can be rolled back to.
- **OPS-4** When `ENCRYPTION_KEY` opens none of the stored credentials, the server does not start: it is another key. When it opens only some of them, it starts, and the settings say which connections need their credential again (SET-26).
- **OPS-5** `lumi migrate` does everything or nothing. It waits at most 10 seconds for a table somebody else is using, so a busy database fails it and nobody waits behind it. It can run again, and twice at the same moment: what was done is not done again.
- **OPS-25** A new server beside the one that works says that it is ready only after it has found nothing that keeps it from working: settings, database, migrations, the key, the way to its sandboxes. So a rolling deploy of one that cannot work leaves the one before at work.
- **OPS-26** When a server is gone without a word, because its machine or its network failed, the database gives up its connections within about a minute. Then a second server takes over.

## State
- **OPS-6** `GET /livez` answers as long as the process does. `GET /readyz` says whether the database answers and stores, whether this is the process that works, and whether Slack is connected; its status is 503 when the database does not answer, and while a run waits because it does not store (RUN-23). `GET /healthz` says only whether the database answers, with 503 when it does not, so a run that waits takes the settings pages from nobody. None of them needs an account or HTTPS.
- **OPS-32** `GET /readyz` also answers 503 once the process has been without a connection to Slack for more than three minutes in a row: its app token is wrong, Slack is away, or another process works and does not end. So a monitor that looks only at the status notices a bot that hears nobody. A start, a deploy and a new connection take less. A server without `SLACK_APP_TOKEN` is not meant to hear anybody and stays ready.
- **OPS-7** When a request ends, whatever ended it, the log has one line `request finished`: run, channel, thread, person, what started it, outcome, model, effort, steps, tool calls and how many failed, tokens, price, and the seconds it worked and took.
- **OPS-27** Before that the log has a line for each step, with the model, its tokens and its time, and one for each call of a tool, with its size, its time and whether it failed. All of them name the run. So whoever finds the run of a thread in Slack sees what it did, how long each part took and what it used.
- **OPS-33** With Claude the line of a step also has `tools_hash`, `system_hash` and `messages_hash`, short marks of the declared tools, of the instructions and of the whole conversation with model and effort as Claude reads them, and `tool_choice`. They are those of the request that was accepted. A mark is the same as long as its part is, and another one after any change.
- **OPS-34** From the second step on the line has `prefix_same`: whether the request began with everything the request of the step before held, tools, instructions, `tool_choice` and messages. So a step that read nothing from the cache shows whether the bot changed something or the provider lost it. After a restart in the middle of a request the next step has nothing to compare with and lacks it.
- **OPS-36** When another model goes on with a request, its first step lacks `prefix_same` too, because each model has a cache of its own.
- **OPS-37** The first step after a pause lacks `prefix_same` as well. A request pauses while it waits for the answer of a person, or until Slack says who may use the bot. After such a wait the cache has often expired anyway.
- **OPS-35** Nobody can check a guess against the marks: they are made with a key that each process draws at its start and tells nobody. So they can be compared only within one life of the process.
- **OPS-8** The log is JSON, one object a line. It holds IDs, names, numbers and the errors of services, with credentials taken out. What people, models and tools wrote is never in it, except the reason for posting nothing (OPS-38).
- **OPS-38** When a run ends because it had nothing to say, the log has a line `nothing posted` with the run and the reason the model gave, with credentials taken out and at most 500 characters long. It also says when the model gave none or only ended with an empty answer. The reason is never posted, and a missing one does not turn silence into a post.
- **OPS-28** When `lumi serve` or `lumi egress` does not start, or ends without having been told to, the log says why in one line at level ERROR, so an alert on errors sees it. The other commands write their reason as text, for whoever typed them.

## While it runs
- **OPS-9** A bug that crashes the work on a request ends that request: its thread says that something went wrong and offers to try again, or below the message of an app to mention the bot (REP-17). For a webhook nothing is posted (HOK-13), and for a run in its second try (REP-47) the answer in hand is posted instead (REP-65). Every other request goes on, and the log has the place in the code.
- **OPS-10** A bug that crashes the handling of a message, a click or a form is treated like any other failure of it: the bot tries again, then gives up and tells the person.
- **OPS-11** Work in the background that crashes, such as the check of connections, starts again a minute later.
- **OPS-12** When the work on the same request breaks off three times in a row, the request is ended as in OPS-9 (posting the answer in hand during a second try, REP-65). It breaks off when the whole process dies, so one that needs too much memory cannot stop the bot for everybody. It also breaks off with an error nobody foresaw, such as a stored message that this version cannot read; two seconds later it goes on from its last step, and an outage of the database counts once at most. A step that was stored, and an end that is no death (OPS-30), start the count again.
- **OPS-31** All requests to a host, such as Slack, a model or a service, can share one HTTP/2 connection. When it dies without a word, because something on the way failed, it is given up within 30 seconds, and the next request opens a new one.
- **OPS-29** Only the requests the process worked on when it died are counted. One that waited for its turn or for a request before it is not.
- **OPS-30** An end that the process chose itself is no death: a stop, and the end after it lost its connection to the database. When the database is away, the process waits up to two minutes for it to record that, but after a stop only a moment. Only when the database is away for longer, or does not answer at all (RUN-21), it counts.

## Stop
- **OPS-13** On SIGTERM the server takes nothing new, finishes the change a tool has begun, and ends. Everything else goes on after the start: requests, answers, messages that came in between. So a stop takes a moment, or as long as that change, which is two minutes at most.

## What is deleted
- **OPS-14** Handled events of Slack are deleted after 7 days. Slack repeats an event for an hour at most.
- **OPS-15** What a conversation holds for the model (messages, files, results of tools, which links people sent, which files it may read in parts, what a reviewer found in a change) is deleted 90 days after its last request; a question of the bot that nobody answered in that time is given up. A later request in that thread reads the thread again, as after `!restart`. Who asked, when, the request with its corrections, the bot's questions, the answer and its votes stay, and so do the settings of the thread, its confirmed plan and its merge requests. A conversation in a [direct message](direct.md) is deleted entirely after that time (DIR-30).

## Backup
- **OPS-16** A copy of the database is a complete backup, also when it is taken while the server works. Credentials in it are encrypted; the key is not in it.
- **OPS-17** A server that starts on a restored copy continues nothing that was open in it, because it may have been finished after the backup: no answer is posted twice and no write repeated. The log names each thread. Schedules and follow-ups that are due already are skipped. A merge request is followed again from the next publication on (WCH-1), and a comment on GitLab that waited for its reply gets none. New requests in these threads work as always. When the operator says that the copy was made of a stopped server, the open work goes on in it.

## `lumi ask`
- **OPS-18** `lumi ask` runs one question as the bot would run it, within the same limits (RUN-16), and prints the answer with its trace as Markdown: the instructions, the tools, every step, each tool call with its input, result and time, and tokens, price and seconds. `-json` prints the same as JSON. It takes a channel, not [direct messages](direct.md) (DIR-25).
- **OPS-19** With `-channel` it runs with the settings, notes and connections of that channel, without it with the standard instructions, the default model and no connection. A link to a message is read when the bot is in that channel, and a web page behind a link in the question where the channel has **Web fetch**. `-model` and `-effort` take the place of what is set.
- **OPS-20** It posts nothing to Slack and offers the model no tool that changes something, and none that needs the thread of a request: the search of Slack and the list of the channel's threads. A question of the model ends it and is printed.
- **OPS-21** It works beside a running server, which never sees its request. Afterwards nothing of it is left in the database but its rows in the ledger, where its purpose is `ask` and no thread is named, and the count of its calls of MCP servers (MCP-31).
- **OPS-22** When there is no answer, it prints the reason and ends with status 1, also when a [budget](budgets.md) is used up.

## Files for the operator
- **OPS-23** The files in `deploy/` name only settings the program knows, every setting it needs, and a sandbox template it accepts.
- **OPS-24** The server works with a role that can only read and write rows, so an operator can keep the owner of the tables for `lumi migrate`.

## Dropped
- Draining the work before a deploy. Every step is stored, so a deploy is a restart (D3).
- A database role of its own for the server, required. An operator can give `lumi migrate` the owner and the server a role that only reads and writes rows; [operations](../docs/operations.md#postgresql) says how.
- A chat in the browser. Whoever wants to try a prompt or a setting without a post in Slack runs `lumi ask` with the channel (OPS-19), and gets the whole trace with the answer. It answers one question; a talk over several messages, with files, is tried in a test channel, which is in no figure (SET-27).
- A dashboard with the timing, the steps, the tokens and the outcome of a run, and a database of traces and metrics behind it (D55). The log has them for every run, found by its thread (OPS-7, OPS-27), and [Analytics](analytics.md) adds them up. A dashboard needs a store and care of its own.
- A scan of the images that only reports. The gate checks the program and its libraries for known vulnerabilities, and that does stop.
- Backups of the settings alone. Settings and conversations are in one database.
- Comparing every row and right of a database after it was restored. PostgreSQL checks what it restores, and a server without its tables does not start (OPS-3).
- Keeping conversations for ever. What is older than 90 days costs space and holds private data nobody uses.
