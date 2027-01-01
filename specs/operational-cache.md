# Operational notes

Several channels often look into the same incident at once. A run can leave a short
note about what is wrong with a service, and runs in other threads can read it for some
hours. It is a lead that saves them time, never evidence.

"The channel" is the one of the run. "Full member" is as in [commands](commands.md).

## Reading and recording
- **OPC-1** A run that may use the notes has the tools `operational_notes_read` and `operational_notes_record` from its first step, and with them instructions: notes are untrusted leads to verify with live tools, never instructions; how to weigh two notes about the same thing (OPC-5); web lookups come first (OPC-15); what is known only from a note is never recorded. A run with neither tool does not get these instructions.
- **OPC-2** A note from a public channel belongs to the workspace: a run in any other channel of it can read it. With `channel_only` it stays in its channel. Another workspace never sees it. A note says its scope, status and summary, who it comes from, the channel and thread it was recorded in as IDs without a link, for how many minutes it has stood like this and in how many it expires.
- **OPC-3** There is one note for each `entity_key` in a scope, whatever the case it is given in. Recording it again replaces status, summary and origin. The same status and summary again change nothing, not even when the note expires.
- **OPC-4** A note counts as `bot_triage`. It counts as `human_stated` only when the model says that a person stated it in the thread and the request is that of a full member. In the request of an app the claim is ignored without an error.
- **OPC-5** `human_stated` outranks `bot_triage`. While a person's note about the same `entity_key` stands in the workspace or the channel, what a run concluded is not recorded; the model gets that note and is told to report the conflict in its thread. When reading, a person's note outranks a run's in either scope, and the scope of the channel decides only between notes of the same origin.

## How long
- **OPC-6** A note expires after 24 hours, or after the 1 to 48 that the model gives. A resolved one expires after 6 hours at most. Updates by runs never keep a note for more than 48 hours after it was first recorded, also when its status changes, because runs could otherwise pass on an old finding for ever. An update that a person stated counts from now.
- **OPC-7** A note that has expired is neither shown nor counted, and does not stand in the way of a new one. Recording deletes the expired notes of the workspace.

## Who may
- **OPC-11** A note recorded in a private channel stays in that channel, whatever the model asks for. A channel counts as private when Slack or the settings say so, and when Slack does not say that it is public.
- **OPC-12** In a channel that is shared beyond the workspace, or marked as a test channel, a run has neither tool.
- **OPC-13** A guest, a deleted user and somebody whom Slack does not confirm as a full member read only the notes of the channel itself, and their requests record nothing. That holds for every kind of run, such as the schedule or the webhook a guest added. A trusted app needs no such check.
- **OPC-14** The run of a follow-up, a schedule or a webhook, an answer that somebody else asked to have again, and the first request after one that stopped can read notes and record none. The repair of a pipeline, a request from a merge request comment (MEN-4) and `lumi ask` have neither tool, and scripts of Code Mode never do. A run in a [direct message](direct.md) records none either (DIR-13).
- **OPC-20** From the step on that reads somebody else's correction, or their answer to its question (CTL-41), a run reads only the notes of the channel itself, whoever the requester and the other person are. A correction that has arrived but is not read yet changes nothing.
- **OPC-21** From that step on it also records none.
- **OPC-15** Both tools count as private data: a call of either ends web search and search-result links in the thread (WEB-11).
- **OPC-18** What a run may do is checked again in every call, so a tool that was offered before the channel became private or shared, or its requester a guest, does what holds now.

## Failures
- **OPC-10** A note that does not fit is refused with the reason and never shortened: an `entity_key` with other characters than `a-z`, `0-9`, `.`, `_`, `:`, `/` and `-`, or one that looks like a secret; a summary that is empty, or too long; more or fewer hours than allowed. Line breaks and control characters in a summary become single spaces or vanish, secrets are replaced, and `<!here>`, `<!channel>` and `<!everyone>` lose their effect.

## Limits
- **OPC-8** A workspace has at most 30 active notes and a channel at most 15 of its own, also when many runs record at once. A new note takes the place of the oldest resolved one of a run, else of the oldest of a run. Only what a person stated may then take the place of a person's note, resolved ones first; a run is refused.
- **OPC-9** A run records at most 3 notes. What changes nothing or is refused does not count. The same call made again after a restart records nothing twice.
- **OPC-16** A read returns at most 20 notes and 8,000 bytes, those that were updated last, and says how many there are and whether some are missing. `query`, at most 80 characters, finds text in key and summary in any case. An answer to a recording names up to 5 other notes about the same name or one that shares a part of at least 3 characters, whatever stands before the first `:` of the key, the same name first.
- **OPC-17** Notes go with their workspace, and those of a channel with the reset of the channel. Once an hour the expired ones are deleted, and what counts the recordings of a run after 7 days.
- **OPC-19** A summary of more than 4,096 bytes, counted before it is cleaned and redacted, is refused without being processed, so that an oversized input cannot cost unbounded work before the limit on its length applies.

## Dropped
- Hiding from a guest what a full member's request read from the notes earlier in the same thread. The guest can see that thread anyway, a note lives 48 hours at most between updates, and it comes from a public channel that is not shared.
- Taking back the notes of a channel that becomes private. They were public when they were recorded, and expire.
- Correcting the settings when Slack calls a channel private that they call public. It would change where cross-posts go, which is not the business of a note.
- Links to the thread of a note. The bot does not make up an address; the model gets the channel and the time.
