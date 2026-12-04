# Agent survives large publishes and never ends a run silently

Status: In progress

## Summary

On 2026-12-04 a sandbox coding run on a 13,303-file, 129 MB checkout finished its work and started publishing. The
staging `git fetch` of the base (`pack-objects` on `nproc` threads) and the per-file `git hash-object` loop held the
agent container at its 0.5 CPU limit. The Kubernetes liveness probe calls `/healthz`, which ran the full readiness
chain plus `operations()` (1–3.5 s idle). It passed its 10 s timeout three times, and kubelet restarted the agent. The
run lived only in memory. It was a plan-handoff run, which the agent presents itself, so nothing posted to its thread,
and its "Working…" status line stayed.

Goal: a coding run on a large repository is not killed by the agent's own probes while it publishes, and a run that
dies anyway does not leave its thread silent.

## Decisions and approach

- `GET /livez` answers `200` before the bearer check and does nothing else; Kubernetes liveness uses it, so a slow
  dependency or a busy publish never restarts the agent.
- `/healthz` and `/readyz` run the readiness chain only and answer `{ ok: true, runtime: 'native-answer' }`;
  `operations()` stays on `/native/status` (the drain survey's route).
- Publication git: `pack.threads=1` in the trusted git config, and every publication git process runs at nice 10.
- Logs: one line per publish phase (`manifest`, `capture`, `commit`, `push`: start, end with duration, failure) and
  one per finished tool step (`native tool step run_id=… tool=… ms=…`).
- On start, the agent presents each current request it had started before this process (within 6 hours) that has no
  delivery and no `cancel` or `notice:*` action: the existing one-shot `present` posts the failure notice once, or a
  retained answer once. Nothing uncertain is resent. A death between the notice receipt and its send loses that
  notice (accepted).
- Deliveries carry `runId`; the adapter deletes that run's status line after the post, so agent-presented runs
  (plan handoff, CI fix) lose their "Working…" line too. After an adapter restart the in-memory status map is gone
  and such a line stays (accepted).
- Deferred: aborting active runs on SIGTERM (needs cooperative cancellation through capture, blob staging and push);
  cheaper publication (batched blobs, objects through alternates); per-step resume.

## Work

- [x] `/livez`; readiness-only `/healthz` and `/readyz` (`apps/agent/src/application/server.ts`, docs)
- [x] `pack.threads=1` and nice 10 for publication git (`publisher.ts`)
- [x] Publish phase and tool step logs (`publish-project.ts`, `segment.ts`, `agent-service.ts`)
- [x] Startup recovery of interrupted runs (`agent-service.ts` `recoverInterrupted`, called from
      `startNativeApplication`)
- [x] `runId` on deliveries, status line cleared by the adapter (`agent-delivery.ts`, `native-application.ts`)
- [x] Tests: server routes, tool steps, git env, adapter status clear, T3 `application`
      `restart-posts-one-notice-for-an-interrupted-run`
- [x] Review fixes: resumed runs and retained answers are recovered, only cancel and terminal notices exclude a run,
      a second pass after 5 minutes, questions keep their status line

## Verification

- Deterministic, 2026-12-04, on `92fe2210` (Windows host, Linux-only tests and T3 in a Linux container):
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`), T1 and T2: pass, including the affected Linux-only tests.
  - T3 `application`: 91 records pass, including `restart-posts-one-notice-for-an-interrupted-run` (the restarted
    process presents every leftover interrupted run of the earlier phases once; a second pass posts nothing).
  - T3 `sandbox` (images `b185`): 34 records pass. T3 `backup` (image `b185`): 18 records pass.
- Gateway, local test instance (images from `92fe2210`), 2026-12-04:
  - `coding-sandbox.json`: passed, 7 model requests on `claude-5.5-sonnet`.
  - `coding-publish.json`: passed, 13 model requests on `claude-5.5-sonnet`; task MR with screenshot and the
    follow-up commit.
- Live (staging): pending deployment; the first large publish there is the acceptance.
- Evidence: local instance `artifacts/native-live/ba043b4b-…` (coding-sandbox), `708bc176-…` (coding-publish);
  T3 `artifacts/native/application/f191ade8`, `artifacts/native/sandbox/06ccdac6`, `artifacts/native/backup/1c42dfae`.

## Rollout

The deployment repository switches liveness to `httpGet /livez` in the pin MR of this change.

## Open items

- [ ] Deployment and the live check of a large publish
