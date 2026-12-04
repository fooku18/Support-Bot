# New thread decider

Status: Human review

## Summary

With **Answer every new thread** on and a monitoring bot as a trusted
sender, every top-level post of that bot starts a run. Opsgenie posts each
step of an alert as its own top-level message: the alert, "X acknowledged
alert", "System closed alert", "System added note … to alert" and
"Escalation … added responder". In the first channel that used it, one
alert produced four runs: one useful triage, two "FYI noted" answers and a
second full triage of the same incident, because the note repeats the
alert's description. Over the channel's history, 266 of 365 Opsgenie roots
were such status updates.

The adapter now asks the [reply decider](thread-reply-decider.md) whether a
new top-level message needs an answer before it starts the run.

## Decisions and approach

- **Scope (operator, 2026-12-01):** extend the existing reply decider; no
  per-bot skip patterns and no change to the alerting integration.
- **Where:** the adapter's `reply` handler, after `nativeNewThread` accepted
  the message and before `intake`. Only channels with the setting on reach
  it; mentions keep the mention path and skip the model.
- **Fail open:** a model failure, a timeout or a message without text
  starts the run, as before this change. Unlike follow-ups, nobody
  will mention the bot on an alert at night, and the clef-flash pilot is
  documented for office hours only, so the decider may only remove answers.
- **Question:** one `choice` question, `reply` or `silent`. `reply`: a new
  alert, a problem report or a question. `silent`: a status update on an
  alert, named by who acted on it ("X acknowledged alert", "System closed
  alert", "System added note", "Escalation added responder"), or an
  announcement, greeting or thanks.
- **Input:** "An app" or "A person" (the event's `bot_id`) and the first
  120 characters of the readable message with whitespace collapsed. The
  whole message lets a note that repeats the alert's description pass as a
  new alert; the first line alone drops "Hi team,\n<question>".
- **Deadline 2 s** (follow-ups keep 5 s): the handler runs before the
  Socket Mode acknowledgement, and Slack redelivers an event it has not
  seen acknowledged after 3 s. A slow `silent` past that window would let a
  redelivery ask again and, on a failure, start the run it skipped. A
  timeout starts the run, as before this change. Calls from the cluster
  took about 1.5 s cold (thread reply decider evaluation).
- **Before authorization (Sol review, declined):** unlike follow-ups, the
  excerpt reaches the decider before the agent's admission checks (sender
  authorization, externally shared channels). The decider is an internal
  company service the follow-up path already uses, only channels an admin
  turned the setting on for reach it, and a pre-admission endpoint would be
  a protocol change for no user-visible gain.
- **Logging:** `new thread accepted|skipped reason= p= channel= message_ts=`,
  a warning when the decider is unavailable. No message text.
- **Configuration:** none new. The thread reply decider's variables turn
  both questions on.

### Evaluation (2026-12-01, clef-flash staging, from the office network)

Roots from #team-frontend-foundation-alerts as Slack search returns them
(attachment text, excerpts up to 1,200 characters), labelled by their
first words, plus synthetic person posts and other bot formats. Message
texts stay out of Git.

| Wording / input                                  | Sample (127) | Holdout (12)               |
| ------------------------------------------------ | ------------ | -------------------------- |
| Generic criteria, whole message                  | 38           | not run                    |
| "First words" criteria, whole message            | 105–107      | not run                    |
| Same criteria, first line only                   | 102          | not run                    |
| Named examples, first line only                  | 127          | 7 (greeting lines dropped) |
| Named examples, first 200 characters             | 125          | 12                         |
| **Named examples, first 120 characters (built)** | **126**      | **12**                     |

The sample is 25 alerts, 25 each of acknowledgements, closes and notes, 13
escalations and 14 person posts (English and German). The holdout is six
multi-line person posts that open with a greeting, Datadog-style
`[Triggered]`/`[Recovered]` posts, an incident card and its resolution, a
plain alert and a daily report.

On all 365 Opsgenie roots: 359 correct. All 117 closes, 27
acknowledgements and 13 escalations stay silent; 104 of 109 notes stay
silent and 5 still start a run; 98 of 99 alerts start a run. The missed
alert is a preview deployment's availability monitor (`p=0.498`).

### Unlabelled links (2026-12-03)

On staging the decider skipped two Opsgenie alerts in
#shop-explore_and_discover-alerts: "[Synthetics] Homepage works - DE"
(`p=0.238`) and "[Synthetics] Deals Page works correctly PL" (`p=0.286`).
The adapter flattens an alert's title line to `#353314: [P2] [Triggered]
<title> (https://opsg.in/a/i/…)`, so the link used about 70 of the 120
characters, and a monitor named after the healthy state read as a status
update. The evaluation above used Slack search text, which has no title
line, so it never saw that input. Both scores reproduce exactly offline.

- **Decision (operator, 2026-12-03):** keep the criteria and the 120
  characters; change only the input.
- **Change:** the start leaves out unlabelled links: `(url)`, `( <url> )`,
  `<url>` and bare `https://…`. Labelled Slack links `<url|label>` stay
  whole. Removing them as well let three "System closed alert" posts with
  problem-sounding titles start a run (`p=0.52–0.56`): their
  `<url|#id>` link had kept the title out of the window.
- **Cases rebuilt:** each Opsgenie alert gets the title line production
  sends, taken from an acknowledgement, close or note that quotes the same
  alert (86 of 99 alerts in the 365 roots, 22 of 25 in the sample; the rest
  keep the body only), plus the 20 roots of 2026-12-03 from the E&D alerts
  channel.

| Input                        | 20 E&D roots | 365 roots | Sample (127) | Holdout (12) |
| ---------------------------- | ------------ | --------- | ------------ | ------------ |
| Before                       | 15           | 360       | 126          | 12           |
| All links removed            | 16           | 363       | 126          | 12           |
| **Unlabelled links removed** | **18**       | **364**   | **127**      | **12**       |

With the change every alert starts a run (lowest `p=0.737`), and every
acknowledgement, close and escalation stays silent. Three notes that repeat
the alert's description still start a run (`p=0.519–0.527`, before: 7);
that is a separate item.

## Work

- [x] `createNewThreadDecider` next to the follow-up decider, sharing one
      Jev API caller (`apps/slack/src/reply-decider.ts`)
- [x] Adapter: ask before a new thread starts; log the decision
- [x] Tests: decider unit tests, adapter call site
- [x] Docs: `docs/thread-replies.md`
- [x] Review: Sol (GPT-6.2, 2026-12-01). Fixed: a type error in the log
      helper, the 2 s deadline against redelivery, fresh decider responses
      and the exact excerpt in the unit test, a mention with the decider
      configured, docs wording. Declined: an admission check before the
      model call (above). Open: incident cards whose generic top-level
      `text` precedes the distinguishing blocks would show the decider only
      the fallback; no channel with such cards answers new threads yet.
- [x] Live check on the test instance; T5 `--tools none`
- [ ] Live check after deployment: the next Opsgenie alert in the alerts
      channel starts one run; its acknowledgement, close and note start none
- [x] Unlabelled links left out of the start (2026-12-03), unit test with
      an alert's title line
- [ ] Live check after deployment: an alert named after the healthy state
      starts a run
- [x] Retry after a failed first call (2026-12-04): the adapter
      acknowledges the event and asks again with a 15 s deadline; only a
      second failure starts the run. See below.
- [ ] Live check after deployment: no lifecycle post is answered after a
      first-call timeout (`retrying after acknowledgement`, then
      `skipped after retry`)

### Retry after a failed first call (2026-12-04)

On 2026-12-04 11:32 UTC a "System closed alert" and a "System added note"
root in #team-search-engine-alerts both hit the 2 s deadline. Slack's
redelivery 3 s later timed out again, and both got an answer. Called from
the adapter pod afterwards, the decider answered `silent` for both
(`p=0.34`, `0.06`) in about 0.1–0.5 s. The service is sometimes slower
than 2 s, and the follow-up path timed out at 5 s twice the same morning.
In two days of adapter logs, 3 of about 28 messages sent to a decider
timed out.

- **Retry once, after the acknowledgement.** A first-call failure
  (timeout, network, HTTP status or malformed answer) returns `retrying`
  with a second call that has a 15 s deadline. The handler acknowledges the
  event right away, so Slack does not redeliver it, and the run starts
  when the retry answers `reply` or fails too. A redelivery that still
  arrives asks again; the service's event id keeps it to one run.
- **Not chosen:** failing closed for app posts (a decider outage would
  silence real alerts; 3 of 28 calls failed) and a longer first deadline
  only (Slack redelivers after 3 s, and the observed slow periods lasted
  more than 5 s).
- **Accepted loss:** after the acknowledgement Slack no longer redelivers,
  so an adapter restart during the retry or a failed run start loses that
  message's run (logged `new thread not started after retry`).

## Verification

- Deterministic (`8f21706`): T0 to T2 pass (`scripts/test.ps1` on the
  operator's machine; Slack 234 tests); T3 `application` passes, 86
  records.
- Live, test instance (`8f21706`, gateway mode, decider clef-flash,
  "Answer every new thread" on in the test channel, 2026-12-01): an
  unmentioned top-level "Felix Graf acknowledged alert #352540 …" got no
  answer within 90 s (`new thread skipped reason=decider p=0.066`); "Hi
  team,
  what is 17 times 3? …" was answered "51" in 5 s (`new thread
accepted reason=decider p=0.963`). The test sender is a person; the
  app label only changes the decider's first words.
- T5 (`8f21706`): gateway suite `--tools none` passes on the test
  instance (suite `511193ee`).
- Unlabelled links (`6c131b98`, 2026-12-03): T0 to T2 pass (Slack 287
  tests), T3 `application` passes (83 records), PR CI green. T5: gateway
  suite `--tools none --rerun` passes (suite `1cf361f2`,
  `answer-continuity`, 4 model requests). Live on the test instance, on a
  build of this change plus a dropped follow-up commit that does not touch
  alerts (`b2d48611`): the test sender bot posted an unmentioned
  `#900002: [P3] [Triggered] Homepage works - DE (https://opsg.in/…)` root
  with "The test failed …" below it, and the adapter logged `new thread
accepted reason=decider p=0.766` and answered.
- Retry after a failed first call (`67b926e3`, 2026-12-04): T0 to T2 pass
  (`scripts/test.ps1` on the operator's machine; Slack 297 tests), T3
  `application` passes in PR CI. Live on the test instance (gateway mode,
  decider clef-flash): an unmentioned `Felix Graf acknowledged alert
#900005 …` root was skipped (`new thread skipped reason=decider
p=0.021`). For an unmentioned "Hi team, what is 17 times 3?" the first
  call happened to time out (`retrying after acknowledgement
reason=retrying failure=timeout`), the retry answered 3.5 s later
  (`new thread accepted after retry reason=decider p=0.963`), and lumi
  answered "51". T5: gateway suite `--tools none` passes (suite
  `1da178fb`).

## Rollout

Adapter image only; no migration and no new configuration. Staging already
sets the decider variables.

## Open items

- [ ] Live check in the alerts channel after deployment
- [ ] Before turning on new threads in an incident channel: check its cards'
      raw payloads; if a generic top-level `text` hides the card's heading,
      give the decider the heading
