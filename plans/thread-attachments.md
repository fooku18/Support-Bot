# Attachments from the whole thread

Status: Done

## Summary

A mention in a thread gave the model the text of the earlier messages, but
files only from the request itself and the thread's first message
([root-screenshots](root-screenshots.md)). A screenshot or log snippet posted
in a reply was invisible, not even named. Result: every request gets the
attachments of the thread messages its conversation has not seen, within
bounds, and the names of those it could not load.

## Decisions and approach

- **Which messages.** The same range as the [thread context](thread-context.md):
  a new conversation gets the whole thread before the request, a later request
  what was posted since the previous one. Every author except the bot itself,
  so a trusted bot's card counts too. The first message's attachments come
  first, then the newest. At most 50 messages with attachments per read.
- **Formats.** Those of the request's own attachments: text, CSV, TSV,
  Markdown, PNG, JPEG, WebP. Video and PDF stay unsupported; the model gets
  their names instead.
- **Limits.** The per-conversation input limit rises from 4 files and 6 MB to
  10 files and 10 MB. Thread attachments load up to 6 files and 6 MB, counting
  the files the conversation already holds as inputs, and a quarter of the
  model's context budget per request (16,000 of the default 64,000; an image
  counts 1,600, text a token per 3 bytes), so long log snippets cannot trip
  the budget. Thread attachments of earlier requests do not count against
  these limits; the context budget drops old turns when they add up.
- **Best effort.** Thread attachments are context, like the thread text. One
  that does not fit, is not a supported type, whose author fails `task.start`
  authorization, whose acquisition fails or whose bytes cannot be read (a BOM,
  invalid UTF-8, a wrong image signature) is left out and named to the model
  with a reason. An attachment the conversation already holds is skipped
  silently.
- **No receipt.** The adapter checks a thread attachment's source, author,
  revision, membership and bytes before and after its download, as for the
  request's own files. Unlike those, it is not recorded as an input receipt.
  Receipts are rechecked by every later authority check of the thread (`guard`
  before each tool call and effect): one participant deleting or editing a
  file, or leaving the channel, would fail every later request in the thread,
  and each recheck walks the thread and downloads every file again. Like
  thread text, the bytes stay in the conversation after the source changes.
  The old root images were receipts; they now follow this rule.
- **Authority.** The adapter accepts an input source from any message of the
  request's thread up to the request (before: the request or the root). The
  agent checks the author's `task.start` authorization before the download.
- `rootImages` is replaced by `attachments`. Greenfield: no compatibility path.

## Work

- [x] Adapter: `readThreadContext` returns `attachments`; input source check
- [x] Agent: `threadInputs` selection, acquisition with skip, prompt note, limits
- [x] Tests: adapter read, selection unit, T3 `input-from-an-earlier-thread-reply-reaches-the-model`
- [x] Docs: `docs/slack-tool.md`, `docs/slack-files.md`

## Verification

- Deterministic, on `b740d90` (Linux container, Node 26.13.1):
  - T0: `typecheck:all`, `lint`, `knip`, `format:check` pass.
  - T1: Slack 227 pass. Agent 816 pass, 1 fails:
    `coding-config.test.ts` "explore with a read-only store", which fails the
    same way on `main` `3338328` in the same container.
  - T2: 129 pass.
  - T3 `application`: 85 records pass (`8205ea75`), including
    `input-from-an-earlier-thread-reply-reaches-the-model` (another author's
    screenshot in a reply reaches the model, a BOM CSV beside it is named as
    not loaded, no input receipt) and the input-limit checks moved to 10 files.
- Reviews: YAGNI and simplify passes, then an Opus review (unreadable thread
  bytes, third-party revocation and one bad descriptor failing the thread:
  fixed by the receipt-free design) and an Astra review (bot posts without a
  bot ID, author revoked during download, fixed token allowance, response
  size: fixed). Accepted from Astra: thread attachments of earlier requests do
  not count against the per-request limits; a candidate that fails still takes
  a slot; a malformed descriptor drops that message's files.
- Live: T5 BLOCKED. The designated test instance (`main`) is held by another
  session. Live check after rollout instead, as for [thread
  context](thread-context.md).
- Live after rollout (staging, image `164c58a`), 2026-12-01: in a #test-1234
  thread, another author's earlier reply carried a PNG and a `.mov`. A text
  mention from a third message asked for the tiles in the screenshot. The
  answer came in 17 s with one model request (200) and listed all three
  product names and prices from the image, details no earlier thread text
  contained, and said it cannot see the screen recording.

## Rollout

Deployed to staging on 2026-12-01 with the pins of `7e42474` and later `164c58a`.

## Open items

- [x] Live check after rollout: a thread with a screenshot in a reply, then a
      mention asking about it.
