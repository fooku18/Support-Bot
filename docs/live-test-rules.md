# Live and stub test rules

Read this before you write, change or run a scenario for the stub suite (T4)
or the gateway suite (T5). [testing.md](testing.md) explains how to run them;
[live-test-setup.md](live-test-setup.md) explains how to set up an instance.

## Where tests run

- Live and stub tests run only against the test environment: the application
  values in `.env.testing` and the harness sender in `.env.e2e`, on the
  Compose project named by `.env.testing`'s `COMPOSE_PROJECT_NAME`. Never run
  them, or any stack command for them, against `.env` or its project.
- Start, inspect and stop the test instance only with
  `npm run test:stack:up|ps|down`, or the driver's `--switch-mode`, which runs
  the same commands. `.env` and `.env.testing` carry the same variable names
  as `.env.example` (`npm run env:parity`); only values differ.
- Stub mode (`npm run test:stack:up -- --model-mode stub`) runs the stack with
  the `model-stub` service with a synthetic Messages route. The flag selects
  this route for that start and mounts no provider credentials. Stub results
  are deterministic qualification, not live acceptance: report them as stub
  results and keep live acceptance BLOCKED until a gateway-mode run passes.
- The test instance rests in gateway mode. Run the stub suite with
  `--switch-mode`, which switches to stub mode and back. If you switch by
  hand, switch back before you finish; if a switch back fails, tell the
  operator the instance's state and the commands that restore it.
- The tooling does not compare the test environment with production. Before
  running live tests, check yourself that `.env.testing` shares no Slack app
  token, `GITLAB_HOSTS` or `ATLASSIAN_SITES` host with production. The Slack
  workspace may for now be shared with production; use the test app and test
  channel only.

## What tests may do

The test environment's credentials and targets are authorized for bounded
feature testing without renewed permission. Stub and gateway runs follow the
same rules, except where a rule says "stub suite only".

- **Slack:** post only as the sender in `.env.e2e` (registered as the test
  installation's test sender in the test settings service), in its registered
  channel (`E2E_SLACK_CHANNEL_ID`), within `E2E_SLACK_TEAM_ID`.
- **Cross-posts (the one Slack exception, manual check only):** the test
  app may post an approved [cross-post](cross-post.md) from the registered
  test channel (`E2E_SLACK_CHANNEL_ID`) to two more channels:
  `E2E_SLACK_CROSS_POST_CHANNEL_ID` and `E2E_SLACK_CROSS_POST_CHANNEL_ID_2`
  in `.env.e2e`. The operator designates them: public channels of
  `E2E_SLACK_TEAM_ID` that are not shared outside the workspace and are not
  the workspace's general channel. The test app has not joined the first and
  is a member of the second, which the operator invites it to. For this check
  the test workspace's **Cross-posting** switch may be on; turn it on only
  through the test settings service and off again right after the check. Each
  post needs a person's own **Post** click in the test channel (the harness
  sender is a bot and is never offered the tool), and one click posts one
  top-level message in each channel the card shows. Before the click, the
  person checks that the card shows no other channel. A described set
  ("all channels where you are a member") can show others: the person
  unticks every channel except the designated ones in **Change channels**,
  saves and checks the card again, or presses **Cancel**. Never post anywhere
  else, never join, leave, edit or delete in those channels, and keep their
  messages as evidence. No stub or gateway scenario cross-posts; a private
  destination where the bot is a member stays covered by unit tests only.
- **Own messages (stub suite only):** a scenario may edit or delete a message
  the test sender posted in the same run, to test edit and delete handling.
  Record the message's timestamp and content hash in the report before
  changing it. Never edit or delete any other message.
- **Test channel tools (both suites):** through the test settings service's
  API (`E2E_ADMIN_TOKEN`), the driver may assign and unassign the
  workspace's existing tool instances in the test channel. In the stub suite
  it only unassigns: no stub scenario uses a tool. Read the exact prior
  assignment first and restore it at the end of the scenario, also after a
  failure or an interrupt. The report records both states. When the restore
  cannot be confirmed, the run fails and names what to restore by hand.
  Never create, edit or delete a tool instance, and never read or send a
  credential.
- **Test channel settings (stub suite only):** through the same API, a
  scenario may also change the test channel's enabled flag, model, prompt and
  monthly budget (only to `0` and back), with the same read, restore and
  report rules.
- **Tool credentials** live in the test settings service's tool instances.
  Only the operator enters them; an agent never types, reads or copies a
  credential. The hosts they may reach are `.env.testing`'s `GITLAB_HOSTS`,
  `ATLASSIAN_SITES`, `DATADOG_SITES` and `CLOUDFLARE_HOSTS`, plus the fixed Opsgenie API host. Only gateway
  scenarios use them: a stub scenario takes no tool
  (`stub_scenario_needs_no_tools`), and tool reads without a model are T3
  `tools`, against synthetic services.
- **GitLab:** read-only through the test GitLab instance assigned to the test
  channel. Its token is scoped to the test group. Assert only facts of the
  test projects named in the scenario fixtures.
- **GitLab writes (the one exception, gateway suite only):** the coding
  publication scenarios (`coding-publish`, `coding-babysit`, `coding-review`) may let the
  agent create and update its task merge request, upload a screenshot or
  video to it and push its task branch (`support-agent/<workspace>`), also
  from the fix run of its pipeline watch (`coding-babysit`: the same task
  merge request, never a new one), and the fixture setup may push the test
  project's fixture files and create its one fixture tag (`bot-fixture-v1`). The merge request pipelines these pushes start
  run the fixture's own jobs. Only in the one live-test project named
  by `.env.e2e`'s `E2E_GITLAB_PROJECT`, which the operator chose for these
  writes; it is not the deployment's test project. Never merge, close or
  delete anything, never write to the target branch outside the fixture
  setup, and never write to any other project. The writes are evidence: keep
  them.
- **Review comments (manual check only):** in a person's own review request
  from the test channel, after that person's own **Start review** click, the
  bot may comment on a merge request of the project in `.env.e2e`'s
  `E2E_GITLAB_PROJECT` ([review comments](gitlab.md#review-comments)). Name
  only merge requests of that project on the card. The comments are evidence:
  keep them. No stub or gateway scenario posts one: the harness sender is a
  bot and is never offered the tools.
- **Atlassian:** read-only through the test Atlassian instance (the test site,
  scoped Jira and Confluence read tokens) only. Never use an unscoped or MCP
  token, and never write to Jira or Confluence. Assert only the fixture facts
  recorded in the scenario files and `.env.e2e` (see [atlassian.md](atlassian.md)).
- **Datadog:** read-only through the test Datadog instance (a PAT or SAT with
  `mcp_read` plus read scopes only). Use a dedicated test token scoped to test data. Never use a token with `mcp_write` or any `*_write` scope,
  or any API or application key, never write to Datadog, and assert only
  structure (query, tool call, counts), never production log content (see
  [datadog.md](datadog.md)).
- **Cloudflare:** read-only through the test Cloudflare instance (an API token
  with Read permissions only; no Edit permission, never the Global API Key).
  Use a dedicated test token scoped to approved test resources.
  Never write to Cloudflare, and assert only structure (query, tool call, row
  presence), never traffic values or zone content. The current scenario checks token status only. Readiness requires a visible approved zone (see [cloudflare.md](cloudflare.md)).
- **Opsgenie:** read-only through the test Opsgenie instance, with a key the
  operator approved for tests (preferably an API integration key with read
  and configuration access only). The kind sends only `GET` requests to a
  fixed set of read endpoints, whatever the key allows. Never write to
  Opsgenie, and assert only the tool call and the schedule name in
  `E2E_OPSGENIE_SCHEDULE`, never people, alerts or other account content
  (see [opsgenie.md](opsgenie.md)).
- **Slack tool:** the test app's bot token through the test settings
  service's Slack instance only. Look up only the fixture user named in
  `.env.e2e`. The current scenario only looks up a user. Never list the
  directory. Any authorized search is limited to a scenario's fixture phrase
  in public channels only (see [slack-tool.md](slack-tool.md)).
- **Model:** only the direct provider route and model in the designated
  test instance's `MODEL_CATALOG` with operator-provided test credentials,
  or the instance's `model-stub` in stub mode. The operator preselects the
  model through the test channel's assignment or inherited default. Use
  `--model-key` for a preselected non-default route. The gateway suite
  verifies the selection before posting and checks it against the recorded
  attempts. It never edits the channel's model assignment.

The standalone [remote MCP L2 instance check](testing.md#remote-mcp-instance-checks)
is the one exception to the stub suite's tool rule. It requires owner approval,
the designated MCP test instance and one depth-one org-chart read. It records
structural evidence only. The default stub suite continues to run without tool reads.

## Writing scenarios

- Prove behaviour at the lowest tier that can prove it (see
  [the ladder](testing.md#the-test-ladder)). A stub scenario only covers what
  needs the real stack and the Slack test app, never a tool; a gateway
  scenario only what needs a real model or a real tool service.
- Gateway scenarios must pass [the live-scenario gate](testing.md#the-live-scenario-gate-t5):
  they need a real model, cover nothing another gateway scenario covers
  (extend a thread before adding a scenario), stay cheap (fewest turns,
  deployment default or an operator-preselected model for route acceptance,
  no web tools unless tested), assert
  service-dependent facts, and declare `covers` and `budget`. Do not rerun a
  scenario that passed unchanged; a suite skips it unless `--rerun` is given.
- Tool scenarios assert facts that depend on the service or the search. A
  scenario that only asserts structural reply text is underspecified.
- New CLI and web integrations need the binary and credential qualified
  before live enablement.
- A value or fixture marked `<operator: ...>`, or a missing one, is BLOCKED:
  stop and ask the operator instead of substituting a value. Missing
  designated credentials or approved targets are BLOCKED, never a skip.
- For bot-authored tests, register the sender's bot ID and channel ID as
  the test installation's test sender in the test settings service
  (empty in production). Keep the exact sender and workspace and channel
  restrictions; never allow arbitrary bots or the app itself. See
  [live-test-setup.md](live-test-setup.md).

## Evidence

- Retain test messages, reports and task state as evidence. Do not delete
  messages, reset volumes or clean remote artifacts as an implicit part of
  testing. The exceptions are the own-message step
  above, whose snapshot the report keeps, and the test instance's static
  coding sandbox: scratch space the driver empties before each sandbox
  scenario and records as `sandboxReset` (its evidence is the thread, the
  report and the run's receipts).
- Report the command, the model mode, the scenario or suite, the outcome and
  the report and Slack links. A missing prerequisite is BLOCKED, never a
  passing skip.
- Live evidence covers the tested scenarios only. Do not call a feature
  E2E-verified when only unit tests, fake services, the stub or an older
  image were tested. Add regression cases for failures found.
- Keep credentials out of logs, reports, commits and container images.
