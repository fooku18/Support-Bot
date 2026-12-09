---
name: linear
description: Plan, discuss and track work as Linear issues. Use for designs, work orders, feasibility checks, bugs, status updates, review discussion, and recording verification or deployment of a change.
---

# Work in Linear

Every work item is one issue in the Linear project **Coding Bot** (team `KAU`).
Plans, decisions, discussion, evidence and status live there, not in the
repository. The project's process document ("Process: plans, discussion and
status as issues") is the reference for states and labels; this skill is the
short version. Use the `linear` MCP server configured in `.mcp.json` and
`.codex/config.toml`; sign in once when your client asks.

## Before you start, and before you merge

Read the issue and its latest comments. You get no Linear notifications, so
this is how you learn about decisions, objections and overlapping work. Search
the project for related issues before creating a new one.

## Plan

For anything beyond a small fix, write the plan into the issue description:

```markdown
## Summary

<Problem, desired result, scope and constraints.>

## Plan

<Design, tradeoffs, work order as checkboxes.>

## Decisions

- D1: <question> → <answer, who decided, when>

## Verification

- Deterministic: <tiers and commands>
- Live: <scenario, or why it does not apply>

## Results

<PRs, deviations, verification outcomes, deploy record.>

## Open items

- [ ] <Remaining step, and who it waits on>
```

Read the affected code and `docs/` before writing it. Do a YAGNI pass, then ask
for review in a comment. Move the issue to **Todo** once the plan is agreed.
Long material (file lists, logs) goes in a collapsible `>>> Agent notes`
section at the end of the description.

## Track

| State        | Use it when                                                                                                                                                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backlog      | Idea or draft, not scheduled.                                                                                                                                                                                                                                              |
| Todo         | Plan agreed, not started.                                                                                                                                                                                                                                                  |
| In Progress  | You are implementing. Review feedback that needs real rework sends it back here.                                                                                                                                                                                           |
| Agent Review | The PR is open: CI, bot reviews and agent review rounds are running, and no person is needed yet. Linear sets it when the PR opens.                                                                                                                                        |
| Human Review | It waits on a person: a decision, PR merge, credentials, an env edit, a deploy, production acceptance. Assign that person and say exactly what is needed; add **Operator gate** for operator steps. A PR that is green and reviewed goes here, assigned to whoever merges. |
| Done         | Merged and deployed (or merged, for test-only tooling), live result labelled.                                                                                                                                                                                              |
| Canceled     | Abandoned or superseded; add **Superseded** and link the successor.                                                                                                                                                                                                        |

- Labels: one Type (Feature, Improvement, Bug), one Area (Slack, GitLab,
  Admin, Tools, Inference, Platform, Testing), one Live label once a live run
  is relevant (Live blocked is never a pass), Deployed to prod, Operator gate,
  Superseded.
- Dependencies are "blocked by" relations. A re-check date is the due date.
- Keep the description current: record what landed, deviations, and the exact
  revision and outcome of each verification
  ([testing.md](../../../docs/testing.md)). Record deployment revision, time,
  rollback reference and evidence before moving to Done
  ([production-recovery.md](../../../docs/production-recovery.md)).
- Done and Canceled issues are deleted, because the workspace is on Linear's
  free plan (250 issues). Before closing one, make sure nothing is lost: the
  change is described in the PR body, lasting behaviour in `docs/`, and
  deployment evidence in the deployment repository. Never reference a closed
  issue as the only record of anything.
- Update the issue whenever the state of the work changes, not only at the
  end. A Stop hook reminds you on `kau-` branches.
- Put discussion, questions and status reports in comments. Start each comment
  with a signature line such as `🤖 Claude Code for <person>`, because you post
  under your person's Linear account.

## Link code

Name branches `kau-123-short-public-slug`: the issue ID plus a few words that
are fine in a public repository. Do not use Linear's "copy git branch name"; it
copies the issue title, which may contain internal names. Mention the ID in the
PR title or body, so Linear links them. The PR body stays the change record in
the repository; evidence and internal details stay in the issue. Never put
credentials into issues, comments or attachments.

For status questions, read the issue and check it against the code, test
evidence or deployment records. Correct stale status when the evidence
supports it.
