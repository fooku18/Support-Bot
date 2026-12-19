# Remote MCP servers

Use remote MCP servers to give a channel access to selected read tools over HTTPS. The deployment switch is off by default. In **Application settings**, select **Enable remote MCP servers** and press **Save** to expose the workspace UI and start discovery.

## Connect a server

1. Open the workspace's **Connections** page, pick **MCP server** next to **Add connection** and press it. Enter a label, a stable slug for model calls, the public HTTPS endpoint on port 443, and a read-only Bearer token of at least 16 characters without whitespace.
2. Open the server from **Connections** to see whether it works. Its page names a failed check: DNS, public address, TLS, authentication, initialization or tool listing. The slug is fixed when the server is added. The runtime refreshes discovery periodically. A failed server offers no tools. The channel can still answer using its other resources.
3. Choose permissions and press **Save permissions**. **Custom** starts empty and lets you select exact tools, including unannotated tools. **Auto** includes current and future tools marked read-only, except those you uncheck. Auto trusts the server’s annotations. Use a token scoped to reads.
4. A channel turned on for the first time after the server was added uses it from the start, while remote MCP servers are switched on and the workspace has at most 16 ([default tools](application-settings.md#default-tools)). For a channel that already has saved settings, open the channel’s **Tools** tab, tick the server (marked **MCP**) under **What the assistant can use**, and press **Save changes**. A channel can use up to 16 servers. **Used by** on the server page shows which channels have saved that assignment. If someone else changed the channel meanwhile, the page comes back with the current selection; tick the server again and save.

Tools with mutating names or unsafe annotations, invalid schemas or excessive schema sizes are blocked in both modes. The strict name check also blocks some genuine reads, such as `get_run_status`. **Overview** and the server page show new tools, changed selected schemas and missing selected tools. The first discovery that lists tools establishes the baseline for a new or repointed endpoint. A successful empty list counts. A failed discovery with no inventory leaves the baseline pending. On upgrade, the current stored inventory becomes the baseline if one exists.

Later additions are marked **new** in both permission modes, including tools that Auto admits immediately. **Save permissions** acknowledges the tool names displayed when you opened the page. A tool discovered before you press Save but after opening the page keeps its new notice. A changed or missing entry from the displayed inventory requires you to reload before saving.

## Known phase 1 limitation

Auto keeps a tool’s denial if the tool disappears, so it stays denied if it returns. These entries count toward the limit of 1,000 denied tools per server. The UI cannot remove an individual denial while the tool is absent. If you reach the limit, switch to **Custom**, select the tools you want to allow, and press **Save permissions**. This clears the Auto denial list.

## Change or remove access

The connection form never displays a saved token. Leave the replacement token blank to keep it. Changing the endpoint requires a new token and clears the old selection. Unassign a server from every channel before deleting it. To suspend all remote MCP access, switch it off in **Application settings** and save. Admin retains the saved configuration and publishes the legacy document.

For API clients, GET the channel’s `/api/installations/:teamId/channels/:channelId/mcp-servers` resource, then PUT the desired `serverIds` with the returned `fingerprint`. Missing or stale fingerprints return 409 without applying the edit.

See [authorization](authorization.md), [Kubernetes networking](kubernetes-runtime.md) and [instance verification](testing.md#remote-mcp-instance-checks).
