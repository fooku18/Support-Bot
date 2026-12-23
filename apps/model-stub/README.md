# Model stub workspace

A scripted Messages API for the stub model mode
(`npm run test:stack:up -- --model-mode stub`). It replaces the AI Gateway on
a test instance, so the whole stack runs without Gateway access.
Replies are deterministic and cost nothing. Stub results never count as live
acceptance of model or tool behavior.

- `src/directives.ts`: the reply for one request, from directives in the
  latest user message. Pure, no state.
- `src/server.ts`: `POST /v1/messages` (SSE or JSON),
  `POST /v1/messages/count_tokens` and `GET /healthz`. It accepts only the
  fixed synthetic key defined by `STUB_KEY` in `src/directives.ts`.
- `src/index.ts`: entry point on `MODEL_STUB_PORT` (default 9877).

| Directive                           | Reply                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `STUB_REPLY <text>`                 | Text `<text>`                                                                                          |
| `STUB_RECALL <pattern>`             | `STUB_RECALL <match>; …` over the rest of the request, or `STUB_NONE`                                  |
| `STUB_ASK <question>`               | An `ask_user` call; after the answer, `STUB_ASK_RESULT <answer text>`                                  |
| `STUB_CROSS_POST <channel>… <text>` | One `slack_cross_post` call for all channels; after its result, `STUB_CROSS_POST_RESULT <result text>` |
| `STUB_HOLD <seconds>`               | Waits (at most 120 seconds), then `STUB_HELD <seconds>`                                                |
| `STUB_LONG <characters>`            | Exactly that many characters (100 to 20000), ending in `STUB_LONG_END <n>`                             |
| `STUB_MODEL`                        | `STUB_MODEL <model ID>` of the request (shows the channel's model)                                     |
| `STUB_SYSTEM <pattern>`             | `STUB_SYSTEM <matches>` in the system prompt, or `STUB_NONE`                                           |
| `STUB_SILENT`                       | A final reply without content; a `STUB_ASK` before it still asks first                                 |
| none                                | `STUB_OK <request digest>`                                                                             |

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:df0619830f846849effd67204f26c205c686ba1ed7632eb393562b713a96b524 -->

Put each directive on its own line. You can combine directives, such as
`STUB_ASK` and `STUB_RECALL` to recall a fact from an earlier turn.

Combined text replies are limited to 20,000 characters, including newlines
between directives. A reply that would exceed the limit returns `STUB_ERROR`
without partial text or a hold delay.

<!-- /coderabbit-ai-generated:v1 -->

`<pattern>` is a JavaScript regular expression. The rest of the request is
every message except the directive text itself: earlier turns, attachments,
tool calls and tool results. `STUB_RECALL` never searches the system prompt;
`STUB_SYSTEM` searches only the system prompt (shows the channel's prompt).

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:d50a9b0fb6c99ebbe6064482a0601038c5b6fe32ebeb09c4a435ad11362ac432 -->

The regex directives share a one second budget per request. If matching times
out, or another request is using the matcher, the stub replies with `STUB_ERROR`.

<!-- /coderabbit-ai-generated:v1 -->

`STUB_ASK` needs `ask_user` in the request's `tools`; without it the stub
answers `STUB_ASK_ERROR`, never a guessed call. `STUB_CROSS_POST` likewise needs
`slack_cross_post` (`STUB_CROSS_POST_ERROR` without it); each `<channel>` is a
`<#C…>` reference or a channel ID. The stub calls no other tool:
tool paths are tested in the T3 `tools` suite. The stub logs request counts, model IDs and
directive names only.
