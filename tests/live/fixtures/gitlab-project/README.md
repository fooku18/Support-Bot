# Live-test GitLab project fixtures

These files belong in the live-test GitLab project that `.env.e2e` names
(`E2E_GITLAB_PROJECT`, on its target branch `E2E_GITLAB_TARGET_BRANCH`), and in
no other project. The runner never writes them: an operator, or the
implementer preparing the test instance, commits them to the project once.
The support-bot repository's `docs/live-test-setup.md` describes the scenarios
that use them.

| File                | Purpose                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compose.yaml`      | One service on the sandbox's preloaded sentinel image (`support-agent/sentinel:1`, `pull_policy: never`, host networking), so a scenario can start a Compose stack in the coding sandbox without pulling from a registry.                                                                                                                                    |
| `ci/lint.yml`       | A `lint` job for merge request pipelines only. It fails when a tracked text file has trailing whitespace. Phase C (babysit) reuses it: a task MR's pipeline can be made to fail and be fixed.                                                                                                                                                                |
| `repository-rules/` | Rule files for `coding-rules.json`: a root `AGENTS.md`, `notes/AGENTS.md` and `.claude/rules/notes.md` (`paths: notes/*.md`). A sandbox run that writes under `notes/` must have the nested two shown before its write goes through, and the scenario checks that the reply carries the marker lines both rules require (it does not assert their position). |
| `plan-callers/`     | For `coding-plan-callers.json`: `lib/greet.sh` defines `greet`, `bin/hello.sh` calls it and `test.sh`, run from the project root, checks the output of `bin/hello.sh`. The scenario asks for a rename of a function called from another file, and the plan must list that caller.                                                                            |

Use the designated project’s default branch for `E2E_GITLAB_TARGET_BRANCH`, as the discovery scenario expects. Copy `compose.yaml` and the contents of `repository-rules/` (including its dot directory) and `plan-callers/` to that branch's root. Install `ci/lint.yml` as its root `.gitlab-ci.yml`. Create one lightweight tag, `bot-fixture-v1`, on the target branch head; `gitlab-discovery.json` asks for the project's tags and expects it. Keep the original trace fixture commit and the finished job named by `E2E_GITLAB_TRACE_JOB_ID`. Discovery reads that job by ID. The trace fixture can run on a separate ref when its trace needs renewal.

The coding branch's only job is the named, runner-only `lint` job. Its rule starts merge request pipelines. The failing pipeline exercises repair, then a successful job with the same name clears the item and allows the watch to mark the MR ready. An `include` or a job restricted to a different branch would leave an extra open item after the repaired pipeline passed.
