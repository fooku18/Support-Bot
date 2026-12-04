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

## Verification

- Deterministic: pending.
- Live: pending.

## Rollout

The deployment repository switches liveness to `httpGet /livez` in the pin MR of this change.

## Open items

- [ ] T0–T2, T3 `application`, T5 gateway run
- [ ] Deployment and the live check of a large publish
