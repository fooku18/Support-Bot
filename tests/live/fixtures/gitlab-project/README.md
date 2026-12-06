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
| `plan-callers/`     | For `coding-plan-callers.json`: `lib/greet.sh` defines `greet`, `bin/hello.sh` calls it and `test.sh` runs it. The scenario asks for a rename of a function called from another file, and the plan must list that caller.                                                                                                                                    |

To install them, copy `compose.yaml` and `ci/` to the project's root, copy the
contents of `repository-rules/` (dot directory included) and of `plan-callers/` to the project's root, and
make three changes to the project's existing `.gitlab-ci.yml`:

- allow merge request pipelines next to the target branch's own, in its
  `workflow:` rules:

  ```yaml
  workflow:
    rules:
      - if: $CI_COMMIT_BRANCH == "main"
      - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  ```

- give the existing job, the trace fixture of the `gitlab-discovery`
  scenario (`E2E_GITLAB_TRACE_JOB_ID`), its own rule so it still runs only on
  the target branch: `rules: [{ if: $CI_COMMIT_BRANCH == "main" }]`;
- include the lint job:

  ```yaml
  include:
    - local: ci/lint.yml
  ```

Task branches (`support-agent/…`) then run no branch pipeline; their merge
requests run the lint job. Commit the change with `[skip ci]`, so the
target branch's pipeline doesn't run again for it.
