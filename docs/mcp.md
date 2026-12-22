# Remote MCP servers

Use remote MCP servers to give a channel access to selected read tools over HTTPS. The deployment switch is off by default. In **Application settings**, select **Enable remote MCP servers** and press **Save** to expose the workspace UI and start discovery.

## Connect a server

1. Open the workspace's **Connections** page, pick **MCP server** next to **Add connection** and press it. Enter a label, a stable slug for model calls, the public HTTPS endpoint on port 443, and how the runtime authenticates: a read-only **Bearer token** of at least 16 characters without whitespace, or [client credentials](#client-credentials). The choice is fixed when the server is added. Tick **Give to new channels** only if every channel turned on from now on may use the server, including one that any member turns on by inviting the bot. A channel shared beyond the workspace never gets it this way.
2. Open the server from **Connections** to see whether it works. Its page names a failed check: DNS, public address, TLS, authentication, initialization or tool listing. The slug is fixed when the server is added. The runtime refreshes discovery periodically. A failed server offers no tools. The channel can still answer using its other resources.
3. Choose permissions and press **Save permissions**. **Custom** starts empty and lets you select exact tools, including unannotated tools and tools [blocked only by their name](#tools-blocked-by-name). **Auto** includes current and future tools marked read-only, except those you uncheck. Auto trusts the server’s annotations. Use a token scoped to reads.
4. With **Give to new channels** on, a channel turned on for the first time uses the server from the start, while remote MCP servers are switched on ([default tools](application-settings.md#default-tools)). A channel shared beyond the workspace gets no default tools. For it and every other channel without the server, an administrator (or a channel member, if you [let them](#let-channel-members-add-a-server)) opens the channel’s **Tools** tab, ticks the server (marked **MCP**) under **What the assistant can use**, and presses **Save changes**. Members see the other servers there but cannot add or remove them. A channel can use up to 16 servers. **Used by** on the server page shows which channels have saved that assignment. If someone else changed the channel meanwhile, the page comes back with the current selection; tick the server again and save.

Tools with unsafe annotations (`destructiveHint: true` or `readOnlyHint: false`), required task execution, duplicate names, or invalid or oversized schemas are blocked in both modes. **Overview** and the server page show new tools, changed selected schemas and missing selected tools. The first discovery that lists tools establishes the baseline for a new or repointed endpoint. A successful empty list counts. A failed discovery with no inventory leaves the baseline pending. On upgrade, the current stored inventory becomes the baseline if one exists.

Later additions are marked **new** in both permission modes, including tools that Auto admits immediately. **Save permissions** acknowledges the tool names displayed when you opened the page. A tool discovered before you press Save but after opening the page keeps its new notice. A changed or missing entry from the displayed inventory requires you to reload before saving.

## Let channel members add a server

By default only administrators add a server to a channel or remove it. Tick **Channel members can add this server** when you add the server, or later on its page under **Used by**, and members do it themselves on their channel's **Tools** tab. Anyone who

- is signed in with single sign-on,
- is a full member of the Slack workspace, not a Slack guest, and
- is a member of that Slack channel

can then add and remove this server there. The audit log names them. People who use the settings without signing in cannot, and in a channel shared beyond the workspace only administrators can. If Slack cannot confirm all of this, nothing of the Save is kept and the page shows the reason.

The switch is off for every server until an administrator turns it on. Turning it off again keeps the channels that have the server. Permissions and [daily call limits](#daily-call-limits) stay with administrators.

## Tell the assistant when to use a tool

The assistant never sees a server's own descriptions, because they are text from outside. Under **When to use** on the server's page, an administrator can write one sentence per tool, at most 300 characters: when the tool helps, and what it leaves out. The texts are optional and apply to every channel using the server. Members see them read-only.

Every request in a channel with a working server then carries a short list of its servers, by slug and label, and of the tools that have a text:

```text
- handbook (Handbook)
  - find_page: Find handbook pages by topic when the exact wording is unknown.
```

- A tool without a text is not in the list, because its name comes from the remote server. The assistant still finds it with `mcp_describe_tools`.
- A saved text applies from the next request, also in open conversations. It changes no permission and needs no new check. A request that waits for a reply or an approval keeps the text it started with.
- A tool that the server no longer offers, or that the permissions exclude, keeps its text on the page, marked **Not offered**, and is left out of the list. Empty the field to remove the text. A new endpoint clears all texts of the server.
- The list holds at most 6,000 characters. Past that, texts are left out from the end; the servers stay.

## Client credentials

Pick **Client credentials (OAuth 2.0)** for a server whose access tokens expire. Enter the token URL, the client ID and the client secret of at least 16 characters. The runtime then obtains, caches and renews the access token itself ([RFC 6749, section 4.4](https://www.rfc-editor.org/rfc/rfc6749#section-4.4)). Use a client that can only read.

What the server must offer:

- A token URL with the same origin as the MCP endpoint: HTTPS on port 443, without a query. The runtime sends the secret only there. It never reads the server's OAuth metadata and follows no redirect.
- Client authentication by HTTP Basic (`client_secret_basic`). The runtime sends no scope, so the server's default scope applies.
- A `200` JSON answer of at most 16 KB with `access_token`, `token_type` `Bearer` and `expires_in`, within ten seconds. An answer without `expires_in` is refused. Refresh tokens are ignored.
- An access token of at least 16 characters. The runtime removes the token from results by its value, and a shorter one could match ordinary text. It refuses an answer with a shorter token.

How the token is used:

- The token stays in the runtime's memory. Once half of its lifetime has passed, the next request renews it in the background. Shortly before it expires (a tenth of its lifetime, at most 30 seconds), requests wait for the new one.
- The runtime asks for a token at most once in 15 seconds, or later if the server sends `Retry-After` (at most an hour). Tokens that live less than about 30 seconds therefore leave gaps.
- A failed renewal changes nothing while the current token is valid. A call that is already running is not aborted and still delivers its result, also if the server stops being ready meanwhile.
- If the MCP endpoint refuses a token with `401`, the call fails and is not repeated. Later calls use a new token as soon as the 15 seconds allow one.

The server page shows **Authentication failed** when the token URL answers `400` or `401`, and **Token endpoint unavailable** for any other failure: `429`, a server error, a timeout or an unusable answer. Both count as a failed authentication check. The runtime tries again at the next discovery, about every 60 seconds.

## Tools blocked by name

A verb such as `execute`, `run` or `delete` anywhere in a tool's name blocks the tool, whatever its annotations say. The check is strict and also catches genuine reads, such as `execute_query` on a server that refuses writes, or `get_run_status`. These tools show **Blocked by name**.

In **Custom** an administrator can still tick such a tool. Do so only if the server itself refuses writes for it: the assistant cannot check this. The selection holds for the schema you reviewed. If the schema changes, the tool is no longer offered and the page says "changed, review before use". The audit entry of the Save lists the selected tools under `nameBlockedAllowed`. **Auto** never offers these tools, and switching to Auto or changing the endpoint removes the selection.

## The reserved argument `confirmed`

Some servers protect an expensive call with a plain argument: the first call answers that confirmation is required, and a repeat with `confirmed: true` runs it. Only a person may give that answer, so a top-level input property named `confirmed` is reserved on every remote MCP server. There is no setting for it.

- The assistant does not see the property. A tool is blocked as `requires_confirmed` if it needs the property, or if another part of its schema uses it or may use it, for example through a reference.
- The runtime refuses every call that contains the argument, also when the tool's schema does not list it: in direct calls, [Code Mode](code-mode.md), Studio, and webhook and scheduled runs.
- The reviewed schema includes the property, so a Custom tool whose `confirmed` property changes needs a new review.

In a person's own request in Slack, the assistant then [asks that person](#approve-an-expensive-call). Everywhere else the call does not run.

Code Mode never runs a query tool: one with a `confirmed` property, or one that Custom offers although its name is blocked. The assistant calls these directly. A server's other tools work in Code Mode.

## Approve an expensive call

When a tool answers `{"error": "confirmation_required"}`, it ran nothing. The assistant posts a card in the thread with the server, the tool, what the server said about the cost, and every argument, and the buttons **Run** and **Cancel**. There is no setting and no threshold: the server decides which calls are expensive.

- **When the card appears.** Only for a tool selected in **Custom** whose `confirmed` property is a boolean, and only in a person's own request. In Auto, Code Mode, Studio, webhook, scheduled and follow-up runs, and for a request by another bot, the assistant only sees the server's answer, and the call does not run.
- **Who decides.** Only the requester, with the **Run** button of this card. A typed reply, also `Run` or `continue Run`, declines the call, as **Cancel** does. Another person's click, a second click and a click on the card of an earlier request run nothing. Each button carries the ID of its run, because two requests in a thread can use the same ID for their calls.
- **What the card shows.** Preformatted text, so Markdown, mentions and backticks in a query appear as they are. A query is shown as text, all other arguments as JSON; an argument with invisible or reordering characters is shown as JSON with those characters escaped. The server's figures are marked as an estimate. A card holds about 8,000 characters. A longer call is refused, never cut, and the assistant is told to write a shorter query.
- **What runs.** Exactly the stored call, once, with `confirmed: true` added by the runtime. Before it is sent, the request's authorization, the channel's assignment, the server's connection and permissions, and its tools are checked again. If any of them changed since the card, nothing is sent and the assistant says so. The requester can ask again.
- **Limits.** The approved call counts toward the [daily call limits](#daily-call-limits) like any other. If a limit is reached by then, the call is not sent and not retried.
- **Time.** An approved call may take 50 seconds, any other 20. The agent waits 90 seconds for it, or 60 for another one, because the runtime may need up to 35 seconds for its checks around the call.

The agent stores each card in `native_agents.mcp_approvals`, keyed by its run and tool call, before it asks. The stored call never changes, and the runtime never deletes a row. The row also holds the arguments, so treat a copy of the database accordingly.

| Outcome     | Meaning                                                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `prepared`  | The card waits for the requester.                                                                                                         |
| `claimed`   | The call was about to be sent. A crash here is never retried: the server may or may not have run it.                                      |
| `completed` | The server answered, with a result or with an error of the tool.                                                                          |
| `failed`    | The call did not run. `failure` says why, such as `declined`, `server_unassigned`, `server_changed` or `limit_channel`.                   |
| `uncertain` | The call was sent, but no usable answer came back. The assistant says that the outcome is unknown. The call is never repeated on its own. |

Each step writes one line without arguments or results:

```text
mcp_approval outcome=completed run_id=… tool_call_id=… server=warehouse tool=execute_query requester=U0123456789
```

The outcomes are `refused` (too long for a card), `prepared`, `declined`, `failed`, `completed`, `uncertain`, and `unsettled` if the call ran but its outcome could not be stored; the row then stays `claimed`. A `reason` follows where one applies.

After a rollback to an image without this feature, the table stays and nothing reads it. A card that still waits does nothing when pressed, and the thread takes new requests. Buttons posted by the newer image carry the run ID, which the older image reads as part of the answer: **Post** on a cross-post card then declines, and an answer to an ordinary question arrives with the ID in front of it. After an upgrade, buttons posted by the older image no longer work; the person who presses one is told so and can answer an ordinary question by typing.

## Daily call limits

An administrator can limit how often a tool is called per UTC day: for the workspace, all its channels together, under **Daily call limits** on the server's page, and for one channel under **Daily call limits** on the channel's **Tools** tab, once the server is assigned there. Both are optional and independent, and a call must be under both. Empty means no limit, which is the default, and `0` blocks the tool. Members see the limits and today's calls read-only.

- **What counts.** Every call the runtime sends to the server, also without a limit and also if it fails or times out: direct calls, Code Mode, Studio, and webhook and scheduled runs. A call that the runtime refuses itself, or whose run ends before it is sent, does not count. A limit set during the day includes the calls before it.
- **The exception.** A call that only answers `{"error": "confirmation_required"}` ran nothing and does not count. This holds for tools selected in **Custom** whose `confirmed` property is a boolean. Any other answer counts, such as an exhausted quota of the server. If the runtime cannot give the call back, one call too many is counted. The same happens if the settings service counts a call but its answer gets lost: the call is not sent.
- **When a limit is reached.** The call is not sent. The assistant is told which limit it was, the channel's or the workspace's, and that it resets at the next 00:00 UTC, so it can say so. If both are reached, it names the channel's.
- **When the settings service does not answer.** The call is not sent, with or without a limit.
- **Changing a limit.** It applies from the next call. It does not change the server's permissions, session or revision, so running conversations go on.

The settings service checks and counts a call in one step, so parallel calls cannot exceed a limit. Counts are kept for 30 days. Resetting a channel removes its limits, but its calls of the day still count for the workspace. Removing a server from a channel keeps the channel's limits for when it is added again. Deleting the server removes its limits and counts.

Each change is written to the audit log as `workspace.mcpLimit` or `channel.mcpLimit` with the server, the tool and the old and new limit.

## Known phase 1 limitation

Auto keeps a tool’s denial if the tool disappears, so it stays denied if it returns. These entries count toward the limit of 1,000 denied tools per server. The UI cannot remove an individual denial while the tool is absent. If you reach the limit, switch to **Custom**, select the tools you want to allow, and press **Save permissions**. This clears the Auto denial list.

## Change or remove access

The connection form never displays a saved token or client secret. Leave the replacement blank to keep it. Changing the endpoint requires the token or secret again and clears the old selection. Changing the token URL or the client ID requires the client secret again. To rotate a client secret, enter the new one and press **Save connection**; the runtime drops the old token and connects again. To change between a Bearer token and client credentials, add the server again. **Give to new channels** and **Channel members can add this server** are on the server page under **Used by**. Changing the first affects only channels turned on afterwards. Changing either keeps permissions, the last check and existing channels as they are. Unassign a server from every channel before deleting it. To suspend all remote MCP access, switch it off in **Application settings** and save. Admin retains the saved configuration and publishes the legacy document.

For API clients, GET the channel’s `/api/installations/:teamId/channels/:channelId/mcp-servers` resource, then PUT the desired `serverIds` with the returned `fingerprint`. Missing or stale fingerprints return 409 without applying the edit. The switches are the booleans `giveToNewChannels` and `membersCanAssign` (**Channel members can add this server**) on `POST /api/installations/:teamId/mcp-servers` (off when omitted) and, with `expectedConfigRevision`, on `PATCH …/mcp-servers/:id`. `whenToUse` on the same PATCH replaces the [texts](#tell-the-assistant-when-to-use-a-tool) of all tools, as an object from tool name to text. A PATCH of only these three does not advance `configRevision`.

To add a server, POST `slug`, `label`, `endpoint` and `token` to `/api/installations/:teamId/mcp-servers`. For client credentials, send `authKind: "client_credentials"` with `tokenUrl`, `clientId` and `clientSecret` instead of `token`. A PATCH of the server takes the same fields except `slug` and `authKind`, and always needs `expectedConfigRevision`. A new `token` or `clientSecret` also needs `expectedEndpointRevision`, and so do `mode`, `allowed` and `denied`. Read both from GET `/api/installations/:teamId/mcp-servers/:id`, as `configRevision` and `endpointRevision` under `server`. A missing or stale revision returns 409 without applying the edit. No response contains the token or the secret.

`GET` and `PUT /api/installations/:teamId/mcp-servers/:id/limits` and `/api/installations/:teamId/channels/:channelId/mcp-servers/:id/limits` read and set [daily call limits](#daily-call-limits). `PUT` takes one tool, `{"tool": "execute_query", "dailyCalls": 50}`, with a whole number from 0 to 1,000,000, or `null` or `""` to remove the limit. Both return the UTC day, the reset time, and the limit and today's calls of every tool that has either.

See [authorization](authorization.md), [Kubernetes networking](kubernetes-runtime.md) and [instance verification](testing.md#remote-mcp-instance-checks).
