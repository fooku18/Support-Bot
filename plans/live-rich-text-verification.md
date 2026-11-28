# Verify rich text in gateway answers

Status: In progress

## Summary

Slack splits a single bold Markdown span around inline code and removes indentation from continuation lines in lists. Reconstruct those spans and list markers before comparing the complete answer to its delivery hash. A refusal identifies the unsupported node shape without logging answer text.

## Verification

Compared stored delivery bytes to the visible Slack blocks from the same test thread. The original GitLab discovery scenario passed when resumed with the corrected parser (report `9d681a9f-2927-4873-a4e5-82243251aea4`); the nested ordered list and continuation scenario also passed (`2c38dd17-34b0-49ac-a52b-a1fcdfa01569`).

## Rollout

Harness only. No runtime configuration or delivery change.
