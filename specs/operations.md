# Operations

What an operator can rely on when the bot starts, runs, fails, stops and moves,
and `lumi ask`, which answers one question on the terminal. How to do it stands in
[docs/operations.md](../docs/operations.md).

## Start
- **OPS-1** A server whose settings are missing or wrong does not start. One message names every wrong setting and what it has to be, and never shows the value of a secret. Spaces and line ends around a value do not count.
- **OPS-2** `lumi check` checks the same settings and needs neither the database nor the network. So a wrong setting is found before the old version is stopped.
- **OPS-3** The server does not start on a database that does not answer or lacks a migration, and says what to do. On a database that a newer version has migrated it starts and names in the log what it does not know, so the version before can be rolled back to.
- **OPS-4** When `ENCRYPTION_KEY` opens none of the stored credentials, the server does not start: it is another key. When it opens only some of them, it starts, and the settings say which connections need their credential again (SET-26).
- **OPS-5** `lumi migrate` does everything or nothing. It waits at most 10 seconds for a table somebody else is using, so a busy database fails it and nobody waits behind it. It can run again, and twice at the same moment: what was done is not done again.
- **OPS-25** A new server beside the one that works says that it is ready only after it has found nothing that keeps it from working: settings, database, migrations, the key, the way to its sandboxes. So a rolling deploy of one that cannot work leaves the one before at work.
- **OPS-26** When a server is gone without a word, because its machine or its network failed, the database gives up its connections within about a minute. Then a second server takes over.

## State
- **OPS-6** `GET /livez` answers as long as the process does. `GET /readyz` says whether the database answers, whether this is the process that works, and whether Slack is connected; its status is 503 when the database does not answer. `GET /healthz` has the same status and no details (UIX-37).
- **OPS-7** When a request ends, whatever ended it, the log has one line `request finished`: run, channel, thread, person, what started it, outcome, model, effort, steps, tool calls and how many failed, tokens, price, and the seconds it worked and took.
- **OPS-27** Before that the log has a line for each step, with the model, its tokens and its time, and one for each call of a tool, with its size, its time and whether it failed. All of them name the run. So whoever finds the run of a thread in Slack sees what it did, how long each part took and what it used.
- **OPS-8** The log is JSON, one object a line. It holds IDs, names, numbers and the errors of services, with credentials taken out. What people, models and tools wrote is never in it.

## While it runs
- **OPS-9** A bug that crashes the work on a request ends that request: its thread says that something went wrong and offers to try again. For a webhook (HOK-13) and for the new message of an app (REP-17) nothing is posted. Every other request goes on, and the log has the place in the code.
- **OPS-10** A bug that crashes the handling of a message, a click or a form is treated like any other failure of it: the bot tries again, then gives up and tells the person.
- **OPS-11** Work in the background that crashes, such as the check of connections, starts again a minute later.
- **OPS-12** When the whole process dies three times in a row while it works on the same request, the request is ended as in OPS-9 at the next start. So one that needs too much memory cannot stop the bot for everybody. A step that was stored, and a stop that went well, start the count again.

## Stop
- **OPS-13** On SIGTERM the server takes nothing new, finishes the change a tool has begun, and ends. Everything else goes on after the start: requests, answers, messages that came in between. So a stop takes a moment, or as long as that change, which is two minutes at most.

## What is deleted
- **OPS-14** Handled events of Slack are deleted after 7 days. Slack repeats an event for an hour at most.
- **OPS-15** What a conversation holds for the model (messages, files, results of tools, which links people sent) is deleted 90 days after its last request; a question of the bot that nobody answered in that time is given up. A later request in that thread reads the thread again, as after `!restart`. Who asked, when, the request with its corrections, the bot's questions, the answer and its votes stay, and so do the settings of the thread, its confirmed plan and its merge requests.

## Backup
- **OPS-16** A copy of the database is a complete backup, also when it is taken while the server works. Credentials in it are encrypted; the key is not in it.
- **OPS-17** A server that starts on a restored copy continues nothing that was open in it, because it may have been finished after the backup: no answer is posted twice and no write repeated. The log names each thread. Schedules and follow-ups that are due already are skipped. New requests in these threads work as always. When the operator says that the copy was made of a stopped server, the open work goes on in it.

## `lumi ask`
- **OPS-18** `lumi ask` runs one question as the bot would run it and prints the answer with its trace as Markdown: the instructions, the tools, every step, each tool call with its input, result and time, and tokens, price and seconds. `-json` prints the same as JSON.
- **OPS-19** With `-channel` it runs with the settings, notes and connections of that channel, without it with the standard instructions, the default model and no connection. A link to a message is read when the bot is in that channel, and a web page behind a link in the question where the channel has **Web fetch**. `-model` and `-effort` take the place of what is set.
- **OPS-20** It posts nothing to Slack and offers the model no tool that changes something, and none that needs the thread of a request: the search of Slack and the list of the channel's threads. A question of the model ends it and is printed.
- **OPS-21** It works beside a running server, which never sees its request. Afterwards nothing of it is left in the database but its rows in the ledger, where its purpose is `ask` and no thread is named, and the count of its calls of MCP servers (MCP-31).
- **OPS-22** When there is no answer, it prints the reason and ends with status 1, also when a [budget](budgets.md) is used up.

## Files for the operator
- **OPS-23** The files in `deploy/` name only settings the program knows, every setting it needs, and a sandbox template it accepts.
- **OPS-24** The server works with a role that can only read and write rows, so an operator can keep the owner of the tables for `lumi migrate`.

## Dropped
- Fence, drain and lease before a deploy, with their endpoints and the limits on what survives it. Every step is stored, so a deploy is a restart (D3).
- `native-provision` and `native-upgrade`, the seal of the schema and the refusal of a database that already exists. `lumi migrate` does both, as often as it is called.
- Waiting 90 seconds for the migrations. They run before the server in the same pod or stack, so there is nothing to wait for.
- A database role of its own for the server, required. An operator can still give `lumi migrate` the owner and the server a role that only reads and writes rows; the document says how.
- The database reached through a socket, `NATIVE_PG_HOST` and its six companions. `DATABASE_URL` says all of it, TLS and the certificate included.
- The chat of Mastra Studio in the browser. Whoever wants to try a prompt or a setting without a post in Slack runs `lumi ask` with the channel (OPS-19), and gets the whole trace with the answer. It answers one question; a talk over several messages, with files, is tried in a test channel, which is in no figure (SET-27).
- The dashboard of Mastra Studio with the timing, the steps, the tokens and the outcome of a run, also of one in Slack. The log has them for every run, found by its thread (OPS-7, OPS-27), and [Analytics](analytics.md) adds them up. A dashboard needs a store and care of its own, and only developers opened it.
- Traces and metrics in a database of their own (`NATIVE_OBSERVABILITY_*`). They were read in Studio only.
- `config-check` for eight roles. There is one server (OPS-2), and the proxy checks itself (EGR-18).
- `sandbox-check`, a test of the cluster with a report. The first sandbox does the same, and its failure names the reason (SBX-33); the operator's document says what to try.
- `gitlab-probe`. The check of a connection says whether GitLab takes its token (SVC), and the first clone says it of the project.
- The switches of the rollout: `CODING_MODE`, `FOLLOWUPS`, `WEBHOOKS` and the rest (D6).
- Images for each role and the promotion record `main-pair`. There are two images, built from one commit and published together with the same tag, after both were tried: the server as a Compose stack, the sandbox under gVisor.
- A scan of the images that wrote a table into the log of the workflow and never stopped one. The gate checks the program and its libraries for known vulnerabilities, and that does stop.
- Backups of the settings alone, with their own script and rotation. Settings and conversations are in one database.
- Comparing every row and right of a database after it was restored. PostgreSQL checks what it restores, and a server without its tables does not start (OPS-3).
- Keeping conversations for ever. The model read the last 40 messages only; what is older than 90 days costs space and holds private data nobody uses.
