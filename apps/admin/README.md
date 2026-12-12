# Application settings

The admin service manages Slack installations, workspace/channel/member policy,
tool instances and credential bindings, model/prompt/channel settings, automatic
replies, channel commands and memory, accounts, API tokens and audit history.
The **Analytics** page (`/analytics`) shows usage and estimated cost from the
stored model call ledger. `/api/costs`, `/costs.csv` and the internal
`/internal/costs` ingestion endpoint serve and fill that ledger.

Login is required by default. Members can also sign in through an OpenID Connect
provider with the `ADMIN_OIDC_*` variables; they get the guest rights below under
their own email until an admin makes them admins on **Accounts**.
`ADMIN_PASSWORD_LOGIN=false` leaves single sign-on as the only way in. See
[Sign in](../../docs/application-settings.md#sign-in).

To allow anyone who can reach the HTTPS admin
ingress to view and edit operational settings, set `ADMIN_UI_LOGIN_REQUIRED=false`
on the admin service and redeploy. This includes changing Slack installations,
trusted senders, channel tool assignments and channel settings. Guest edits are attributed to
`ui:anonymous`, not to an individual. Accounts, API tokens, tool connections, MCP server edits and the deployment-wide MCP switch require a
local admin login at `/login`; API and internal service credentials are unchanged.
Remove the override and redeploy to reject guest browser sessions immediately.

Agent management and monitoring belong to Mastra Studio. Set the optional
`ADMIN_STUDIO_URL` to its public HTTPS origin to show a **Mastra Studio** link to
signed-in administrators. The value must have no credentials, path, query or
fragment. Empty or absent values hide the link. This is navigation only: the
admin service does not proxy Studio, authorize its users or ingest its telemetry.

The internal configuration API serves the compiled configuration and ETags.
The authenticated `/live` socket carries cost, configuration and audit
change notices. Pages offer a reload while retaining current form input.

Use `ADMIN_DATABASE_URL` for production PostgreSQL. Retained SQLite
installations keep their existing `ADMIN_DB` mount. Keep `ADMIN_STORE_KEY`
and `ADMIN_SESSION_KEY` when replacing the settings image. See
[settings deployment](../../docs/settings-deployment.md#postgresql).

Run bounded checks without a deployed instance:

```sh
npm run typecheck --workspace @support-agent/admin
npm run test --workspace @support-agent/admin
npx eslint apps/admin
npx prettier --check apps/admin
```

The preservation test generates a populated SQLite fixture and a key in a
temporary directory. It checks the schema, rows, configuration, and encrypted
credentials across two reopens. The database is created at test time.

The PostgreSQL acceptance test needs a fresh, disposable database named
`support_agent_settings_test`. Create an owner login for that database and a separate
login named `settings_test_runtime` that can connect and use the `public`
schema. The test provisions the schema, applies the runtime grants and
retains the resulting data for inspection. Supply those two fixture URLs as
`ADMIN_TEST_POSTGRES_OWNER_URL` and `ADMIN_TEST_POSTGRES_RUNTIME_URL`, then run
`npm run test --workspace @support-agent/admin -- test/postgres.test.ts`.
