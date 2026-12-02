# Tool catalog in the prompt

Status: Human review

## Summary

Assigned read tools are discovered on demand through `search_tools` (top 3 matches, auto-loaded). The agent could not see
which tools existed, so it searched with the wrong words, missed tools beyond the top 3 and gave up on sources it had. In
the operator's offline replay it reported "no tool for that" on incidents whose sources were assigned.

## Decisions and approach

- `ToolSearchProcessor` gets `injectCatalog: true`: every step's system messages list each assigned tool by name with
  the first 150 characters of its description. Loading still goes through `search_tools`.
- Code Mode signatures follow its ~200-character base description, so the catalog never shows them.
- The processor's filter checks the current authority once per listing instead of once per tool. The check is cached
  until the next provider dispatch or tool call, which run the check themselves and clear the cache.

## Work

- [x] `injectCatalog: true` in `apps/agent/src/mastra/agents/coding.ts`.
- [x] One authority check per catalog listing.
- [x] Tests: the guard count per step, one check for a five-tool catalog, Code Mode signatures stay out of the first
      request.

## Verification

- T0–T2 pass (Windows host; the Linux-only tests run in the container).
- T3 `application` passes (82 records).
- Offline replay (operator's eval, 4 incident cases, one run each, the same change): 2 → 3 passes, mean usefulness
  1.25 → 1.75, cost per case about $0.64 → $1.21 (more steps, a longer prompt). Not T5 evidence.
- Live: not run.

## Open items

- [ ] Deploy with the next pin.
