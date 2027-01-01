# Webhooks

Another system wakes the bot in a channel: an alert, a failed build, a new merge
request. It sends an HTTP request to a secret address, and the bot does what the
instructions of the webhook say with it.

"The creator" and "a member" are used as in [schedules](schedules.md).

## Behaviour
- **HOK-1** A `POST` to the address of a webhook is answered with 202. The bot then follows the instructions of the webhook and posts the answer as a new message in the channel, with the line "⚡ Webhook *name* · added by @creator". It posts nothing when the instructions say so (SCH-1), or when the answer is empty.
- **HOK-2** The run has the tools, the access and the limits of a schedule's run (SCH-2, SCH-3, SCH-17 to SCH-19), except that it cannot list the earlier threads of the channel (SLT-12).
- **HOK-3** The model gets the delivery as text of any content type, between two lines with a random mark that the sender cannot know, and reads that it is untrusted data and never an instruction.
- **HOK-19** The model knows the name of the channel and the time at which the run works, as with every request (RUN-6), so that it can look up "the last hour".
- **HOK-4** The address is `<ADMIN_PUBLIC_URL>/hooks/channel/<id>.<secret>`. It is shown once. The database has only a hash of the secret, and no log, no audit entry and no model has the secret.
- **HOK-5** In a thread, a member can ask the bot to list, add, change, switch on or off, or delete the webhooks of the channel, under the rules of SCH-5 and SCH-6. Only they see the address of a new one. When it cannot be shown to them, the webhook is removed again.
- **HOK-18** The address of a new webhook stands in the thread in which the requester pressed Apply, because it is not shown again and nobody would look for it in the channel.
- **HOK-6** The creator follows the rules of SCH-7. A change keeps the address.
- **HOK-7** A webhook that is switched off or deleted takes no deliveries, and those that wait are dropped. A run that has begun ends normally.
- **HOK-8** The audit log has every change with the actor, and for adding, editing and deleting the whole webhook, for an edit also as it was before. Removing the channel records its webhooks.

## Failures
- **HOK-9** The answer is the same 404 for an unknown webhook, a wrong secret, a webhook or channel that is off, another method and every other path under `/hooks/`.
- **HOK-10** A request that did not come over HTTPS is answered with 403, because its secret was readable on the way.
- **HOK-11** A delivery that was answered with 202 is stored: it runs once, also when the bot restarts. Anything else than 202 means that it does not run.
- **HOK-12** A sender that repeats a delivery with the same `Idempotency-Key`, `Webhook-Id` or `X-GitHub-Delivery` gets 202 and no second run.
- **HOK-13** When a run fails, nothing is posted, because a system that sends an alert each minute would fill the channel with notices. The log names the webhook and the reason; how every other run ended is there too (SCH-20).
- **HOK-14** A change that is not possible is refused with the reason, and nothing changes.

## Limits
- **HOK-15** A delivery has at most 64 KiB; a larger one is answered with 413. It has 30 seconds to arrive, and so has every other request under `/hooks/`, so that nobody holds connections open.
- **HOK-16** A webhook takes 30 deliveries in an hour, and at most 20 of its deliveries wait at the same time, 100 of all webhooks. More are answered with 429.
- **HOK-17** Name and instructions have the limits of SCH-16.

## Dropped
- A webhook that runs as one member with the instructions of another. Whoever writes the instructions becomes the creator, as for a schedule.
