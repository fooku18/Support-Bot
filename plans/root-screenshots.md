# Screenshots on the thread root

Status: Done

Superseded by [thread-attachments](thread-attachments.md): attachments now come from every earlier message.

## Summary

A human posts a screenshot and a teammate asks the bot about it in a reply.
The initial thread read used to return only text; direct attachments worked.

## Decisions and approach

Discover supported human-authored root images on the first thread read. Preserve the actual source author and timestamp independently from the requester. Acquire and recheck bytes through the existing receipt and authority checks, within the existing run limits.

## Verification

- A two-author adapter regression failed against the main implementation at `6c8828b`: the first thread read returned no images.
- T0 passed (typecheck, lint, knip, formatting). Linux T1 and T2 passed. T3 application passed all 82 records (`621f309f`).
- Before the change, a Slack probe with a first mention in a reply failed; a control with the mention on the root read the error code.
- The attachment stub and gateway answer-continuity scenarios passed. The stub cancellation failure also occurs on main.
- The isolated gateway GitLab discovery run failed with `unsupported_delivery_rendering` on branch `7da56b7` (report `3bd74420-83a1-44ed-a1d2-a06b37148956`) and its unchanged parent `2e37359` (report `e57fd130-cc6b-4cee-aaf0-204fc4c6ae5a`). This failure is reproducible without the screenshot change; it does not establish a passing gateway suite. Cloudflare, direct fetch and web search remain blocked by missing test prerequisites.

## Rollout

With the corrected harness and rebased screenshot change, answer continuity and GitLab discovery both passed (`suite-65d83fa9-44ba-4a4b-9a8e-ebd56d4e0d62`). The other three scenarios remain blocked on test prerequisites. The release owner accepted these standing gaps for this release.
