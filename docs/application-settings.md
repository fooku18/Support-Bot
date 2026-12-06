# Application settings and Mastra Studio

Use **Application settings** to control who can use the bot and which connected
services are available. Use **Mastra Studio** to try the shared agent and inspect their
execution, metrics, traces and logs.

| Task                                                                        | Where                                                             |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Pair a Slack workspace; enable channels                                     | Application settings                                              |
| Configure service instances and their credentials                           | Application settings                                              |
| Assign tools to a channel                                                   | Application settings                                              |
| Set a channel's model, additional instructions or answers without a mention | Application settings, or `@Support Agent !config` where permitted |
| Inspect configuration changes and Gateway accounting                        | Application settings                                              |
| Try the agent, answer an agent question                                     | Mastra Studio                                                     |
| Inspect execution timing, token usage, traces and safe logs                 | Mastra Studio                                                     |

The settings service remains the source of channel authorization and service
bindings. Studio uses those same settings; it does not grant extra permissions
or own another copy of the configuration. Credentials stay in the settings
store and credential-owning integrations. They are not entered into agent
instructions or exposed in Studio telemetry.

## Add a channel

1. In Slack, a channel member invites the bot with `/invite @<bot name>`. The
   channel appears under **Workspaces → \<workspace\> → Channels** only after
   that; use **Refresh from Slack** if the list is older than the invite.
2. Enable the channel there. The bot answers every member of an enabled
   channel.
3. Open the channel (its **Tools** page) and assign the tool instances it needs,
   one per kind. Instances are created on the workspace's **Tools** page.
   Without tools the bot answers from the thread and its instructions only.
4. On the same page, change the model, the channel prompt or **Answers
   without a mention** if the defaults do not fit: automatic thread replies
   are on, and answering every new thread is off.
5. Mention the bot in the channel. `@Support Agent help` lists available and missing tools. A settings admin can assign a ready instance on the channel’s **Tools** page in the settings console.

The workspace itself must be paired first
([Slack app setup](slack-app-setup.md)).

## Channel configuration

An authorized channel member can send `@Support Agent !config` to receive a private
configuration button. The modal changes the supported channel settings through
the same audited configuration service as the web console. Sending the command
does not start an agent or consume model tokens.

Turning off automatic replies stops new unmentioned follow-ups from starting
work. Turning on **Answer every new thread** makes each new top-level message
start work without a mention ([new threads](thread-replies.md#new-threads)).
Explicit mentions and commands remain available. Current authorization is
checked when settings are opened and saved, and when new agent work is admitted.

Agent templates and their baseline execution options are defined with Mastra in
code. Channel instructions and model choices are application-specific overrides.
Mastra Editor is not enabled as a competing configuration source. See
[Mastra's Editor guidance](https://mastra.ai/docs/studio/editor) and the
[development guide](development.md) for template ownership.

## Configuration retention

The settings database contains Slack installation records, channel settings,
tool assignments, encrypted credential records, accounts and configuration
history. Keep the same database and encryption and session keys when replacing
the settings image. Replacing an image does not require re-entering
configuration or reinstalling the Slack app.

For production, follow the [PostgreSQL backup and restore procedure](settings-deployment.md#back-up-and-restore).
For Compose (SQLite) deployments, keep `ADMIN_STORE_DIR` and use the
[admin snapshot script](../deploy/docker/admin-backup.sh).
Keep the encryption key separately in the protected instance configuration.

On **Costs → Channel**, the agent model estimate sums completed model steps during the selected UTC dates. The agent prices token usage with gateway catalog rates, or with public list prices for an exact upstream model match. A partial subtotal shows how many steps could be priced. Old attempts without step estimates remain unpriced. The estimate excludes the Slack reply decider and model-backed tools. Mastra Studio shows the sum for a fully priced generation when diagnostics are enabled.

See [Studio](mastra-studio.md) for telemetry access and privacy,
[Kubernetes credential configuration](settings-deployment.md#kubernetes-credential-configuration)
for Secret wiring, and [deployment and recovery](production-recovery.md)
for operational procedures.
