# Project status

This application is not live yet. Coding agents can treat it as a greenfield
project: nothing needs to be backwards compatible. Remove obsolete APIs,
configuration aliases and compatibility paths instead of
preserving them. Stored data is the exception (below). The testing and
evidence-retention rules below still apply.

# Stored data

A deployment holds live settings and native stores. Change a schema or stored
values only through a new migration, as
[database migrations](docs/database-migrations.md) describes; never edit a
released one.

# Planning, coordination and public content

- Plans, decisions, discussion and status live in Linear, one issue per work
  item in the **Coding Bot** project. Follow the [Linear skill](.agents/skills/linear/SKILL.md);
  the `linear` MCP server is configured in `.mcp.json` and `.codex/config.toml`.
- Backlog issues may have gaps; Todo issues are fully refined and ready to
  implement. Do not implement a Backlog issue: refine it first with the
  [refine skill](.agents/skills/refine/SKILL.md). A person agrees before an
  issue moves to Todo.
- Before planning or implementing a change, and again before merging or
  releasing, read its Linear issue and the latest comments, and search the
  project for overlapping work. Agents get no Linear notifications. When a
  comment relays a consequential decision, verify it with the responsible
  maintainer or operator before acting on it or recording it as settled. If
  Linear is unavailable, say so when the work depends on coordination.
- Keep credentials and internal evidence out of Git; evidence goes into the
  Linear issue.
- This repository is public: code, tests, fixtures, docs, commit messages,
  branch names, and pull request titles, bodies, comments and reviews are all
  published. Write them for an outside reader and use generic placeholders
  (`T0123456789`, `C0123456789`, `#alerts`, `example.com`, `group/project`,
  "a colleague") for deployment specifics: company names and domains, internal
  hosts and URLs, Slack workspace, channel, user and thread IDs, links and
  channel names, internal repository paths, people's names, alert, incident
  and Slack message content, and links to the deployment repository. Linear
  issue IDs and links are fine; the content behind them stays in Linear. Keep
  the specifics in the Linear issue or the operator's notes. Before each push
  and each pull request text, search the diff and the text for them.
- Drain production before stopping or recreating an execution service.
  Run `node scripts/deploy-preflight.mjs --env-file .env --wait-idle`.
  The deployment guard checks the drain receipt. `SUPPORT_AGENT_DEPLOY_DRAINED=1`
  requires explicit operator consent. See [deployment and recovery](docs/production-recovery.md).

# Shared skills and hooks

Maintain project skills in `.agents/skills/` and expose each skill to
Claude Code with a relative directory symlink under `.claude/skills/`.
Invoke a skill by name, for example `$linear` or `$refine KAU-123` in Codex and
`/linear` or `/refine KAU-123` in Claude Code.

Claude's `.claude/settings.json` and Codex's `.codex/hooks.json` register
the deployment guard and the Linear reminder in `.agents/hooks/`. The
reminder is a Stop hook: on a `kau-` branch with new work, it blocks the end
of a turn once and asks you to update the Linear issue. Run
`npx vitest run tests/integration/agent-config.test.ts tests/integration/linear-reminder.test.ts tests/integration/native-deployment.test.ts`
to exercise both configurations with synthetic input.

Codex enables hooks in `.codex/config.toml`. In a trusted checkout, use
`/hooks` in a fresh Codex session to review and trust the deployment guard
and the Linear reminder; Codex skips a new hook until you trust it.
Changed commands require renewed trust. See the
[Codex hook documentation](https://learn.chatgpt.com/docs/hooks).

# Feature development and verification

Use the [feature map](docs/feature-map.md) to find user journeys and their checks, and update the relevant entry when its entry point, checks or coverage boundaries change.

Read [docs/testing.md](docs/testing.md) before changing application behavior.

- The tests form a ladder, T0 to T5. Run T0 to T2 before every commit, T3 for
  agent, storage, policy, Slack intake or delivery changes, T3 `tools` for
  tool, egress or CLI-runtime changes, and the stub suite (T4) for stack or
  settings changes. Prove behaviour at the lowest tier that can prove it.
- Changes to Slack intake or delivery, task orchestration, context,
  inference, coding or publication need a passing gateway suite (T5) on the
  designated test instance before release. Until that is possible, record
  live acceptance as BLOCKED. Stub and synthetic tests never establish live
  acceptance.
- **Before you write, change or run a stub or gateway scenario, read
  [docs/live-test-rules.md](docs/live-test-rules.md).** It defines what tests
  may do with each test service and credential, the live-scenario gate and
  the evidence rules.
- These rules always apply:
  - Run live and stub tests, and any stack command for them, only against the
    test instance named by `.env.testing` and `.env.e2e`, with
    `npm run test:stack:up|ps|down`. Never against `.env` or production.
  - Never use production credentials or productive tools in tests.
  - An agent never types, reads, copies or prints a credential. Keep
    credentials out of logs, reports, commits and images.
    `E2E_SLACK_SENDER_TOKEN` lives only in `.env.e2e`.
  - A value marked `<operator: ...>` or a missing prerequisite is BLOCKED:
    stop and ask the operator. Never substitute a value or report a skip as a
    pass.
  - Never run a second Socket Mode adapter for the same Slack app.
  - The test instance rests in gateway mode. Run the stub suite with
    `--switch-mode`; if you switch modes by hand, switch back before you
    finish.
