# Settings UI, accounts and API

Where administrators and their colleagues decide what the bot does: a few pages
rendered by the server, and the same decisions for scripts. What the settings
mean is in [settings](settings.md); this is about who gets in and what the pages
show.

## Signing in
- **UIX-1** Without an account nobody sees or changes anything: a page leads to the sign-in page and from there back to itself, every other request is refused. The UI is on when `ADMIN_PUBLIC_URL` names its public HTTPS address.
- **UIX-2** A password account signs in with its name and password. An unknown name, a disabled account and a wrong password get the same answer, never sooner than after 0.3 seconds, so that neither its words nor its time tell which names exist.
- **UIX-3** With the four `ADMIN_OIDC_*` settings people sign in with single sign-on. The first sign-in of a verified e-mail address from an allowed domain creates a member account.
- **UIX-4** Single sign-on is refused, with the reason in the log only, for an address that is not verified or of another domain, for a Google account that is not managed by an allowed domain, and for an answer that this browser did not ask for.
- **UIX-5** `ADMIN_PASSWORD_LOGIN=false` leaves single sign-on as the only way in. Turning a way in off, or removing a domain, ends the sessions that used it with their next request.
- **UIX-6** Signing out ends the session. Signing out everywhere, a new password and a disabled account end every session of the account.
- **UIX-7** Another website can neither change anything in the name of somebody who is signed in nor show a page in a frame.
- **UIX-8** Nothing but the health checks answers a request that did not arrive over HTTPS.

## Accounts
- **UIX-9** An administrator may do everything. A member sees everything except accounts and API tokens, turns channels on and off and changes a channel's settings and tools. In channels they are in, members also write skills (SKL-12), change schedules and webhooks (UIX-44), add the MCP servers an administrator opened to them (MCP-43) and trust bots there (UIX-56). Every other change of a member is refused, also when it is sent without the page, and the page does not offer it.
- **UIX-10** Administrators see all accounts with the way they sign in and their last sign-in, add password accounts as administrator or member, change the role of any account and disable or enable it. It counts from the account's next request. Nobody changes their own role or disables themselves.
- **UIX-54** An administrator sets a new password for a password account of somebody else, who has forgotten theirs. The new one works at once, also after failed sign-ins (UIX-38). It ends the sessions of the account and changes neither its role nor whether it is disabled. An account that uses single sign-on has no password to set.
- **UIX-11** `lumi admin <name>` creates an administrator, or makes an existing account one that can sign in again, and prints a new password once. It is the first way in and the way back in.
- **UIX-12** Everybody with a password changes it with the current one. A password is stored only as a scrypt hash.

## Workspaces
- **UIX-13** **Add to Slack** leads an administrator to Slack and pairs the workspace on return, with the installer or the administrator in the record. The link works once, in any browser, so a colleague who may install apps can use it; whoever gets it can add a workspace of their own, which the page says. It is offered when `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` are set. It asks for the scopes of [direct messages](direct.md) too (DIR-31).
- **UIX-14** A canceled or refused installation, one for a whole organization and one whose token does not belong to the workspace and the bot Slack names store nothing, and the page says why.
- **UIX-15** The channels of a workspace are the ones the bot is in and the ones with settings, the answering ones first. Each shows what it changes from the defaults, or that it is off, waits for an administrator or lost the bot.
- **UIX-16** When Slack does not list the channels, the page shows the last list with its age, or the channels with settings, and says so.
- **UIX-17** Turning a channel on asks Slack first: the bot has to be in it. Only an administrator turns on a channel that is shared beyond the workspace.
- **UIX-18** The defaults page holds the instructions, models and effort a channel starts from, the trusted bots with their names, and the switch for cross-posting. A save of the first three that a colleague overtook is refused like one of a channel (UIX-20).
- **UIX-50** The defaults page says when the Slack app lacks the scope `chat:write.public`: the bot then posts a summary only in channels it was invited to (XPO-13). It asks Slack each time it is opened (SET-40).
- **UIX-58** That question takes at most 2 seconds, with storing the answer. When Slack answers later, the page comes with what is known.

## Channels
- **UIX-19** The page of a channel says in one sentence when the bot answers there, with how many tools, which model and whose instructions. Its settings and its tools are saved apart. [Direct messages](direct.md) have one page for both (DIR-20).
- **UIX-20** A save that a colleague's change overtook changes nothing. The page then shows the current settings and keeps the instructions the person had edited.
- **UIX-21** Each kind with a connection is one choice, except MCP servers, which have a list of their own (MCP-34). A save writes only the tools the person changed, so one that somebody assigned meanwhile stays, and so does one whose connection is off.
- **UIX-22** A stored model that the deployment no longer offers is shown as such and stays until somebody chooses another.
- **UIX-23** A channel that waits because it is shared says so with what that means, and an administrator confirms it with one button.
- **UIX-42** Only an administrator changes the tools of a channel that is shared beyond the workspace, because people outside read what they find. That goes for every MCP server too, also one that members add elsewhere (MCP-43).
- **UIX-55** The settings page of a channel lists the untrusted bots that were recently ignored there (SET-35): the name from Slack or else the recorded one, the ID, the approximate count and when each was last seen, all shown as text (UIX-32). The button **Trust in this channel** adds the channel to the bot's entry among the trusted bots (SET-38). Without an ignored bot the list is missing.
- **UIX-56** Besides an administrator, a member of a channel trusts bots there and stops trusting them: someone who signed in with single sign-on, is in the channel and is a full member of the workspace, no Slack guest. In a channel shared beyond the workspace only an administrator does. Slack is asked for every change, and when it does not answer, nothing changes. Anybody else sees the lists with the reason in place of the buttons.
- **UIX-57** The settings page of a channel lists the bots that are trusted there. **Stop trusting** takes this channel out of the bot's entry (SET-39). A bot that is trusted in all channels has no such button, because only an administrator changes that, on the page of the workspace defaults.

## Schedules and webhooks of a channel
- **UIX-43** The pages **Schedules** and **Webhooks** list what the channel has: the name, whether it is on, as whom it runs, and for a schedule its times and its next run on the clock of its zone. The page of each one shows its instructions, changes it, turns it on and off and deletes it. A schedule can also run at once while it and its channel are on (SCH-9).
- **UIX-44** They are changed by administrators and by the members of the channel: people who use single sign-on and whose Slack account with the same e-mail address is in the channel at that moment. What such a person adds runs as them (SCH-7, HOK-6). Everybody else reads them, and the page says why not more.
- **UIX-45** An administrator enters the Slack user as whom a new one runs. That person has to be in the channel.
- **UIX-46** The address of a new webhook is on the page that follows, and on no other.
- **UIX-52** When that page cannot be made, or the browser is gone before it is sent, the webhook is removed again, as in a thread (HOK-5). Nobody could use it, and nobody would know its address.
- **UIX-47** Saving a schedule or a webhook that a colleague changed meanwhile changes nothing. The page then shows what holds now and keeps the instructions the person had edited. This also holds for the next save of a form that came back for another reason (UIX-51).
- **UIX-49** On these pages people have their name in Slack next to their ID, or the ID alone when Slack does not give it.
- **UIX-51** When Slack does not say whether somebody is in the channel, nothing is changed. The page gives the reason, and a form comes back with what was typed.

## Connections
- **UIX-24** The form of a connection is drawn from what its integration describes, with what each field must be. A stored credential is never shown, only that there is one.
- **UIX-25** A connection is checked at once when it is saved, turned on or when somebody asks for it, and its page shows the result. Without an answer of the service within 20 seconds it counts as not checked.
- **UIX-26** The list shows connections that do not work first, with the reason, and how many channels use each.

## Overview and record
- **UIX-27** The first page lists what keeps the bot from answering or using a tool: connections that are refused or lack their credential, channels that wait because they are shared, channels the bot was removed from, and [budgets](budgets.md) that are used up.
- **UIX-28** The audit log shows the latest 200 changes with who made them, when and what changed from what to what. Sign-ins, sign-outs and refused sign-ins of existing accounts are in it too. Changes of the settings of [direct messages](direct.md) are there for administrators only (DIR-32).

## API
- **UIX-29** A script uses `/api/` with a token that an administrator or `lumi token <name>` creates. It is shown once and stored as a hash, has the rights of an administrator, is named in the record and ends when it is deleted. A session of a browser is no token.
- **UIX-30** The API lists workspaces, changes trusted bots, cross-posting, defaults, connections, channels, their settings and tools, creates installation links and reads the record. Scripts depend on its addresses and names, so they stay as [operations](../docs/operations.md#api) lists them. A connection has the fields its integration describes. For MCP servers there is more (MCP-37).
- **UIX-31** An answer of the API that is not a success is JSON with the reason. A field it does not know is refused, never ignored.

## All pages
- **UIX-32** What a person, Slack or a service wrote is shown as text, whatever it contains.
- **UIX-33** Pages load only the style sheet that is part of the program and run no script, and the browser is told to allow nothing else.
- **UIX-34** A form that is refused comes back with the reason and what was typed, except credentials and passwords.
- **UIX-35** Removing, resetting and deleting ask first and say what is lost.
- **UIX-36** An error page says what happened without internal details; the log has them, without the query of the address.

## Limits
- **UIX-38** After 5 failed sign-ins for one name within 15 minutes that name is refused, also with the right password, until 15 minutes after the first of them or a new password by an administrator (UIX-54). At most 4 passwords are checked at a time, because each check is made expensive.
- **UIX-39** A session lasts 12 hours, a sign-in with single sign-on and an installation link 10 minutes. A password has at least 12 characters, the name of an account or token at most 64.
- **UIX-40** A request has at most 256 KiB, which holds the longest text of every form.
- **UIX-41** The list of channels is asked from Slack at most every 10 minutes, or every minute while Slack failed to give it or a channel that is on is missing from it. The name of a bot is asked every hour. Somebody who refreshes the list gets a new one at once.

## Dropped
- Using the pages without signing in. Changes would have no name on them, and anybody who reaches the address could turn channels on. Colleagues without single sign-on get a password account with the role of a member.
- A notice that an open page is out of date. A save on old settings is refused (SET-22), and an old list hurts nobody.
- A command palette, a switch between light and dark and a folding side bar. Every page is two clicks away, and light or dark follows the system.
- A command that fills the address and the name into the manifest of the Slack app. They are two edits by hand, and [operations](../docs/operations.md#slack-app) names them.
- Checking the signature of an ID token. It comes from the provider itself over TLS, for which OpenID Connect does not ask for the signature.
- `lumi` asking for a password on the terminal. It prints a generated one, which its owner changes.
