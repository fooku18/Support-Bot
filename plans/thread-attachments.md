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
  10 files and 10 MB. Thread attachments fill a conversation only up to 6 files
  and 6 MB, so 4 files and 4 MB stay free for files someone attaches on
  purpose; those keep their rule, over the limit refuses the request. Thread
  attachments also share about 16,000 estimated tokens per request (an image
  1,600, text a token per 3 bytes), so long log snippets cannot trip the
  context budget of 64,000.
- **Cost.** Every authority check of a run (`guard`, before each tool call and
  each effect) rechecks all input sources of the conversation in Slack and
  downloads them again. Automatic thread attachments make this common, so the
  thread cap stays at 6 files; acquisition now guards once per file instead of
  twice. A batched acquisition and a cheaper recheck are a follow-up.
- **Best effort.** Thread attachments are context, like the thread text. One
  that does not fit, whose author fails `task.start` authorization, or whose
  acquisition fails is left out and named to the model with a reason. An
  attachment the conversation already holds is skipped silently.
- **Authority.** Unchanged checks, generalized: the adapter accepts an input
  source from any message of the request's thread up to the request (before:
  the request or the root), and still checks author, revision, membership and
  bytes before and after the download. The receipt keeps the real author and
  message; later requests recheck them as before.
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
