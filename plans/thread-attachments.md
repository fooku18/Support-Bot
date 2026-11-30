# Attachments from the whole thread

Status: In progress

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

- Deterministic: pending.
- Live: pending.

## Rollout

Rides on the next digest bump of the deployment repository.

## Open items

- [ ] Live check after rollout: a thread with a screenshot in a reply, then a
      mention asking about it.
