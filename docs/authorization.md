# Authorization

The settings service decides which Slack workspaces, channels and members
can use the bot, and which tools are available in each channel. Slack
messages, model output, repository files and skills cannot change those
permissions.

## Workspace and channel access

1. Pair the workspace through **Workspaces → Add to Slack**. Only an
   administrator can create the install link, and a paired workspace is
   served. See [Slack app setup](slack-app-setup.md).
2. Invite the bot to the channels it should serve. The invitation enables
   the channel, except a channel shared beyond the workspace, which an
   administrator enables in the settings service. Every member of an enabled
   channel may use the bot there. The app checks current Slack channel membership as well as the
   application policy.
3. A channel starts with the workspace's
   [default tools](application-settings.md#default-tools): every kind with an
   enabled connection and the remote MCP servers with **Give to new channels**
   on. Remove the ones a channel should not use on its **Tools** tab; only
   administrators remove or add MCP servers there, except those opened with
   **Channel members can add this server**. A channel shared beyond the
   workspace gets no default tools; an administrator assigns its MCP servers by
   hand.

Both U- and W-prefixed Slack IDs can appear in Slack's membership roster.
The installation and actual channel membership determine access. Incomplete
membership or unknown sharing status fails closed where source authority is
required, including file transfer. The live harness has a separate exact
trusted sender restriction described in [testing](testing.md).

The application and adapter synchronize the compiled settings document.
The application requires validated configuration before admission.
An unavailable settings service can delay policy updates. Current
membership, source and policy checks guard provider dispatch, service calls
and delivery. Changes to authority do not erase existing
messages or confirmed effects.

The bot posts only in channels it is a current member of. After it is
removed from a channel, answers, status messages, files, command receipts,
and webhook and schedule posts there are refused. The one exception is the
destination of an approved [cross-post](cross-post.md): with the optional
`chat:write.public` scope, it can be a public channel of the workspace the bot
has not joined. An administrator turns cross-posting on for the whole
workspace, where it applies to every enabled public source channel, and every
cross-post waits for the requester's own **Post** click.

The original requester owns the [current thread's controls](agent-progress.md).
An authorized channel member can start a new request with an explicit
mention. An ordinary reply continues work only under the
[automatic reply rules](thread-replies.md).

## Admin service

The service stores installed credentials and policy in its settings database.
Keep its database connection, session key and credential encryption key in
private instance configuration. See [settings deployment](settings-deployment.md)
for PostgreSQL and Compose (SQLite) deployments. Follow
[application settings](application-settings.md) for the admin and Studio
responsibilities.

### Ingress

Terminate HTTPS at the reverse proxy and forward the admin origin to the
service's private port with `X-Forwarded-Proto: https`. The settings deployment
retains the ingress labels and network identity. The public admin origin
must match the Slack OAuth callback. Application, tools and PostgreSQL
endpoints remain private. Forward neither internal settings routes nor the
agent's authenticated operations endpoints to the public internet.

## Tools

Create instances on the workspace's **Connections** page, check readiness and
assign them per channel. The settings and CLI runtime hold credentials
outside model context.

| Integration                         | Channel configuration                                                                  |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| [GitLab](gitlab.md)                 | Scope the token to the projects the channel may use; there is no allowlist.            |
| [Jira and Confluence](atlassian.md) | Set the site and cloud ID and use scoped read-only credentials.                        |
| [Datadog](datadog.md)               | Use a PAT or SAT with `mcp_read` and required read scopes.                             |
| [Cloudflare](cloudflare.md)         | Use an account or zone-scoped Read token.                                              |
| [Slack](slack-tool.md)              | Reuse the installed workspace bot token for linked messages and lookup.                |
| Web search                          | Assign the provider search tool. Requests use the selected model connection.           |
| Web fetch                           | Assign the read tool and enable the page reader.                                       |
| [Optimizely](optimizely.md)         | List the projects (name and project ID) and enter an Optimizely API token. Reads only. |
| [Opsgenie](opsgenie.md)             | Enter an Opsgenie API key. Reads routing, on-call and alert responses only.            |
| Code Mode                           | Assign it next to read tools.                                                          |

Service endpoints and allowed names are bounded by the deployment
configuration. A ready tool in another workspace or channel does not grant
access. Web fetch uses the public-only egress boundary. The target receives
no private service credentials. Provider search authority is checked at
dispatch.

## Model and instructions

Channel settings can choose an available model and standing instructions.
Channel values take precedence over workspace defaults, with the deployment
default as the final model fallback. Use the settings UI or the authorized
[channel commands](channel-commands.md). Model instructions do not alter
the compiled permissions.

Only administrators change the workspace defaults (instructions and model) and
the list of trusted bot senders there, remove a workspace or reset a saved
channel. Single sign-on members and guests get `403` for those requests; they
can still turn channels on and off and change a channel's own settings. See
[workspace defaults](application-settings.md#workspace-defaults).

A member trusts a bot, or stops trusting it, only for a Slack channel they are
in, with the same Slack checks as for an MCP server opened to channel members:
signed in with single sign-on, a full member of the workspace, and a channel
that is not shared beyond it. A trusted bot's message is a request with the
channel's tools, as if a person had written it. See
[trusted bots](application-settings.md#trusted-bots).

Check changes to these boundaries using the
[designated test configuration](testing.md). Preserve the audit trail and
use retained evidence to distinguish a verified effect from an attempted one.

## Remote MCP servers

Each saved channel assignment grants a per-server role `mcp-<server ID>`. The permission is `mcp.use`, the resource type is `mcp`, and the resource ID is the bare server ID. The agent and Studio check this grant for both description and invocation, including the equivalent Code Mode functions. Runs pin the server binding and catalog hash and recheck them at execution and on resume. Revocation or schema drift can refuse a read during an active run.

Configure permissions in the workspace. Administrators assign servers to channels, on the **Tools** tab of the channel page or with an API token. A member can add or remove only a server with **Channel members can add this server** on, which an administrator sets per server and which is off by default. The settings service reads that switch and the current assignment in the transaction of the Save; other servers in a member's or guest's Save are ignored and the rest is saved. If the Save changes an open server, it first asks Slack: the member must be signed in with single sign-on, be a full member of the Slack workspace (not a single-channel or multi-channel guest) and be in that Slack channel, and the channel must not be shared beyond the workspace. Otherwise, or if Slack cannot confirm it, nothing of the Save is kept and the page shows the reason. Guests of the settings service, who are not signed in, cannot change servers. A channel turned on for the first time, by anyone, gets the servers of its workspace that have **Give to new channels** on ([default tools](application-settings.md#default-tools)); the switch is off for a new server until an administrator turns it on. A channel shared beyond the workspace gets no default tools, so an administrator assigns its servers by hand. Only administrators set the [daily call limits](mcp.md#daily-call-limits) of a tool, for the workspace and for a channel; members and guests see them. A limit grants nothing: the assignment and the permissions are checked first. See [Remote MCP servers](mcp.md).

## Agent skills

Each enabled channel with one or more active skills binds one independent policy role `skills-<24-hex>` granting `skill.use` with `resourceType: "skill"` for the exact assigned `sk-<16-hex>` skill IDs; the base `user` role grants no skills. Skills carry procedural instructions only and never grant tool, MCP or sandbox permissions.

Administrators write workspace skills. A channel skill belongs to one channel and is written by administrators or by signed-in members of that Slack channel; it compiles like a selected-channel skill assigned only to its channel. Every skill body has the standing of channel instructions, never more. A channel whose skill set is unique uses one of the shared policy roles, so the role cap also limits how many channels can have their own skills.

Because loaded skill bodies persist in a thread's model conversation history, skills follow a stricter revocation rule than ordinary accepted settings: `load_skill` checks live `skill.use` authorization and the skill's pinned digest before returning its body, records the loaded skill for the conversation epoch, and every subsequent provider dispatch in that epoch (including resumed segments and follow-up turns) re-verifies all loaded skills against current configuration, failing closed (`skill_binding_revoked` or `authorization_revoked`) if a loaded skill was removed, disabled or edited. Editing or removing a channel's active skills also rotates the thread's model conversation epoch on the next turn so revoked skill instructions are never replayed from prior history.
