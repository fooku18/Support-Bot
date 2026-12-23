# Specs

One file per capability. The spec says what a person or the operator can rely
on; the code may change as long as it holds.

## Format

```markdown
# Name of the capability

One or two sentences: who uses it and for what.

## Behaviour
- **ABC-1** One observable fact, in the present tense.

## Failures
- **ABC-7** What happens when something goes wrong, and what the user sees.

## Limits
- **ABC-9** A bound with its number and why it exists.

## Dropped
- What the TypeScript version did that this one does not, and why nobody misses it.
```

- A fact that can break on its own gets an ID of its own: the next free number of
  the file, on a line beside its topic. More detail to a fact keeps the ID. An ID
  is never reused.
- A test claims a requirement with `spec.Covers(t, "ABC-1")`. `cmd/check` fails
  for a requirement without a test and for a test that claims an unknown ID.
- A test proves something only if somebody saw it fail. `specs/proofs/ABC.json`
  holds one break per requirement: the file, the text to replace, the broken text
  and what that breaks in words. The gate applies each changed one and insists
  that a test of the requirement fails; `go run ./cmd/check prove ABC-1` shows how.
- A break changes the behaviour the requirement names, not something it happens
  to need, and it must compile.

## Capabilities

Most used first. State: `todo`, `spec` (written, no code), `done`.

| Prefix | Spec | Covers | State |
| --- | --- | --- | --- |
| RUN | [runs](runs.md) | a request from message to answer, conversations, restart | done |
| ACC | [access](access.md) | who may use what, checked at every step | done |
| SLK | [slack](slack.md) | events, status line, answers, long answers, tables, charts | done |
| CTL | [controls](controls.md) | status, cancel, stop, continue, retry, corrections, questions | done |
| CTX | [context](context.md) | the thread of a request, names of people | done |
| FIL | [files](files.md) | attachments for the model | done |
| MDL | [models](models.md) | catalog, routes, retries, budget of a request, usage records | done |
| TOL | [tools](tools.md) | finding and calling tools, bounds, redaction | done |
| SVC | [services](services.md) | requests to the services behind the tools: credentials, limits, errors | done |
| SET | [settings](settings.md) | workspaces, channels, connections and the record of changes: what is stored and counted | done |
| UIX | [ui](ui.md) | the settings pages: what they show and take; signing in, accounts, installation, API | done |
| IMP | [import](import.md) | settings of the TypeScript version | done |
| REP | [replies](replies.md) | messages without a mention, trusted bots | done |
| GLB | [gitlab](gitlab.md) | GitLab reads | done |
| ATL | [atlassian](atlassian.md) | Jira and Confluence reads | done |
| DDG | [datadog](datadog.md) | Datadog reads | done |
| CFL | [cloudflare](cloudflare.md) | Cloudflare reads | done |
| OPG | [opsgenie](opsgenie.md) | routing, on call, alert status | done |
| OPT | [optimizely](optimizely.md) | Optimizely reads | done |
| SLT | [slack-tool](slack-tool.md) | message links, search, channel threads, people | done |
| WEB | [web](web.md) | page reads, web search, the private data latch | done |
| MCP | [mcp](mcp.md) | remote MCP servers, approvals, daily limits | done |
| JSM | [code-mode](code-mode.md) | scripts over read tools | done |
| CMD | [commands](commands.md) | `!help`, `!config`, `!memory`, `!feedback`, `!mute`, `!restart` | done |
| FRK | [fork](fork.md) | `!fork` | done |
| FBK | [feedback](feedback.md) | votes and answering again | done |
| FUP | [follow-ups](follow-ups.md) | something later in the same thread | done |
| HOK | [webhooks](webhooks.md) | another system wakes the bot | done |
| SCH | [schedules](schedules.md) | posts at fixed times | done |
| XPO | [cross-post](cross-post.md) | a summary in another channel | done |
| SKL | [skills](skills.md) | reusable instructions | done |
| ANA | [analytics](analytics.md) | usage, cost, votes, written feedback, export of the ledger | done |
| BUD | [budgets](budgets.md) | monthly limits of workspaces and channels | done |
| PLN | [plans](plans.md) | proposing and confirming a code change | done |
| SBX | [sandbox](sandbox.md) | where code is changed and run | done |
| PUB | [publish](publish.md) | merge requests of a task | done |
| WCH | [pipeline-watch](pipeline-watch.md) | pipeline results, repairs, comments in Slack | todo |
| MEN | [gitlab-mentions](gitlab-mentions.md) | requests from a merge request comment | todo |
| REV | [review](review.md) | reviews as merge request comments | todo |
| EGR | [egress](egress.md) | what a sandbox may reach, private images, addresses somebody else chose | done |
| OPS | [operations](operations.md) | start, stop, health, logs, crashes, `lumi ask`, backup | done |
