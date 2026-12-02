# Live-test GitLab project fixtures

These files belong in the live-test GitLab project that `.env.e2e` names
(`E2E_GITLAB_PROJECT`, on its target branch `E2E_GITLAB_TARGET_BRANCH`), and in
no other project. The runner never writes them: an operator, or the
implementer preparing the test instance, commits them to the project once.
The support-bot repository's `docs/live-test-setup.md` describes the scenarios
that use them.

| File           | Purpose                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose.yaml` | One service on the sandbox's preloaded sentinel image (`support-agent/sentinel:1`, `pull_policy: never`, host networking), so a scenario can start a Compose stack in the coding sandbox without pulling from a registry. |
| `ci/lint.yml`  | A `lint` job for merge request pipelines only. It fails when a tracked text file has trailing whitespace. Phase C (babysit) reuses it: a task MR's pipeline can be made to fail and be fixed.                             |

To install them, copy both files to the project's root, keeping `ci/`, and
add this to the project's existing `.gitlab-ci.yml`:

```yaml
include:
  - local: ci/lint.yml
```

The existing job in `.gitlab-ci.yml` stays: it is the trace fixture of the
`gitlab-discovery` scenario (`E2E_GITLAB_TRACE_JOB_ID`). The lint job runs only
in merge request pipelines, so pushes to the target branch don't run it.
