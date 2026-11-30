# Optimizely: discover the projects instead of configuring them

Status: In progress

## Summary

An `optimizely` instance lists its projects in a `projects` setting: one
`name projectId` line each ([optimizely-rest-api.md](optimizely-rest-api.md)).
The operator types names and IDs that Optimizely already holds, and a
deployment that wants the model to know what a project is for has to say it
somewhere else, such as a workspace prompt that reaches every channel.

The operator asked to remove the project configuration. The runtime lists the
projects the token can read, and the model sees Optimizely's own name and
description of each one.

Scope: the `optimizely` kind in contracts, admin, agent and cli-runtime, its
tests and docs. The read operations and their read-only bounds stay as they
are.

## Decisions and approach

- **Discovery in the readiness probe.** The probe reads
  `GET /v2/projects?per_page=100` and keeps projects with `status: active` and
  `is_flags_enabled: true`, sorted by name and then ID (by code unit, so the
  order does not depend on the locale). It reads each project's environments
  as before and skips a project whose environments answer `403` or `404`, or
  that has no environment, until 10 projects are kept. No readable project
  gives `no_projects`. The readiness detail says how many projects were left
  out, and says so when the listing filled its single page.
- **Names and descriptions come from Optimizely.** Control characters and
  runs of whitespace become one space. Names are capped at 64 characters and
  descriptions at 200, counted in code points. An empty name falls back to
  the ID. A call names a project by ID first, then by name; a name shared by
  two projects is refused with the list, so the model retries with the ID.
- **Descriptions reach the tool descriptions.** Whoever can edit a project in
  Optimizely now writes text the model reads in the tool descriptions, as
  flag descriptions already reach it in tool results. This is accepted:
  editing an Optimizely project needs project admin rights in the same
  organization, and the text is capped at 200 characters per project.
- **The token decides the scope.** Before, the admin could narrow a token to
  some of its projects. Now the token's user decides: a user with access to
  fewer projects narrows it. The project check on every call stays, against
  the discovered list instead of the configured one, in the agent and in the
  runtime.
- **Agent side.** The verifier takes the projects from the runtime's
  readiness report (it no longer compares them with the assignment). The tool
  descriptions list name, ID, description and environments. The empty search
  returns the same listing. The agent resolves the project against the list
  it qualified and sends the runtime its ID, so a re-probe in between cannot
  change which project a call reads.
- **Settings.** The kind has no settings. The admin clears a stored
  `projects` value once at startup, in one audited transaction
  (`tool.settings.normalize`), as it already removes retired tool kinds.
  `AGENTS.md` asks to drop compatibility code because the app is not live,
  but a deployment already runs this kind with a stored list, and the
  stricter validator would refuse that row.
  The validator still accepts and drops `projects`: the cli-runtime
  validates the admin's instance listing, and an admin pod of the old image
  sends it during the rollout. The compiled document no longer carries
  `projects`. The admin form shows a short note instead of the textarea.
- **Rollout order.** The coordinator refuses a compiled document whose
  Optimizely entry has a field it does not expect, and keeps the last accepted
  one. While the admin and agent pods run different images, the agent keeps
  its previous tool configuration; both run the same image after the rollout.
- **Out of scope:** reading pages past the first 100 projects, a project
  hash in the binding, per-project notes.

## Work

- [x] `optimizely-api.ts`: the `projects` endpoint, template and query keys.
- [x] `optimizely-provider.ts`: discovery, skip rules, `no_projects`, detail,
      calls resolved against the discovered list, description in the listing.
- [x] Contracts: no `OptimizelySettings`, `projects` accepted and dropped,
      no `projects` in the compiled tool entry; the coordinator document no
      longer requires it.
- [x] Agent: verifier and tool descriptions use the reported projects.
- [x] Admin: form note instead of the textarea, no parser, no compile field,
      startup cleanup of stored project lists.
- [x] cli-runtime: builds the provider from the token only.
- [x] Tests: provider (discovery, cap, skip, failures), API endpoint,
      readiness, read binding, admin kind and form, T3 fake upstream.
- [x] Docs: [optimizely.md](../docs/optimizely.md); the REST plan points
      here.

## Verification

- Deterministic, on `e0c0af6` (`main` `26031c9` plus this change, 2026-11-30):
  - T0 `typecheck:all`, `lint`, `knip`, `format:check`: clean.
  - Admin: the startup cleanup clears a stored list once (audit entry, one
    config version) and a second start changes nothing (`store.test.ts`).
  - T1 `test:packages` (Linux): green except one test in
    `coding-config.test.ts` ("explore with a read-only store"), which fails
    on `main` too.
  - T2 `npm test` (Linux): 8 of 8 files passed.
  - T3 `--suite tools` with images built from the branch: 20 records, no
    failure. The fake Optimizely API saw `GET /v2/projects` and then only
    project `1001` reads. The run needed the readiness retry of #76
    (`22f101c`), applied locally and not part of this change: without it
    the client gives up before cli-runtime listens, as on `main`.
- Read against the real API (2026-11-30): `GET /v2/projects?per_page=100`
  with an operator token returns the project objects with `id`, `name`,
  `description`, `status` and `is_flags_enabled`, which the probe uses.
- Live: pending (T5 after merge, see Open items).

## Rollout

Pending. A stored instance keeps working without an edit: the admin's first
start on the new image clears its `projects` value (one config version and
an audit entry). Take the usual `pg_dump` of the settings database first.

## Open items

- [x] T0 to T3 on the branch.
- [ ] Live check in a test channel: the tool description lists the projects
      with their descriptions, and a question that names no project picks the
      right one.
