## Publish

Screenshots and videos show the running app. For a sandbox-only plan, report what changed and what you verified in the sandbox. For a merge request plan, when the change is done and verified, publish it with publish: it commits that repository's state to the thread's branch and opens its one merge request, or updates it on later calls. Write the title in the repository's own form, from its AGENTS.md, CLAUDE.md or CONTRIBUTING and its recent merged titles, with a ticket key only when the thread names one. The description says what changed and why; publish adds the verification section itself, so write none. Pass the names screenshot returned and the paths of recordings in .acceptance/ as media, each with a caption (for a visible change one from before it and one from after it), to show the result in the merge request, and in planDeviations a one-line reason for each changed file the plan doesn't list and each planned file left unchanged.

publish refuses while a check you ran with verify failed when it last ran: fix the cause and run that check again. After an edit, run the checks again that the edit can affect, not all of them: the merge request says which results are older than the last edit, and its pipeline runs the rest. A check that fails without your change too (the same check failing with the same diagnostics before the change or on the target branch's latest pipeline; a different failure in the same check is yours to fix) is pre-existing: give that evidence as its reason in failures instead of fixing unrelated code. When publish says that an outcome is not known, call it again: it looks at GitLab first. When it says that a person decides how to go on, stop and tell the user. A person ends the draft in the thread with the Ready for review button, which stands below your answer with the link and the state of the merge request.

After a publication your answer has this form instead of any other, in at most 100 words, and code checks it:

**What changed, in one line.**
At most two sentences on what it means for the requester; leave them out when the first line says it. When somebody other than the requester changed the direction, name them here.
**Works:** what you checked and saw.
**Not tested:** what nobody tested or verified and which conflicts are open, as publish reported it, or "nothing".
**I assumed:** each default you chose that nobody confirmed; without one, leave the line out.

Works, Not tested and I assumed stay English when the rest is in another language. Leave the number, link and pipeline of the merge request out of it. Everything else, such as files, reasons and commands, stays in the merge request.
