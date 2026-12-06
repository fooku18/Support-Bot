# Planning model

Status: In progress

## Summary

A channel has two model selects today: **Model** answers every request, and
**Coding model** takes code changes over ([coding-model.md](coding-model.md)):
with #155's early route the coding model plans and carries out a change
request. The operator wants to plan with one model (a strong one), code with
another and answer everything else with a third, and the admin card has to
say what each model does.

Scope: a **Planning model** select on the workspace and channel model cards,
next to **Model (answers)** and **Coding model**. It builds on #155's early
route (`route_to_coding`, `coding-route:<run>`, the route file and its
recovery) and #151's plan handoff; it adds no route of its own. Order:
#155, #158, #165, then this change.

## Decisions and approach

### Roles and inheritance

`resolveChannelModel(cfg, team, channel, phase)`:

| Phase      | Model                                                     |
| ---------- | --------------------------------------------------------- |
| `answer`   | Model (channel, else workspace, else the catalog default) |
| `planning` | Planning model, else Coding model, else the answer model  |
| `coding`   | Coding model, else Planning model, else the answer model  |

Planning and coding keys resolve channel, then workspace, in the compiled
document. A planning model falling back to the coding model keeps #155's
behaviour for every channel without a planning model: the coding model plans
and codes.

### Phase of a run (pinned at admission)

- `coding`: a `plan-handoff:` event, or a thread with a coding run or a
  `plan-handoff` action.
- `planning`: a `coding-route:` event while the planning and coding models
  differ, or a thread with a planning run or a `coding-route` action.
- `answer`: everything else.

A routed run is `coding` as under #155 when the planning model is the coding
model (always so without a planning model): its thread stays on the coding
model even if an admin sets a planning model later. The thread lookups run
only for other events and only when the channel has a planning or coding
model.

### Which runs route and hand off

- **Route** (`route_to_coding`): an answer run when the planning model is
  another model conversation than the run's own. #155 offered it to any
  non-coding run whose coding model differed.
- **Plan handoff** (`propose_plan` confirmation): a non-coding run when the
  coding model is another model conversation than the run's own (#151,
  unchanged). A routed planning run therefore hands its confirmed plan to a
  different coding model, and carries it out itself when the two are the
  same.

So with all three distinct: answer model, route, planning run proposes, the
requester confirms, plan handoff, coding run. With a planning model equal to
the answer model and another coding model, the answer model plans and the
plan handoff remains (no route).

The tool keeps its name; its description, the instructions, the routed
prompt, the forced step's message, the status line and `ROUTED_REPLY` now
name the planning model.

### Rejected options

- Switching the model inside a run at a step boundary: the policy hash pins
  the model, history can't cross providers (thinking and thought
  signatures), and budget and cache are per model (coding-model.md, C).
- A separate `start_planning` route beside #155's: the first draft of this
  plan. #155 already routes before the plan with a persisted, fenced handoff,
  the request's files and restart recovery; a second route would duplicate
  all of it.
- A classifier at admission: one more model call on every request, and a
  second place deciding what the answer model decides anyway.

### Accepted limits

- The policy hash covers the run's own model, not the other roles. An admin
  change of the planning or coding model between a run's segments can add or
  remove the route or the handoff for the rest of that run, as #155 already
  allows for the coding model.

### Storage, migration, contract

- Admin settings DB: `planning_model_assignments` (team, channel, model key,
  updated at; `''` channel is the workspace default), migration
  `0014-planning-model-assignments`, shaped like `coding_model_assignments`.
- Compile: `planningModelKey` on a channel entry only when a planning model
  applies (channel, else workspace); absent otherwise, so every document stays
  byte-identical until an admin sets one, for old and new agents. Contract
  `tool-kinds.ts`: `planningModelKey?: string`. No contract version bump.
- API: `PUT .../model` takes `planningKey` beside `codingKey`; audit as the
  coding key.
- Agent readiness checks the planning key as it checks the coding key.

### Admin UI

The model card (channel and workspace) shows three selects with help text:

- **Model (answers)**: "Answers questions, investigates and diagnoses."
- **Planning model**: Inherit (workspace default, else "the coding model,
  else the answer model"). "Explores the code and proposes the plan for a
  requested code change (sandbox coding). A different model than the answer
  model takes the request over in a new run of the thread."
- **Coding model**: Inherit (workspace default, else "the planning model,
  else the answer model"). "Carries out a confirmed plan. A different model
  than the planning model takes over in a new run of the thread."

### Delivery details

- **Model-change notice.** Runs admitted by a route or a plan handoff open
  their model conversation without the `:changed` mark, so neither they nor
  a follow-up after a failed routed run say "The selected model changed…":
  the previous answer already said who takes over. An admin's model change
  still shows it.

### YAGNI review (2026-12-06)

| Item                                           | Verdict      | Why                                                                                              |
| ---------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------ |
| Per-model effort                               | Defer        | One channel effort applies to all three; add when someone needs another level.                   |
| Own route (`start_planning`)                   | Drop         | #155's route does it with persistence, files and recovery.                                       |
| Renaming `route_to_coding`                     | Drop         | The name still reads as "hand the code change over"; a rename touches every route test for none. |
| Third distinct model in the live test          | Simplify     | Two models: answer and coding on the channel model, planning on `alternate`.                     |
| Status line under a routed run's plan question | Out of scope | #155's routed runs already leave it; a backlog item, not this change.                            |

## Tests (per tier)

- **T1 agent**: resolution per phase and inheritance both ways
  (`channel-model.test.ts`); the parser; the coordinator document with the
  field.
- **T1 admin**: migration upgrade, store round trip, compile inheritance,
  API `planningKey`, form labels and inherit texts, audit.
- **T3 `sandbox`**: #155's route cases now admit a `planning` run on the
  coder; a new case routes from the answer model to a third (planning) model,
  which proposes, is confirmed and hands the plan to the coding model, with
  no pending model-change notice.
- **T4**: the stub suite on the local `main` instance.
- **T5**: `coding-planning.json` (planning on `alternate`, answer and coding
  on the channel model: route, plan, plan handoff back) and #155's
  `coding-handoff.json` (coding on `alternate`; the harness sets the planning
  model to the same model, so the route goes there whatever the channel had;
  a `codingModel` scenario without a route step plans on the channel model
  and hands off).

## Rollout and rollback

Ships with the next digest bump after #155, #158 and #165. Migration `0014`
adds an empty table; the compiled document stays unchanged until an admin
sets a planning model. Rollback: revert the digest; the old admin's startup
recompile drops `planningModelKey`, the table stays and is ignored, and a
later run of a thread pinned to `planning` runs on the coding model again. A
routed run waiting on its plan question at the rollback resolves the answer
model on the old agent, so its question is withdrawn
(`execution_policy_changed_start_fresh`) and the requester asks again.

After release: #test-1234 plans with `opus`; Model and Coding model stay
`gemini-neon`.

## Work

- [x] Plan, YAGNI pass, review (Gemini Neon, first draft)
- [x] Admin: migration, store, compile, API, form, audit
- [x] Agent: contract, parser, resolution, phase pin, route and handoff
      conditions on #155, readiness, status line, notice
- [x] T3 sandbox vertical
- [x] Live harness (`planningModel`) and `coding-planning.json`
- [x] Docs
- [x] Review of the design on #155 (Gemini Neon): nothing blocking; fixed
      the phase of a routed run when planner and coder are one model, the
      harness's planning model for a handoff-only scenario, T3 checks of
      which runs get the route and a stale comment
- [ ] Rebase onto `main` after #165

## Verification

Pending.

## Open items

- [ ] Live check on staging after deployment.
