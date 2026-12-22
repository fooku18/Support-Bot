# Native deployment and recovery

Production runs the published image on Kubernetes; see the
[Kubernetes runtime](kubernetes-runtime.md). The stack in `deploy/compose.yaml`
runs the same services for test and replay instances.

## 1. Configuration and fresh provisioning

For a Compose instance, use `.env.example` as the native reference. Provide three private subnets, the
settings service configuration and secret-file references. The stack runs the
adapter, agent, CLI runtime, PostgreSQL, settings service and egress proxy.
Provide the HTTPS reverse proxy for the settings UI and the direct provider
connections in the deployment catalog. The model stub is for
test instances only: only `test:stack:up --model-mode stub` starts it. See the [live test setup](live-test-setup.md) for every
value.

Build or promote the exact `native-answer`, `adapter`, `cli-runtime`, `admin`
and `egress` images under the selected
`NATIVE_IMAGE_TAG`. Fresh PostgreSQL setup is a separate `native-provision`
maintenance operation. It refuses an existing native database/schema.
After a new image, dump the native database, then run `native-upgrade`
before the agent starts: it applies the framework's schema changes and the
[application migrations](database-migrations.md) to an existing sealed store.
See [native-answer.md](native-answer.md#storage-and-prerequisites).

## 2. Drain before stop or recreate

Drain the agent with the [deploy drain](native-answer.md#deploy-drain) before
replacing it: fence it and poll its authenticated native status as that
section describes. Missing or unreachable status blocks the drain. Suspended
questions remain retained and are reported separately. Fresh provisioning and
skipping the drain require explicit operator authorization. Stop/recreate is not volume removal. A failed drain requires
inspection; uncertainty is not permission to replay.

### Manual first rollout for an agent without a fence

An authenticated `POST /native/fence` returning 404 on the selected old pod stops the automated rollout. For the manual rollout:

1. Record the old pod name and UID. Leave its Deployment running. Scale the separate adapter Deployment to zero with graceful termination. The adapter disconnects Socket Mode and joins its pending work before closing the authority and delivery listener. If termination interrupts pending work, stop for inspection.
2. Inventory other clients that can reach the old agent with its service bearer token. This includes clients using `POST /agents/thread` to look up a thread and `/agents/start`, `/agents/followup` or `/agents/resume` to start work. Pause those callers or verify that they will stay inactive through replacement. Record any caller or access path you cannot account for.
3. On that same pod, poll the authenticated `GET /native/status` until `idle` is true. Stop for inspection if the pod changes, status is unavailable or delivery remains uncertain.
4. The old release can still start a handoff, restart recovery or a scheduled sandbox sweep. Its idle signal omits in-flight watch passes. For each external caller or internal work path that cannot be quiesced or verified, record the residual risk. Replacement stays blocked unless the operator explicitly authorizes proceeding with those recorded risks. A 404 or idle sample alone never authorizes replacement.
5. Record the operator's decision, drain evidence, deployed revision and rollback reference in the operator's notes, outside the repository. Restore intake after the replacement is ready.

### Rolling back CI fix retries

Before reverting to an agent that only recognizes unsuffixed CI fix IDs,
check for resumable retry runs. In the native store, identify retry requests
with `SELECT run_id, event_id FROM native_agents.requests WHERE event_id ~ '^ci-fix:.*:r[12]$'`.
Use their run IDs to check for open questions on the current agent. Have the
requester answer or cancel any such question on that version. The older agent
treats a suffixed continuation as an ordinary request and can resume it
without the watch, assignment and checkout restrictions of a CI fix.

A retry can also be reserved before a request exists. Inspect the agent
storage volume's `workspaces/<id>/watch/<slug>.json` files for a `fix.retry`
of 1 or 2. Let the current agent finish those watches. Repeat the drain,
stop the current agent, and recheck both the retained watch files and the
retry requests for resumable questions while the poller is stopped. Start the older image only after verifying that no retry
reservation remains and no retry question can resume. If a reservation
appeared during drain or a record cannot be verified, keep the current
image and reconcile it there. Preserve the watch files.

### Rolling back the web lookup policy

Migrations `0015-studio-web-access` and
`0016-studio-web-access-stays-private` only add
`native_agents.studio_web_access` and a trigger on it, so the previous image
runs on the migrated store and ignores them, as it ignores the `web-taint:`,
`web-clean:` and `web-url:` actions. The previous image has no web lookup policy. To
relax the policy without a rollback, set `WEB_LOOKUP_TAINT_MODE=log`.

### Rolling back `!fork`

Migration `0014-forks` only adds `native_agents.forks`, so the previous
image runs on the migrated store and ignores the table. It does not know a
fork's root. A request is anchored on the root when its Slack source is the
root itself: its stored message timestamp is the root's and the root is the
app's message, not the requester's. Every such run fails its authority
check on the previous image, for example:

- the fork's own first request, its Retry, Resume and re-answer;
- a scheduled follow-up the first request set up;
- Create MR on the first request's answer.

A request whose source is a person's own message in the forked thread, also
a typed `retry` there, keeps working, without the source background. Other
threads are unaffected. The previous image treats `!fork` as an unknown
command and answers with usage.

Before rolling back, check two more things:

- **Scheduled follow-ups.** The previous image cannot run a pending
  follow-up anchored on a fork's root. A one-shot follow-up then passes
  its grace period and is skipped, and a recurring one can miss
  occurrences. Look for pending rows in `native_agents.followups` whose
  `task_key` is a fork's `task_key` in `native_agents.forks`, and keep
  those whose request is anchored on the root: the request with the
  follow-up's `run_id` in `native_agents.requests` has
  `accepted->>'messageTs'` equal to the fork's `root_ts`. That covers the
  fork's first request and its Retry, Resume and re-answer runs, each with
  its own `run_id`. Run this check after the drain above finishes and the
  current agent is stopped, as for CI fix retries; an earlier check can
  miss a follow-up scheduled meanwhile. Decide about each one before
  rolling back.
- **Failed roots still in Slack.** The previous image does not enforce the
  failed-fork fence, so a failed fork's root that is still in Slack accepts
  ordinary requests there. Check every `native_agents.forks` row with
  `root_ts` set and `failed` set to anything but `destination_in_use`,
  whether or not `cleared_at` is set: `cleared_at` records that the adapter
  deleted the root, but it is not proof. Run this check after the drain above
  finishes and the current agent is stopped, as for the follow-ups. Look the
  root up in Slack and delete any that is still there before the old intake
  resumes.

### Rolling back a teammate's Create MR

When someone other than the message's author presses Create MR, the run's
request stores that author in `accepted.messageAuthor`. No migration is
involved. The previous image doesn't know the field, and its adapter
expects the presser to be the author, so it refuses every such run: an
answer to its plan or question, Try again, its handoff, continuation, CI
fixes, mentions, follow-ups and status messages. It fails closed. A run on
the presser's own message, such as a typed `retry`, keeps working.

Find these runs in the native store with
`SELECT run_id, task_key, event_id FROM native_agents.requests WHERE accepted ? 'messageAuthor'`.
Before the drain, have open plans and questions among them answered or
cancelled on the current version. After the drain above finishes and the
current agent is stopped, as for CI fix retries, repeat the query and check
three more things before rolling back:

- **Cut runs.** Look for one of these runs with a `preempted` action in
  `native_agents.actions` that has not been continued: no request has the
  `event_id` `deploy-continue:<run_id>`. The previous agent fails to
  continue it and records `continuation-refused`, after which a newer image
  doesn't continue it either. Start the current agent again, let it continue
  the run, and repeat the drain.
- **Scheduled follow-ups.** The previous image cannot run a pending
  follow-up of these runs, as for a fork's root. Find them with
  `SELECT f.id, f.task_key, f.due_at, f.cron FROM native_agents.followups f JOIN native_agents.requests r USING (run_id) WHERE f.state = 'pending' AND r.accepted ? 'messageAuthor'`
  and decide about each one.
- **Pipeline watches.** Inspect the agent storage volume's
  `workspaces/<id>/watch/<slug>.json` files for a `thread` with
  `messageAuthor`. The previous agent drops the field when it rewrites the
  file, and later CI fixes then stay refused also after an upgrade. Let the
  current agent finish those watches, or preserve the files.

## 3. Backup and restore

Use the [quiesced logical backup and fresh restore recipe](native-answer.md#quiesced-logical-backup-and-fresh-restore).
Retain whole framework/application schemas, bytes, ACLs and current external
authority. Restore into a fresh isolated destination, keep the
source fenced, inspect without inference/sends, and allow only a current
explicit authorized continuation. An old archive cannot prove that later
external effects did not occur. Use the restored environment for
inspection before allowing any explicit continuation.

`npm run test:native:integration -- --suite backup --image-tag <tag>` checks
this recipe against the image you deploy, with synthetic services.

## 4. Release gates

Current-source tests, image checks, exact dependency identities, scan results,
backup/restore evidence, actual provider and Slack acceptance and operator handover
are distinct gates. The default deployment provides the shared agent with
answers and read tools. Optional saved-artifact recovery stays disabled. Production rollout requires operator authorization.
Qualify a non-SQLite settings backend before production rollout.
Record verification and its live outcome before merge, and the deployed
revision, time, rollback reference and evidence before marking the release
done, in the operator's notes outside the repository.
