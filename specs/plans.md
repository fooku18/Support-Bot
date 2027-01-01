# Plans

A person's request to change code is the go-ahead. The bot plans for itself, builds a
draft and says what it assumed. It asks first only when it would change a project nobody
named, or when somebody wants to see the plan. This is the way from a request, or from the
button under an answer, to a run that may change something. Where the change happens is in [sandbox](sandbox.md), what becomes of it
in [publish](publish.md).

"The requester" is the person whose message, or whose click on **Create MR**, started
the run. A thread is "steerable" while everybody in the channel can steer its change
without a mention, see [Who steers a change](#who-steers-a-change).

## When code can be changed
- **PLN-1** Work on code is offered in a channel whose GitLab connection is usable, if the server has sandboxes (`SANDBOX_IMAGE`). Elsewhere no run has a tool for it.
- **PLN-2** Until a plan is in force in the thread, no run has a tool that changes a file, runs a command or publishes. It can read repositories and propose a plan.
- **PLN-3** A run that a message without a mention started can neither propose a plan nor carry one out, except for one that a person's reply started in a steerable thread (PLN-56). The same holds for an answer that somebody else had tried again (FBK-11), and for the first request after one that ended without an answer (CTL-8).
- **PLN-40** In a run that a person's message without a mention started in a thread that is not steerable, or in the answer to an unmentioned message that its writer had tried again after a vote (FBK-11), the model is told that this is why it has no tools to propose a plan and to change or publish code. Asked for a code change, it offers **Create MR** where that is possible (PLN-22), and otherwise says that a mention in the same thread is enough to go on.
- **PLN-29** Only a person can ask for a change, so the request of an app proposes no plan (REP-33). It reads the repositories, and its answer can carry **Create MR**, with which a person takes the change over. In a thread with a plan in force its mention goes on with that plan.
- **PLN-30** A run that nobody asked for, which is that of an alert, a follow-up, a schedule or a webhook, has no tool for code, so that many alerts take no sandbox from people. The answer to an alert can still carry **Create MR**, and a follow-up knows the plan of its thread.
- **PLN-4** With a plan in force, only its projects can be changed with the file tools, and only they can be published. For another project the model is told to propose a new plan. Commands may run everywhere in the sandbox: a check may need the services of a second repository.

## The plan
- **PLN-5** `propose_plan` checks the plan and puts it in force at once. The thread sees nothing of it, and the same run goes on with the change. It asks only when a project is not named (PLN-41) or the plan is to be shown (PLN-49).
- **PLN-6** The requester confirms a shown plan with **Build it**, or with a message whose first line is `Build it` or `Confirm plan`: in any case, with or without a mention, and also with the line an app adds that posts for a person. Everything else is a message the model answers with the next plan (PLN-31). A plan that an earlier version of the bot posted with **Confirm plan** is answered the same way, also with its button.
- **PLN-7** Every person who may use the bot in the channel confirms a plan or allows a project, by a press or with words that confirm (PLN-6): a mention, a reply that is meant for the bot, or `continue` with them. The first answer counts. The model reads who gave it when that was not the requester, and an allowed project is recorded under the name of whoever pressed. An app confirms nothing and allows nothing.
- **PLN-8** While such a question waits, a mention by any person answers it and starts no request. A mention without text or with files is not taken, and its sender is told privately that a question waits. So a remark does not throw away a plan. The mention of an app is not taken either.
- **PLN-9** A plan in force holds for the thread. Later requests go on with it, also after a restart, after `!restart`, and when a run that stopped is tried again.
- **PLN-10** `cancel` or `stop` ends the plan together with the run that works on it, at any moment, and so does `cancel` of a run that stopped. The next change needs a new request and a new plan.
- **PLN-11** A new plan takes the place of the one in force as soon as it is in force itself, or as soon as the bot asks about it. While that question waits, and after it was declined, nothing can be changed.
- **PLN-34** The plan marks a check that only CI can run, because the sandbox lacks what it needs. The model that carries the plan out reads these apart from the checks in the sandbox. It is told not to run them and to say in its answer that it did not. The merge request lists them as not run (PUB-10).
- **PLN-35** When a repository solves the same problem in several established ways, the model is told to ask which one to follow before it proposes a plan.
- **PLN-37** While it plans, the model already knows that a merge request opens as a draft, and that a person ends the draft in the thread with **Ready for review** once the pipeline has passed; the bot then asks the reviewers (WCH-11, WCH-12). So it can say so to somebody who asks before the work begins.
- **PLN-38** When the change depends on an input the model could not read, such as an attachment that was not loaded, the model is told to propose no plan. After it has tried the tools that can read it, it names the input and the reason in a normal answer and asks for a mention with a readable file, the text or a link. It does not use `ask_user`, because a file cannot answer an open question (CTL-14, CTL-34). An input the work can go on without is named as missing in the goal of the plan and in the result.

## Which projects can change
- **PLN-41** Before a plan is in force, code checks each project it changes. It may change when this thread has a merge request for it, when it was allowed in this thread (PLN-47), or when a person named it in the thread. For all others together the bot asks one question: "To do this I would change" with the projects, "which nobody has named here.", and the buttons **Allow changes** and **Don’t**.
- **PLN-42** Only what people typed into the thread names a project, whoever of them it was. What does not count: a ticket, a page or any other result of a tool, a message of an app, a forwarded message, a quoted line, a file, a system message such as a new topic, the instructions of the channel, the label of a button, and what the bot wrote.
- **PLN-43** A project is named by its full path with all groups, or by a link to it or to something in it on the GitLab host of the connection. Upper and lower case are the same. `group/app-ui` does not name `group/app`, and neither does a link to another host. What the sentence says about the project does not matter: "don't touch group/app" names it too.
- **PLN-44** The last part of the path alone names a project when it contains `-`, `_` or `.`, stands as a word of its own, and the access token reaches exactly one project with that last part, archived ones included. When GitLab does not answer, or has more than 500 matches, it names none.
- **PLN-45** The bot reads the whole thread for this, up to 2,000 messages. When Slack does not give it, or there is more, nothing counts as named.
- **PLN-46** In a thread made with `!fork`, what the person typed behind the command counts too, and so does the old thread up to the command, by the same rules.
- **PLN-47** Only a press on **Allow changes** allows the projects, and puts the plan in force. That holds for the thread, also after `!restart`. After any other answer nothing is changed; the model reads the answer and can reply, or propose a plan without these projects.
- **PLN-48** When the bot crashes at any moment of `propose_plan`, the same plan is in force afterwards, and nobody is asked a second time.

## Plan first
- **PLN-49** When a person in the thread asks to see a plan before the work, the plan is posted with **Build it** and **Change**, and the run waits (CTL-10). It shows what the requester gets, the side effect if there is one, and what stays untouched. Together with the line about projects nobody named (PLN-50) that is at most 80 words; a longer plan goes back to the model. The reply (PLN-31) and the sentence about an unchanged plan (PLN-32) do not count. Once a run has shown a plan, every later plan of that run is shown too, until one is confirmed.
- **PLN-50** When such a plan changes a project nobody named, it is one question: below the plan stands "This also allows changes in" with the projects, "which nobody has named here." Then only the press on **Build it** confirms, and it allows the projects too.

## Who steers a change
- **PLN-52** A thread becomes steerable when a request works on code there: when it proposes a plan that passes its checks, when it goes to the planning model (PLN-17), when it is about to call a tool that exists only while a plan is carried out, when it reopens a merge request, and with a press on **Create MR**. The request of an app, the repair of a pipeline and a comment on GitLab do not make it steerable. Neither does a request that somebody ended meanwhile, also when a call of it is still under way.
- **PLN-53** `stop` ends that at once, whether something works or not. So does a `cancel`, or the deletion of a message, that ends a request by mention, by **Create MR** or by a reply in a steerable thread which has begun or stopped without an answer. The end of a repair or of a request that had not begun leaves the thread steerable, and so does the deletion of a request that has its answer. When `stop` ends nothing else, its sender reads "Stopped." privately, and **Ready for review** still works.
- **PLN-54** The end of the last merge request ends it too, when the bot sees that it was merged, closed or deleted and no request is unfinished in the thread. A comment on GitLab does not count as one. While another merge request of the thread is open, the thread stays steerable.
- **PLN-59** A merge request that somebody reopens in the thread while the bot still looks at it as closed stays followed, and the thread stays steerable. What the bot read before the reopening ends neither.
- **PLN-55** Afterwards a change needs a mention again. That mention makes the thread steerable as soon as it works on code (PLN-52), also when it publishes nothing.
- **PLN-56** In a steerable thread a person's reply that is meant for the bot (REP-1) starts a run that can plan, change and publish code like a mention, in the name of its writer. This needs the channel's automatic replies. A reply that mentions another person or a group and not the bot starts a run that only reads; a quoted line does not count. So does the reply of an app. When such a run is tried again after the thread stopped being steerable, it only reads.
- **PLN-57** Beyond code such a run can do what any reply can (REP-14): it has no tools for cross-posts and reviews, and schedules and webhooks need a press.
- **PLN-58** In a channel with automatic replies the planning model knows that from then on everybody can steer with a plain reply. In any other it is told to ask for a mention. The result names whoever, other than the requester, changed the direction while it was built.

## Order or question
- **PLN-51** The model is told that a request to fix, change or build is an order, which it carries out, and that a question about a change, such as what it would take or whether there are alternatives, gets an answer and changes nothing. Alternatives that lead to different code are asked first, with the recommended one on top. Every other default it takes, and names under **I assumed** in its result (PUB-32).

## A message on a shown plan
- **PLN-31** Once somebody has answered a shown plan of a run, the next one of that run opens with the model's reply to that message, in at most 800 characters. A plan without it is not posted, and the model reads why. So a question gets its answer, and the plan can still be confirmed below it.
- **PLN-32** Below the reply the plan is repeated only when something changed that people see in its message, or one of its files, or its gaps (PLN-13), and when Slack never confirmed the post of the last one. Otherwise its goal follows with "The plan is unchanged: it stays exactly as you saw it.", or with "The plan you saw still applies. Only internal details for the implementation changed." The buttons are there each time. A confirmation takes the newest plan, and the buttons of an earlier one confirm nothing.
- **PLN-36** A message confirms a plan only when Slack has confirmed its post. One that comes before can only mean an earlier plan: it confirms nothing, and the model reads that it has to post the plan again.
- **PLN-33** When a message asks for no change, the model can propose the plan as `unchanged` instead of writing it again. That is the plan this run asked about last, and it is checked like a new one. If it does not pass any more, or has gaps it was not posted with, it goes back to the model, as often as any plan (PLN-13), which then has to write the whole plan. In a run that has asked about no plan it is refused, and so it is without a reply.

## What is checked before a plan counts
- **PLN-12** Every file, caller and check of the plan lies in a cloned project. Each change names the symbols it touches, or says why there are none, and each symbol that exists has a search text. If something is missing, the plan is refused, and the model reads everything that is wrong at once.
- **PLN-13** Each search runs over all cloned projects, on the files as they were cloned. Every file it finds must be named as a caller, and a caller that needs a change must be a change of the plan. Lockfiles, minified files and source maps do not count. Gaps go back to the model three times in a run; after that the plan goes ahead, and the model that carries it out reads them.
- **PLN-39** One `()` at the end of a search does not count, neither here nor in `find_references`: `greet()` finds what `greet` finds, so callers that write no brackets, as in a shell script, are found too. This holds for every search, whatever its symbol is, and also for a plan that is sent again as `unchanged`. A search with nothing else in it is refused like an empty one. Any other text, such as `greet(`, is searched as it stands.
- **PLN-14** A search that finds more than 25 files is too broad to list. The plan goes ahead, and the model that carries it out reads the number of files and the first 40.
- **PLN-15** A plan with a merge request is refused when it is known that the bot cannot publish it: the access token lacks the scope `api`, its role in the project is below Developer or it is no member, or the project is archived. The model reads the reason before any work is done.

## Models
- **PLN-16** The planning model explores and plans, the coding model carries the plan out. A channel without a planning model plans with its coding model, one without a coding model codes with its planning model, and one with neither uses the model for answers, which a vote can change for the thread (FBK-12). The effort is the same for all three.
- **PLN-17** When the planning model is not the one for answers, the answering model hands a request to change code over with `route_to_coding`, and otherwise answers as always. The planning model goes on in the same run and knows everything found so far. The thread stays with it until a plan ends.
- **PLN-18** When the coding model is not the planning model, it starts afresh with the original request and the whole plan, callers and notes included. It is not shown the exploration. Later requests of the thread go on from there.
- **PLN-19** What a run may still do does not depend on how long the planning took: from the moment its plan is in force it has the 150 steps and 60 minutes of RUN-16.
- **PLN-21** While a run works on a plan in force, the status message shows how far it is: the change with its number of files, the checks, the merge request. The model's own checklist does not replace this one.

## Create MR
- **PLN-22** An answer that names a concrete fix in code can carry the button **Create MR**. The model decides that with `offer_change`, also in a run that a message without a mention started and in the answer to an alert (PLN-30). When GitLab says that the access token lacks the scope `api`, no answer offers it. No answer in a [direct message](direct.md) has it (DIR-14).
- **PLN-23** Everybody who may use the bot in the channel can press it. That person becomes the requester of a new run, which carries out the change the answer describes and knows what was written in the thread since. The project in the answer was named by the bot, so **Allow changes** appears unless a person named it too (PLN-42).
- **PLN-25** An answer starts one run, however often and by however many people the button is pressed. Later presses get a private note.
- **PLN-26** A press starts nothing, says why privately and can be repeated later: while the bot works in the thread, while a question waits, while an earlier request that stopped can be tried again, when the channel cannot change code at the moment, and when a [budget](budgets.md) is used up.
- **PLN-27** There is no button in a thread that has a plan in force or a merge request, on an answer of a run that plans or codes, on that of a follow-up, a schedule, a webhook, a repair (WCH-16) or a comment on GitLab (MEN-3), and on a long answer whose file is missing.

## Limits
- **PLN-28** A plan has at most 20 changes with 6 symbols each and 8 checks. A larger one goes back to the model.

## Dropped
- A second run for each change of the model (D24). The run goes on with the other model, so nothing can get lost between the two, and the thread has one answer instead of three.
- A message that another model takes over. The answer names its model (RUN-8).
- An acceptance step of its own before the merge request. In 29 recorded runs it never found a defect, and half of them repeated a check. The plan says for the model how the result shows, and a check that ran before and after the change stands in the merge request with both results (PUB-10). What a script records in the browser goes into the merge request, too (SBX-37).
- A private note after a press of **Create MR** when the access token has lost the scope `api` since the answer. No answer offers the button without that scope (PLN-22), so this is rare. The plan is refused then (PLN-15), and the answer in the thread gives the reason.
- Refusing a plan with a merge request when only CI can run the checks of one of its projects. Such a change gets its merge request, which says that nobody ran the checks (PUB-10). Whether its pipeline contains them is not known.
