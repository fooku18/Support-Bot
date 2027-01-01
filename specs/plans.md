# Plans

A change to code begins with a plan that the requester confirms. This is the way
from a request, or from the button under an answer, to a run that may change
something. Where the change happens is in [sandbox](sandbox.md), what becomes of it
in [publish](publish.md).

"The requester" is the person whose message, or whose click on **Create MR**, started
the run.

## When code can be changed
- **PLN-1** Work on code is offered in a channel whose GitLab connection is usable, if the server has sandboxes (`SANDBOX_IMAGE`). Elsewhere no run has a tool for it.
- **PLN-2** Until a plan is confirmed in the thread, no run has a tool that changes a file, runs a command or publishes. It can read repositories and propose a plan.
- **PLN-3** A run that a message without a mention started can neither propose a plan nor carry one out. The same holds for an answer that somebody else had tried again (FBK-11), and for the first request after one that ended without an answer (CTL-8).
- **PLN-40** In a run that a person's message without a mention started, or that this person had tried again, the model is told that this is why it has no tools to propose a plan and to change or publish code. Asked for a code change, it offers **Create MR** where that is possible (PLN-22), and otherwise says that a mention in the same thread is enough to go on.
- **PLN-29** An app cannot confirm a plan, so its request proposes none (REP-33). It reads the repositories, and its answer can carry **Create MR**, with which a person takes the change over. In a thread with a confirmed plan its mention goes on with that plan.
- **PLN-30** A run that nobody asked for, which is that of an alert, a follow-up, a schedule or a webhook, has no tool for code, so that many alerts take no sandbox from people. The answer to an alert can still carry **Create MR**, and a follow-up knows the plan of its thread.
- **PLN-4** With a confirmed plan, only its projects can be changed with the file tools, and only they can be published. For another project the model is told to propose a new plan. Commands may run everywhere in the sandbox: a check may need the services of a second repository.

## The plan
- **PLN-5** `propose_plan` posts the plan as a question with the buttons **Confirm plan** and **Change it**, and the run waits (CTL-10). The message shows the goal, what changes in each area, the defaults the model chose, what is left out, how the result will show, the checks, whether a merge request follows and into which branch of which project, and which callers were checked.
- **PLN-6** The requester confirms with the button, or with a message whose first line is `Confirm plan`: in any case, with or without a mention, and also with the line an app adds that posts for a person. Everything else is a message the model answers with the next plan (PLN-31).
- **PLN-7** Only the requester confirms. A colleague who presses the button is told so privately. What a colleague sends with `continue` reaches the model as that person's words, also when they are `Confirm plan`.
- **PLN-8** While a plan waits, a mention by the requester answers it and starts no request. A mention by somebody else, or one with files, is not taken, and its sender is told privately that a question waits. So a remark does not throw away a plan.
- **PLN-9** A confirmed plan holds for the thread. Later requests go on with it and ask for no confirmation, also after a restart, after `!restart`, and when a run that stopped is tried again.
- **PLN-10** `cancel` or `stop` ends the plan together with the run that works on it, and so does `cancel` of a run that stopped. The next change needs a new plan.
- **PLN-11** A new plan takes the place of the confirmed one as soon as it is posted. Until it is confirmed nothing can be changed.
- **PLN-34** The plan marks a check that only CI can run, because the sandbox lacks what it needs. The message lists these apart from the checks in the sandbox. The model that carries the plan out is told not to run them and to say in its answer that it did not. The merge request lists them as not run (PUB-10).
- **PLN-35** When a repository solves the same problem in several established ways, the model is told to ask which one to follow before it proposes a plan.
- **PLN-37** While it plans, the model already knows that a merge request opens as a draft, and that a person ends the draft in the thread with **Ready for review** once the pipeline has passed; the bot then asks the reviewers (WCH-11, WCH-12). So it can say so to somebody who asks before the plan is confirmed.
- **PLN-38** When the change depends on an input the model could not read, such as an attachment that was not loaded, the model is told to propose no plan. After it has tried the tools that can read it, it names the input and the reason in a normal answer and asks for a mention with a readable file, the text or a link. It does not use `ask_user`, because a file cannot answer an open question (CTL-14, CTL-34). An input the work can go on without is named as missing in the goal of the plan.

## A message on an open plan
- **PLN-31** Once somebody has answered a plan of a run, the next one of that run opens with the model's reply to that message, in at most 800 characters. A plan without it is not posted, and the model reads why. So a question gets its answer, and the plan can still be confirmed below it.
- **PLN-32** Below the reply the plan is repeated only when something changed that people see in its message, or one of its files, or its gaps (PLN-13), and when Slack never confirmed the post of the last one. Otherwise its goal follows with "The plan is unchanged: it stays exactly as you saw it.", or with "The plan you saw still applies. Only internal details for the implementation changed." The buttons are there each time. A confirmation takes the newest plan, and the buttons of an earlier one confirm nothing.
- **PLN-36** A message confirms a plan only when Slack has confirmed its post. One that comes before can only mean an earlier plan: it confirms nothing, and the model reads that it has to post the plan again.
- **PLN-33** When a message asks for no change, the model can propose the plan as `unchanged` instead of writing it again. That is the plan this run asked about last, and it is checked like a new one. If it does not pass any more, or has gaps it was not posted with, it goes back to the model, as often as any plan (PLN-13), which then has to write the whole plan. In a run that has asked about no plan it is refused, and so it is without a reply.

## What is checked before a plan is posted
- **PLN-12** Every file, caller and check of the plan lies in a cloned project. Each change names the symbols it touches, or says why there are none, and each symbol that exists has a search text. If something is missing, the plan is not posted, and the model reads everything that is wrong at once.
- **PLN-13** Each search runs over all cloned projects, on the files as they were cloned. Every file it finds must be named as a caller, and a caller that needs a change must be a change of the plan. Lockfiles, minified files and source maps do not count. Gaps go back to the model three times in a run; after that the plan is posted and says how many there are.
- **PLN-39** One `()` at the end of a search does not count, neither here nor in `find_references`: `greet()` finds what `greet` finds, so callers that write no brackets, as in a shell script, are found too. This holds for every search, whatever its symbol is, and also for a plan that is sent again as `unchanged`. A search with nothing else in it is refused like an empty one. Any other text, such as `greet(`, is searched as it stands.
- **PLN-14** A search that finds more than 25 files is too broad to list. The plan is posted and names it with the number of files.
- **PLN-15** A plan with a merge request is not posted when it is known that the bot cannot publish it: the access token lacks the scope `api`, its role in the project is below Developer or it is no member, or the project is archived. The model reads the reason before any work is done.

## Models
- **PLN-16** The planning model explores and plans, the coding model carries the plan out. A channel without a planning model plans with its coding model, one without a coding model codes with its planning model, and one with neither uses the model for answers, which a vote can change for the thread (FBK-12). The effort is the same for all three.
- **PLN-17** When the planning model is not the one for answers, the answering model hands a request to change code over with `route_to_coding`, and otherwise answers as always. The planning model goes on in the same run and knows everything found so far. The thread stays with it until a plan ends.
- **PLN-18** When the coding model is not the planning model, it starts afresh with the original request and the whole plan, callers and notes included. It is not shown the exploration. Later requests of the thread go on from there.
- **PLN-19** What a run may still do does not depend on how long the planning took: from the confirmation on it has the 150 steps and 60 minutes of RUN-16.
- **PLN-21** While a run works on a confirmed plan, the status message shows how far it is: the change with its number of files, the checks, the merge request. The model's own checklist does not replace this one.

## Create MR
- **PLN-22** An answer that names a concrete fix in code can carry the button **Create MR**. The model decides that with `offer_change`, also in a run that a message without a mention started and in the answer to an alert (PLN-30). When GitLab says that the access token lacks the scope `api`, no answer offers it. No answer in a [direct message](direct.md) has it (DIR-14).
- **PLN-23** Everybody who may use the bot in the channel can press it. That person becomes the requester of a new run, which plans the change the answer describes and knows what was written in the thread since. The press confirms no plan.
- **PLN-24** After a colleague's press, the plan begins with a line that names the person who can confirm it. The one who asked the question cannot.
- **PLN-25** An answer starts one run, however often and by however many people the button is pressed. Later presses get a private note.
- **PLN-26** A press starts nothing, says why privately and can be repeated later: while the bot works in the thread, while a question waits, while an earlier request that stopped can be tried again, when the channel cannot change code at the moment, and when a [budget](budgets.md) is used up.
- **PLN-27** There is no button in a thread that has a confirmed plan or a merge request, on an answer of a run that plans or codes, on that of a follow-up, a schedule, a webhook, a repair (WCH-16) or a comment on GitLab (MEN-3), and on a long answer whose file is missing.

## Limits
- **PLN-28** A plan has at most 20 changes with 6 symbols each, 8 checks and 2,500 characters in Slack. A larger one goes back to the model.

## Dropped
- A second run for each change of the model (D24). The run goes on with the other model, so nothing can get lost between the two, and the thread has one answer instead of three.
- A message that another model takes over. The answer names its model (RUN-8).
- An acceptance step of its own before the merge request. In 29 recorded runs it never found a defect, and half of them repeated a check. The plan says how the result shows, and a check that ran before and after the change stands in the merge request with both results (PUB-10). What a script records in the browser goes into the merge request, too (SBX-37).
- A private note after a press of **Create MR** when the access token has lost the scope `api` since the answer. No answer offers the button without that scope (PLN-22), so this is rare. The plan is refused then (PLN-15), and the answer in the thread gives the reason.
- Refusing a plan with a merge request when only CI can run the checks of one of its projects. Such a change gets its merge request, which says that nobody ran the checks (PUB-10). Whether its pipeline contains them is not known.
