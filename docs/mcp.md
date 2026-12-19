# Remote MCP servers

Use remote MCP servers to give a channel access to selected read tools over HTTPS. The deployment switch is off by default. In **Application settings**, select **Enable remote MCP servers** and press **Save** to expose the workspace UI and start discovery.

## Connect a server

1. Open the workspace's **Connections** page, pick **MCP server** next to **Add connection** and press it. Enter a label, a stable slug for model calls, the public HTTPS endpoint on port 443, and a read-only Bearer token of at least 16 characters without whitespace. Tick **Give to new channels** only if every channel turned on from now on may use the server, including one that any member turns on by inviting the bot. A channel shared beyond the workspace never gets it this way.
2. Open the server from **Connections** to see whether it works. Its page names a failed check: DNS, public address, TLS, authentication, initialization or tool listing. The slug is fixed when the server is added. The runtime refreshes discovery periodically. A failed server offers no tools. The channel can still answer using its other resources.
3. Choose permissions and press **Save permissions**. **Custom** starts empty and lets you select exact tools, including unannotated tools and tools [blocked only by their name](#tools-blocked-by-name). **Auto** includes current and future tools marked read-only, except those you uncheck. Auto trusts the server’s annotations. Use a token scoped to reads.
4. With **Give to new channels** on, a channel turned on for the first time uses the server from the start, while remote MCP servers are switched on ([default tools](application-settings.md#default-tools)). A channel shared beyond the workspace gets no default tools. For it and every other channel without the server, an administrator opens the channel’s **Tools** tab, ticks the server (marked **MCP**) under **What the assistant can use**, and presses **Save changes**. Members see the servers there but cannot add or remove them. A channel can use up to 16 servers. **Used by** on the server page shows which channels have saved that assignment. If someone else changed the channel meanwhile, the page comes back with the current selection; tick the server again and save.

Tools with unsafe annotations (`destructiveHint: true` or `readOnlyHint: false`), required task execution, duplicate names, or invalid or oversized schemas are blocked in both modes. **Overview** and the server page show new tools, changed selected schemas and missing selected tools. The first discovery that lists tools establishes the baseline for a new or repointed endpoint. A successful empty list counts. A failed discovery with no inventory leaves the baseline pending. On upgrade, the current stored inventory becomes the baseline if one exists.

Later additions are marked **new** in both permission modes, including tools that Auto admits immediately. **Save permissions** acknowledges the tool names displayed when you opened the page. A tool discovered before you press Save but after opening the page keeps its new notice. A changed or missing entry from the displayed inventory requires you to reload before saving.

## Tools blocked by name

A verb such as `execute`, `run` or `delete` anywhere in a tool's name blocks the tool, whatever its annotations say. The check is strict and also catches genuine reads, such as `execute_query` on a server that refuses writes, or `get_run_status`. These tools show **Blocked by name**.

In **Custom** an administrator can still tick such a tool. Do so only if the server itself refuses writes for it: the assistant cannot check this. The selection holds for the schema you reviewed. If the schema changes, the tool is no longer offered and the page says "changed, review before use". The audit entry of the Save lists the selected tools under `nameBlockedAllowed`. **Auto** never offers these tools, and switching to Auto or changing the endpoint removes the selection.

## The reserved argument `confirmed`

Some servers protect an expensive call with a plain argument: the first call answers that confirmation is required, and a repeat with `confirmed: true` runs it. Only a person may give that answer, so a top-level input property named `confirmed` is reserved on every remote MCP server. There is no setting for it.

- The assistant does not see the property. A tool is blocked as `requires_confirmed` if it needs the property, or if another part of its schema uses it or may use it, for example through a reference.
- The runtime refuses every call that contains the argument, also when the tool's schema does not list it: in direct calls, [Code Mode](code-mode.md), Studio, and webhook and scheduled runs.
- The reviewed schema includes the property, so a Custom tool whose `confirmed` property changes needs a new review.

The assistant cannot ask for the confirmation yet, so a call that needs it does not run.

Code Mode never runs a query tool: one with a `confirmed` property, or one that Custom offers although its name is blocked. The assistant calls these directly. A server's other tools work in Code Mode.

## Known phase 1 limitation

Auto keeps a tool’s denial if the tool disappears, so it stays denied if it returns. These entries count toward the limit of 1,000 denied tools per server. The UI cannot remove an individual denial while the tool is absent. If you reach the limit, switch to **Custom**, select the tools you want to allow, and press **Save permissions**. This clears the Auto denial list.

## Change or remove access

The connection form never displays a saved token. Leave the replacement token blank to keep it. Changing the endpoint requires a new token and clears the old selection. **Give to new channels** is on the server page under **Used by**. Changing it affects only channels turned on afterwards; permissions, the last check and existing channels stay as they are. Unassign a server from every channel before deleting it. To suspend all remote MCP access, switch it off in **Application settings** and save. Admin retains the saved configuration and publishes the legacy document.

For API clients, GET the channel’s `/api/installations/:teamId/channels/:channelId/mcp-servers` resource, then PUT the desired `serverIds` with the returned `fingerprint`. Missing or stale fingerprints return 409 without applying the edit. The switch is the boolean `giveToNewChannels` on `POST /api/installations/:teamId/mcp-servers` (off when omitted) and, with `expectedConfigRevision`, on `PATCH …/mcp-servers/:id`. A PATCH of the switch alone does not advance `configRevision`.

See [authorization](authorization.md), [Kubernetes networking](kubernetes-runtime.md) and [instance verification](testing.md#remote-mcp-instance-checks).
