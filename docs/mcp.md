# Remote MCP servers

The `mcp` tool kind connects the agent to an MCP server that the deployment
hosts itself, such as an org chart lookup or an internal service map. The
server's code stays with the deployment, not in this repository.

The CLI runtime is the MCP client. It holds the server's bearer token, lists
the server's tools, keeps only the tools the instance allows, and calls them.
The agent never sees the token or the endpoint.

## Model tool

| Tool                            | What it does                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_call({ tool, arguments })` | Calls one allowed tool of the channel's MCP server. The tool description names the instance label and lists every allowed tool with its description (first 500 characters) and full argument schema, so the model needs no describe step. Tools whose argument schema exceeds 4,000 bytes are left out of the catalog. Results are untrusted data. |

Code Mode scripts call it as `external_mcp_call`.

## Setup

1. Run the MCP server with the Streamable HTTP transport and a bearer token
   check. Serve read tools only: the agent may call every allowed tool on any
   request in an assigned channel.
2. List its endpoint in the CLI runtime's `MCP_ENDPOINTS` (comma list of
   exact URLs). An instance whose endpoint is not listed is `blocked`, and its
   token is never read.
3. In the settings service, open **Tools** and add an **MCP server** instance:
   the endpoint, the allowed tool names (up to 10) and the bearer token.
4. Assign the instance to the channels that may use it. A channel holds at
   most one `mcp` instance. Different channels can use different instances
   with different tool lists.

The instance is ready when the server answers `initialize` and `tools/list`
with at least one allowed tool. The readiness detail names allowed tools the
server does not serve.

## Endpoints and egress

- `https` for any host. On Compose, the egress proxy admits the host of each
  `https` entry in `MCP_ENDPOINTS` on port 443.
- `http` only for a service name without dots, such as
  `http://lumi-tools:9875/mcp`. Such names stay on the direct route: Compose
  services and Kubernetes services in the same namespace. In Kubernetes,
  protect the hop with the mesh, for example an Istio policy that admits
  only the CLI runtime.
- No user info, query or fragment. Redirects are refused.

## Trust model

- The runtime refuses every tool name outside the instance's allowlist,
  before hashing the catalog, so the agent and the runtime agree on the same
  pinned catalog. A server that changes its tools makes the next run
  re-qualify; a run in progress keeps its pinned catalog or fails.
- Arguments are validated against the pinned schema in the agent and again
  in the runtime.
- Answers are bounded (48 KB per call), non-text content is named but not
  inlined, tool descriptions are capped at 2,000 characters, and the token is
  redacted from every answer.
- Server errors reach the model only as fixed sentences or the tool's own
  bounded error text.

## Troubleshooting

| Readiness                                            | Meaning                                                              |
| ---------------------------------------------------- | -------------------------------------------------------------------- |
| `blocked: endpoint not admitted`                     | The endpoint is not listed in `MCP_ENDPOINTS` exactly as configured. |
| `invalid_auth`                                       | The server refused the bearer token.                                 |
| `empty_catalog`                                      | The server serves none of the allowed tools.                         |
| `network`, `timeout`                                 | The CLI runtime cannot reach the endpoint.                           |
| `MCP tools available: …; not served: …` (when ready) | Some allowed names are not on the server; the rest work.             |

Rolling the settings service back to a version without the `mcp` kind
deletes `mcp` instances and their tokens at startup. Roll forward and
recreate them.
