# Skills

A skill is a reusable instruction for one kind of task, such as how to triage an
incident. The model always sees what the skills of its channel are for, and reads
the whole text of one only when a task needs it, so a long procedure costs nothing
until then. Administrators keep a library for the workspace; a channel can have
skills of its own.

## Which skills a channel has
- **SKL-1** A skill of the library counts in all channels of its workspace, or only in those that chose it. Making it one for all channels ends the choices.
- **SKL-2** A skill of a channel counts only there. It stays there for good, and no other channel can choose it.
- **SKL-3** A skill that is turned off counts nowhere. The channels that chose it keep their choice and have it again when it is turned on.
- **SKL-4** Resetting a channel deletes its own skills and its choices, and the record names the skills. Turning a channel off and on keeps them. Deleting a skill ends the choices of it, and removing a workspace deletes all of its skills.

## In a run
- **SKL-5** With every request the model reads the slug and the description of each skill that counts in the channel, in the order of their slugs, below the channel's instructions, and that it should load one whose description matches its task. A description cannot leave its place there, whatever it contains. That holds for every run of the channel, whatever started it, except one that a comment on GitLab started: everybody in the project can read its answer (MEN-4).
- **SKL-6** `load_skill` gives the model the whole text of a skill by its slug, marked as this skill, and nothing in the text can end the mark. The model has the tool from its first step, but only in a channel with skills. A skill gives it no tool that it does not have without.
- **SKL-7** For a slug that does not count in the channel, the model reads which ones do.
- **SKL-8** A skill that was loaded counts for the later requests of the conversation too, until its text changes, it is turned off or deleted, or the channel no longer has it. From the next request to the model on, also in the middle of a run and in threads that loaded it long ago, the model does not get that text any more and reads that it has to load the skill again if it is still there.
- **SKL-9** Loading a skill counts as reading private data (TOL-11).

## Who decides
- **SKL-10** Everybody who is signed in sees all skills with their text. Only administrators write those of the library.
- **SKL-11** Everybody who is signed in chooses for a channel among the skills of the library, on the channel's page for tools. A save changes only the choices the person changed, so one that a colleague made meanwhile stays, and so does the choice of a skill that is turned off. For a channel that is shared beyond the workspace only an administrator chooses, as with its tools (UIX-42).
- **SKL-12** The skills of a channel are written by administrators and by its members: people who use single sign-on and whose Slack account with the same e-mail address is in the channel at that moment. Everybody else can read them, and the page says why not more.
- **SKL-13** Saving or deleting a skill that a colleague changed meanwhile changes nothing. The page then shows the current skill and keeps the instructions the person had edited.
- **SKL-14** The record of changes (SET-20) shows who created, changed, deleted or chose a skill, with the texts before and after.
- **SKL-15** The API reads and writes skills, those of a channel too, and the choices of a channel, with the paths and names of the TypeScript version.

## Failures
- **SKL-16** When Slack does not say whether somebody is in the channel, they can read its skills and write none, and the page gives the reason. A form that is sent then comes back with what was typed.

## Limits
- **SKL-17** A slug has 1 to 64 lowercase letters, digits and hyphens, starts and ends with a letter or digit, and exists once in a workspace, the skills of its channels included. A description is one line of at most 256 characters, a text has at most 8,000. What does not fit is refused with the reason, and the form keeps what was typed.
- **SKL-18** At most 16 skills count in a channel, because each request carries their descriptions. A change that would give any channel of the workspace more, also one that is turned off, is refused and names the channel.

## Dropped
- Ending a run whose skill changed, and starting the model's conversation in the thread afresh with a notice. The run goes on with the current text (SKL-8), so nobody has to ask again and the thread keeps what the model already found out.
- Withdrawing open questions in all threads of a workspace when a skill for all channels changes. The answer is still useful, and the model reads the new skill when it goes on.
- Leaving skills out of repairs of a pipeline. A repair works in the thread with its conversation, follows the channel's instructions, and its skills are the longer part of them.
- The limit of 50 skills in a workspace. It kept the compiled configuration below 1 MiB, and each skill of a channel took one place from everybody else.
- The limit of 6,000 characters for the list the model reads. 16 descriptions of 256 characters bound it as well.
- The roles `skills-<24-hex>` with a permission for each skill, and with them the limit of 64 different sets of skills in a deployment. A channel's skills follow from the settings, which are read again for each request to the model.
- Who created a skill, when, and who changed it last, as fields in the API. The record of changes says it.
- Choosing or editing skills in Slack. It never could; `!config` leads to the pages (CMD-12).
