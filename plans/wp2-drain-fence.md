# WP2a bounded deploy drain

Status: Human review

## Summary

The wrapper needs to pause new admissions on the running pod while admitted work and delivery settle. Revision 9 assigns the owned lease and the idle signal to the agent.

## Decisions and approach

Each acquisition generates a fresh epoch. The agent measures 900 seconds from acquisition or successful renewal using its monotonic clock. The lease lives only in the agent process. Admission, restart recovery and sandbox sweep scheduling consult the same gate. A sweep remains admitted through the watch and task completion callbacks.

## Wrapper contract

Select one pod and record its name and UID. Use `kubectl exec` into that pod for every request to `http://127.0.0.1:9879`. Set `Authorization: Bearer <SERVICE_TOKEN>` from the pod environment and send POST bodies as JSON. Keep the token out of job logs.

| Request                    | JSON body                                                            | HTTP 200                                                                                                                                    | Conflict                                                                    |
| -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `POST /native/fence`       | `{"owner":"<CI_PIPELINE_ID>"}`                                       | `{"epoch":"<uuid>"}`                                                                                                                        | `409 {"error":"fence_held"}` for any live lease, including the same owner's |
| `POST /native/fence/renew` | `{"owner":"<CI_PIPELINE_ID>","epoch":"<uuid>"}`                      | `{"ok":true}`                                                                                                                               | `409 {"error":"fence_lost"}` for a missing, expired or mismatched lease     |
| `POST /native/unfence`     | `{"owner":"<CI_PIPELINE_ID>"}` or operator-approved `{"force":true}` | `{"ok":true}`, including when already unfenced                                                                                              | `409 {"error":"fence_held"}` when another owner holds the lease             |
| `GET /native/status`       | None                                                                 | Existing operational JSON plus `fence`, either `null` or `{"owner":"<CI_PIPELINE_ID>","secondsLeft":900}` with remaining seconds rounded up |                                                                             |

Poll every 15 seconds for `idle: true`. While fenced both `ok` and `accepting` are false, even on a successful status read. Renew every 60 seconds and once more after observing idle. Leave the lease held on success. Fail on any failed renewal or pod-exec failure. After 35 minutes, release the job's own lease and fail. A replacement process starts unfenced.

Invalid credentials return HTTP 401 with an empty body. Invalid lease request bodies return `400 {"error":"invalid_body"}`. An authenticated acquisition against the old release returns HTTP 404 with an empty body. Stop and use the manual first rollout procedure.

## Verification

- On base `504390a`, all three service regressions failed and the authenticated HTTP acquisition returned 404. See the [baseline T3 log](../artifacts/native/application/4383d1e3/boundary-shutdown.log) in the verification checkout.
- On the WP2a patch, the service tests passed with a synthetic monotonic clock and a held watch promise. The PostgreSQL application suite passed 93 records, including the authenticated lease lifecycle and admission refusals. See the [retained T3 summary](../artifacts/native/application/63a6b5f4/summary.json).
- T0 passed (`typecheck:all`, `lint`, `knip`, `format:check`). T1 passed 2,752 tests with two existing admin PostgreSQL tests skipped. T2 passed all 237 root tests.
- Live acceptance is BLOCKED because the designated test instance is excluded from this work order.

## Rollout

The first rollout requires the existing manual procedure. The wrapper can enable its drain job once the deployed agent serves the lease routes. Its final renewal leaves a bounded window before replacement. Operator review and rollout are pending.
