# Opsgenie

People ask who is on call for a service, whom an alert reaches and whether
somebody is on it. The bot reads that from Opsgenie; what fired and why is in
Datadog. It never acknowledges, closes or pages.

## Connection
- **OPG-1** A connection needs only an API key.
- **OPG-2** The check says when the key is refused.
- **OPG-3** Every request is a read from `api.opsgenie.com`, although the key itself could write. Accounts in the EU region have another address and do not work.

## Who gets an alert
- **OPG-4** `opsgenie_routing` finds a team by the `@opsgenie-…` handle of a Datadog monitor, by the name of an integration, a team or a schedule, or by a word in a name or a team description, in this order and whatever the case. The first of these that matches decides.
- **OPG-5** When several teams match, the answer names up to five of them and nothing else. One that Opsgenie lists twice counts once. When none does, it says what to use.
- **OPG-6** For a team it returns the routing rules in the order they apply, with their conditions and times in words, the steps of each escalation they use, and the names of its enabled alert policies.
- **OPG-7** When an escalation hands over to another team, the routing of that team follows. Only one is followed; further ones are named.
- **OPG-8** It names who is on call in every schedule involved, now or at a time up to 90 days ahead. A time in the past is refused.
- **OPG-9** A schedule belongs to the team whose escalations use it. When that is not exactly one, the answer is only who is on call in it.

## Is somebody on it
- **OPG-10** `opsgenie_alert_status` takes the link of an alert, its short number, its ID or the alias Datadog gave it, and returns its state, owner, responders and last ten log entries with who did what and when. A link to another site is refused.
- **OPG-15** It also takes the short link in Opsgenie's Slack posts, `https://opsg.in/a/i/<account>/<alert-id>`, when it holds the full ID with its 13 digits at the end. The ID is read from the link; the link is never opened.
- **OPG-11** It never returns what the alert says. Notes, comments and details in the log are left out, and a notification is told without the name of the person's device.
- **OPG-14** What Opsgenie leaves out is unknown in the answer, never a no: whether an alert is acknowledged, whether a schedule is on, how long a step waits.

## People
- **OPG-12** People appear by the login Opsgenie shows. The tools tell the model to name them and never to mention or page them.

## Limits
- **OPG-13** A log entry has at most 300 characters and a name 200. An answer that is too large loses its last entries, and says that it was shortened.
