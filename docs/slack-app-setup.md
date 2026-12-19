# Set up the Slack app

The adapter receives events over Socket Mode. The settings service handles
workspace installation over OAuth and stores each installation's bot token.
Use the [Slack app manifest](../deploy/slack-app-settings.json) as the source
for scopes, event subscriptions and interactivity.

## Create the app

1. Generate the manifest for the instance and create the app from it:
   `npm run -s slack:manifest -- --instance-dir <instance>` reads
   `ADMIN_PUBLIC_URL` and `SUPPORT_AGENT_INSTANCE` from its `.env.testing` and fills
   the OAuth callback and the app name (`--name` overrides the name). Paste
   it into **Create New App → From a manifest**, or into an existing app's
   **App Manifest** page.
2. Create one app-level token with the `connections:write` scope. Set the
   instance's private `SLACK_APP_TOKEN` for the adapter.
3. Configure `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and
   `ADMIN_PUBLIC_URL` on the settings service. The registered callback
   must be `<ADMIN_PUBLIC_URL>/slack/oauth/callback`. Keep all credentials
   in private instance configuration.
4. Keep the bot scopes of the manifest. `files:write` and `files:read`
   read attached inputs and attach [long answers](slack-files.md#long-answers)
   as `answer.md`. `chat:write.public` lets an approved
   [cross-post](cross-post.md) reach a public channel the bot has not
   joined. It is optional: an installation without it keeps every other
   feature and cross-posts only to channels the bot was invited to.
5. Keep Socket Mode and interactivity enabled. Subscribe to `app_mention`,
   `member_joined_channel`, `message.channels` and `message.groups`. The
   join event [turns a channel on](application-settings.md#add-a-channel)
   when the bot is invited, the message events support
   [automatic thread replies](thread-replies.md), and interactivity
   supports the private channel settings modal.

## Install and authorize

Provision the [application and its dependencies](production-recovery.md).
For a new settings store, create the first administrator by running
`node apps/admin/dist/cli.js create-admin <name>` inside the settings
container. The command prompts for the password.

In the settings service, open **Workspaces → Add to Slack** and pair the
workspace, then add each channel as described in
[Add a channel](application-settings.md#add-a-channel). A channel starts with
the workspace's [default tools](application-settings.md#default-tools); remove
the ones it should not use. See [authorization](authorization.md).

When changing app scopes, reinstall through **Add to Slack** in the
settings service so it stores the updated installation token. Run one
Socket Mode adapter per app.

## Verify

Mention the bot in an enabled channel and check the reply in that thread.
For the designated test deployment, use its own Slack app and the exact
[authorized sender and channel](testing.md#scenarios-and-suites). The
[live test setup](live-test-setup.md#3-create-the-slack-apps) describes the
separate harness sender app and how to register it.
