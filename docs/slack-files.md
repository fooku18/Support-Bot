# Slack inputs and long answers

Attach UTF-8 text (any `text/*` type, such as plain text, CSV, TSV or
Markdown, and JSON, XML or YAML), PDF, PNG, JPEG, WebP, or an MP4, QuickTime or
WebM video to the request, or to an earlier message of its thread
([thread context](slack-tool.md#thread-context)).
Uploaded files and Slack snippets both work. A leading byte order mark is
dropped. The app checks the source, uploader, exact bytes and current channel
access before use. The [runtime guide](native-answer.md#attachments) describes
the supported formats. The original input bytes and provenance remain pinned.

The model never sees a video. Gemini, through the page reader of `web_fetch`
(`NATIVE_WEB_FETCH_*`), watches it once when the run acquires it and writes a
description of at most 12,000 characters: the steps with timestamps, visible
text quoted verbatim, and errors. The model gets that description as untrusted text with the file's name, type and
poster, on every model route, and the thread's memory keeps it for follow-ups.

No request is refused because of its files. A file the model cannot get, for
example audio, an external file such as a Drive link, an empty or
unreadable file (not UTF-8, an image whose bytes are not the image type, or a
PDF that does not parse), an encrypted PDF, a PDF on a model route without PDF
input (`openai`), a video when the page reader is not configured, fails,
times out after 90 seconds or describes nothing ("video could not be
described"), or one past the limits below, is skipped. The model gets the
name, type, size and reason of each skipped file and says so when it matters.
The agent logs one `request input skipped` line per skipped file of the
request, with the type, size and reason but not the name.

### Threads with an old file record

Runs before 10 December kept a file record that does not say which files of
the thread the model saw. A thread with such a record takes no new run and
shows no earlier result. A request that mentions the bot there, or a button
such as **Create MR**, gets the private notice "I can’t continue in this
thread, because it has files from before 10 December. Ask again in a new
thread and link this one." No request is stored and no model is called. A
reply without a mention stays unanswered, a scheduled follow-up ends without a
message, and an automatic pipeline fix ends its watch with the usual message.
A mention on a merge request of the thread still runs: it reads no Slack file
and answers on GitLab.

## Limits

One set of limits applies to the request's files and the thread's files
alike. The request's files go first, then the thread's: the first message's,
then the newest.

| Limit                         | Value                                            | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Attachment tokens per request | a third of the model's context (`contextTokens`) | The context window runs out first. The context budget also reserves the tool schemas, output and rules and keeps the current request whole, so a larger share would make the request not fit. Counted over the files this request adds: text at 3 characters per token, an image at 1,600 tokens, a PDF page at 3,000, a video's description at 3 characters per token (4,000 tokens, the longest description, until it is described). Earlier files leave the prompt with their turns when the context budget drops history. |
| Bytes per task                | 20 MB                                            | A model request may have 32 MiB and base64 adds a third. The adapter downloads every file of the task again on each input check, about once a minute during a run and on delivery and result reads. Counted over every file the task holds, across conversation restarts and model changes.                                                                                                                                                                                                                                   |
| Files per task                | 20                                               | The model request takes 20 images, and each input check makes several Slack calls per file. Counted like the bytes.                                                                                                                                                                                                                                                                                                                                                                                                           |
| One image                     | 3.5 MB                                           | The provider takes 5 MB per image; 3.5 MB keeps its base64 form under that.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| One video                     | 15 MB                                            | The reader gets the video inline, and base64 adds a third, so its request stays at about 20 MB. A video takes most of the task's 20 MB, which the adapter downloads again on each input check.                                                                                                                                                                                                                                                                                                                                |
| One PDF                       | no own cap                                       | The tokens and bytes bound it: about 13 pages fit at 120k context. It counts as one page until it is downloaded; then its pages take the tokens left, and those of files after it in the order above, which are then skipped; if they still do not fit, the PDF is skipped with "too many pages for one request". A PDF of more than 100 pages, the provider's limit, is skipped with "more than 100 pages".                                                                                                                  |

A text file has no cap of its own: the token and byte limits bound it. A file
over the token limit is skipped with "attachment limit for one request
reached". Once the task holds 20 files or
20 MB, a new file is skipped with "attachment limit reached; start a new
thread to include it". The limits are code constants in
`apps/agent/src/domain/files/native-inputs.ts` and
`apps/agent/src/domain/files/thread-inputs.ts`, not settings.

## Long answers

Slack shows at most 12,000 characters in the markdown block of one message.
A longer answer is delivered in two parts in the same thread:

1. The full answer as the file `answer.md`.
2. A reply that says the full answer is attached above, followed by a preview
   of about 3,000 characters. The preview ends at a paragraph or line, never
   inside a code block.

The reply's message metadata (`result_files`) names the file and its SHA-256,
which equals the retained answer's hash. A follow-up in the thread still knows
the whole earlier answer: the agent's thread memory holds the full text, not
the preview.

The upload checks a private workspace channel and current delivery authority
before each Slack call, then the exact thread share. If
authority is refused, nothing more is sent. If the upload fails or its outcome
is unknown, the file is not retried. The reply is still posted and says that
the file could not be attached. A follow-up can ask for the rest. Inspection
records the file ID, or `unattached`.

The stub scenarios [`files.json`](../tests/live/scenarios/stub/files.json)
and [`long-reply.json`](../tests/live/scenarios/stub/long-reply.json) cover
inputs and long answers. See [testing](testing.md#scenarios-and-suites).

## Tables

The first Markdown pipe table that fits appears as a native Slack table. It can contain up to 100 rows including the header, 20 columns and 10,000 cell characters. Links, bold text, inline code and line breaks render inside cells. Code fences preserve table examples.

Notifications, oversized tables and subsequent tables use a list with the column names followed by the rows when that list is shorter than the source. Otherwise they keep the original table lines.

## Charts

An answer can show up to two charts as Slack's native
[data visualization block](https://docs.slack.dev/reference/block-kit/blocks/data-visualization-block):
line, bar, area or pie. The model writes each chart as a fenced code block
with the language `chart` holding one JSON object:

````markdown
```chart
{"type":"line","title":"PDP requests per hour (M)","categories":["00","01"],
 "series":[{"name":"Today","values":[3.6,3.8]}],"x_label":"Hour (UTC)","y_label":"Requests (M)"}
```
````

The adapter replaces each fence with the block
at the same place, between the answer's Markdown blocks. The notification
text names the chart instead. The format, the limits and the instruction
paragraph come from one module, `apps/agent/src/domain/delivery/slack-charts.ts`,
which the adapter imports. Slack's limits apply: title 50 characters,
category and series names 20, axis labels 50, 1 to 20 categories, 1 to 12
series with one finite number per category, and a pie has one series of
positive values. A fence that breaks a limit, and every chart after the
second, is replaced with the note "Chart not shown". When Slack rejects the
blocks (`invalid_blocks`, so nothing was posted), the reply is posted once
more with that note in place of charts and the text fallback in place of the table. The footer stays attached.

The chart stays part of the answer text, so thread memory, the answer hash
and the long-answer file keep the fence. Thread context and a later fresh
session read a posted chart, this app's or another's, as `[Chart: <title>]`.
A chart past the preview of a long answer is only in `answer.md`.
