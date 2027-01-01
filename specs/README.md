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
- What the bot does not do on purpose, and why nobody misses it.
```

- A fact that can break on its own gets an ID of its own: one above the highest
  number its prefix ever had, on a line beside its topic. More detail to a fact keeps the ID, if the
  proof of that ID would notice its loss.
- An ID is never reused, because old commits and issues still name it.
  [numbers.json](numbers.json) records for each prefix the highest number ever used
  and the retired ones. Raise the highest with a new requirement, and add the number
  to the retired ones when you delete a requirement; `cmd/check` fails until you do.
  The record of a capability that is removed stays, with every number retired.
- A test claims a requirement with `spec.Covers(t, "ABC-1")`. `cmd/check` fails
  for a requirement without a test and for a test that claims an unknown ID.
- A test proves something only if somebody saw it fail. `specs/proofs/ABC.json`
  holds one break per requirement: the file, the text to replace, the broken text
  and what that breaks in words. The gate applies each changed one and insists
  that a test of the requirement fails; `go run ./cmd/check prove ABC-1` shows how.
- A break changes the behaviour the requirement names, not something it happens
  to need, and it must compile.

## Capabilities

Most used first.

| Prefix | Spec | Covers |
| --- | --- | --- |
| RUN | [runs](runs.md) | a request from message to answer, conversations, restart |
| ACC | [access](access.md) | who may use what, checked at every step |
| SLK | [slack](slack.md) | events, status line, answers, long answers, tables, charts |
| CTL | [controls](controls.md) | status, cancel, stop, continue, retry, corrections, questions |
| CTX | [context](context.md) | the thread of a request, names of people, the topic of the channel |
| FIL | [files](files.md) | attachments for the model |
| MDL | [models](models.md) | catalog, routes, retries, budget of a request, usage records |
| TOL | [tools](tools.md) | finding and calling tools, bounds, redaction |
| SVC | [services](services.md) | requests to the services behind the tools: credentials, limits, errors |
| SET | [settings](settings.md) | workspaces, channels, connections and the record of changes |
| UIX | [ui](ui.md) | the settings pages: what they show and take; signing in, accounts, installation, API |
| IMP | [import](import.md) | settings of the TypeScript version |
| REP | [replies](replies.md) | messages without a mention, trusted bots, `lumi decide` |
| GLB | [gitlab](gitlab.md) | GitLab reads |
| ATL | [atlassian](atlassian.md) | Jira and Confluence reads |
| DDG | [datadog](datadog.md) | Datadog reads |
| CFL | [cloudflare](cloudflare.md) | Cloudflare reads |
| OPG | [opsgenie](opsgenie.md) | routing, on call, alert status |
| OPT | [optimizely](optimizely.md) | Optimizely reads |
| SLT | [slack-tool](slack-tool.md) | message links, search, channel threads, people |
| WEB | [web](web.md) | page reads, web search, the private data latch |
| MCP | [mcp](mcp.md) | remote MCP servers, approvals, daily limits |
| JSM | [code-mode](code-mode.md) | scripts over read tools |
| CMD | [commands](commands.md) | `!help`, `!config`, `!memory`, `!feedback`, `!mute`, `!restart` |
| DIR | [direct](direct.md) | direct messages: who may write, what works there, their page, how long they are kept |
| FRK | [fork](fork.md) | `!fork` |
| FBK | [feedback](feedback.md) | votes and answering again |
| OPC | [operational-cache](operational-cache.md) | short notes about incidents that threads share for hours |
| FUP | [follow-ups](follow-ups.md) | something later in the same thread |
| HOK | [webhooks](webhooks.md) | another system wakes the bot |
| SCH | [schedules](schedules.md) | posts at fixed times |
| XPO | [cross-post](cross-post.md) | a summary in other channels |
| SKL | [skills](skills.md) | reusable instructions |
| ANA | [analytics](analytics.md) | usage, cost, votes, written feedback, export of the ledger |
| BUD | [budgets](budgets.md) | monthly limits of workspaces and channels |
| PLN | [plans](plans.md) | from a request to a code change, and which projects it may change |
| SBX | [sandbox](sandbox.md) | where code is changed and run |
| PUB | [publish](publish.md) | merge requests of a task |
| FLD | [folding](folding.md) | what was replaced in a thread with a code change becomes one line |
| WCH | [pipeline-watch](pipeline-watch.md) | what becomes of a merge request, repairs |
| MEN | [gitlab-mentions](gitlab-mentions.md) | requests from a merge request comment |
| REV | [review](review.md) | reviews as comments, and before publishing |
| EGR | [egress](egress.md) | what a sandbox may reach, private images, addresses somebody else chose |
| OPS | [operations](operations.md) | start, stop, health, logs, crashes, `lumi ask`, backup |
