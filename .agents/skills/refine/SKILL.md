---
name: refine
description: Refine a Linear Backlog issue until it is ready to implement, then move it to Todo. Use when asked to refine, groom or prepare an issue, to check whether an issue is ready, to pick what to refine next, or before implementing an issue that is still in Backlog.
---

# Refine an issue

**Backlog** issues may have gaps. **Todo** issues have none: an agent that has
never seen the topic can start from the description alone and finish without
asking a question. Refinement closes the gaps. It changes the issue, never the
code.

Follow the [Linear skill](../linear/SKILL.md) for the description sections,
labels and comments.

## Ready for Todo

All of these are true:

1. **Problem and result.** The summary says what is wrong or missing, for whom,
   and what is different afterwards.
2. **Scope.** It says what is included and, where someone could assume more,
   what is not.
3. **Checked against `main`.** The problem still exists, and the plan names the
   code it changes. Nothing relies on memory or on an old pull request.
4. **Plan.** The design and the work order are written down. One sentence is
   enough for a small fix.
5. **Acceptance criteria.** Each is a checkbox that someone else can answer
   with yes or no.
6. **Verification.** It names the requirements in [specs/](../../../specs/README.md)
   that are new or change, which the gate then proves, and what to try live, or
   why nothing.
7. **No open questions.** Every decision is under _Decisions_ with its answer
   and who decided.
8. **Nothing to wait for.** No unfinished "blocked by" issue, and no missing
   access, budget, data or date.
9. **Size.** It fits one pull request, or the work order says how it is split.
   Independent parts are separate issues.
10. **Labels.** One Type and one Area.

Operator steps after the merge, such as a deploy, do not block Todo. List them
under _Open items_.

## Steps

1. **Pick the issue.** Without an issue ID, list the Backlog and suggest up to
   three to refine next, with a reason for each: due date, impact, or other
   issues waiting on it. Let the person choose.
2. **Read** the issue, its comments, its related and blocking issues, and
   search the project for duplicates.
3. **Check the facts yourself.** Read the affected specs, code, tests and `docs/`
   on current `main`. If the problem is gone or covered elsewhere, say so and
   propose closing the issue instead.
4. **Go through the checklist** and find the gaps. Close each gap that the
   code, the docs or an earlier decision answers.
5. **Ask the person about the rest.** Ask only what they must decide: goal,
   scope, priority, tradeoffs, risk. Ask a few questions at a time, the one
   that changes the plan most first, each with your recommendation and its
   consequence. Never invent an answer or record your recommendation as a
   decision.
6. **Update the description.** Write answers under _Decisions_, with who
   decided and when. Do a YAGNI pass: remove what the result does not need.
7. **Finish** in one of two ways:
   - **Ready:** show the person the result, the plan and the acceptance
     criteria in a few lines. Move the issue to Todo after they agree. Never
     approve your own refinement.
   - **Not ready:** leave the issue in Backlog, or move it back there. List
     each gap under _Open questions_ with who can answer it or what it waits
     for, and set a due date if there is a date to check again.

   Either way, add a comment that says what changed and what is still open.

An open question during refinement does not move an issue to Human Review. That
state is for work that has started.
