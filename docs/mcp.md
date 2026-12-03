# Remote MCP servers

Use remote MCP servers to give a channel access to selected read tools over HTTPS. The deployment switch is off by default. In **Application settings**, select **Enable remote MCP servers** and press **Save** to expose the workspace UI and start discovery.

## Connect a server

1. Open a workspace, select **MCP servers**, and choose **Add MCP server**. Enter a label, a stable slug for model calls, the public HTTPS endpoint on port 443, and a read-only Bearer token of at least 16 characters without whitespace.
2. Open the server to inspect DNS, public address, TLS, authentication, initialization and tool listing. The runtime refreshes discovery periodically. A failed server offers no tools. The channel can still answer using its other resources.
3. Choose permissions and press **Save permissions**. **Custom** starts empty and lets you select exact tools, including unannotated tools. **Auto** includes current and future tools marked read-only, except those you uncheck. Auto trusts the server’s annotations. Use a token scoped to reads.
4. Open the channel’s **Tools** page, select the server under **Remote MCP servers**, and press **Save tools**. A channel can use up to 16 servers. **Used by** on the server page shows which channels have saved that assignment. If another admin edited assignments, reload the page and review the current selection before saving.

Tools with mutating names or unsafe annotations, invalid schemas or excessive schema sizes are blocked in both modes. The strict name check also blocks some genuine reads, such as `get_run_status`. Review changed or missing selected tools in **Overview** or on the server page. Saving permissions approves the schema displayed on that page. A changed inventory requires a reload.

## Change or remove access

The connection form never displays a saved token. Leave the replacement token blank to keep it. Changing the endpoint requires a new token and clears the old selection. Unassign a server from every channel before deleting it. To suspend all remote MCP access, switch it off in **Application settings** and save. Admin retains the saved configuration and publishes the legacy document.

For API clients, GET the channel’s `/api/installations/:teamId/channels/:channelId/mcp-servers` resource, then PUT the desired `serverIds` with the returned `fingerprint`. Missing or stale fingerprints return 409 without applying the edit.

See [authorization](authorization.md), [Kubernetes networking](kubernetes-runtime.md) and [instance verification](testing.md#remote-mcp-instance-checks).
