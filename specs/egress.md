# Egress

What code in a sandbox may reach, and what the server itself may reach when
somebody else chose the address: a page, a link, an MCP server an administrator
added. A sandbox has one way out, the proxy `lumi egress`. The server checks its
own connections with `internal/netguard`.

The list says who is reached, not what is said. The proxy does not see what goes
through a tunnel. What a listed host accepts from strangers, or passes on to them, is
a way out for the code in a sandbox.

## What a sandbox may reach
- **EGR-1** A sandbox reaches a host only if the operator listed it, by its exact name and port: `EGRESS_HOSTS=registry.npmjs.org, files.example.com:80`. Without a port that means 443. A subdomain is another host.
- **EGR-2** Ordinary tools need only `HTTPS_PROXY` and `HTTP_PROXY`. HTTPS goes through a tunnel, of which the proxy sees only the name in the TLS handshake. Plain HTTP is passed on, its path and query unchanged. One side of a tunnel may finish sending while the other goes on.
- **EGR-3** Upper case and one dot at the end change nothing. An address, a number in any notation (`0x7f.1`, `2130706433`) and a name with letters outside ASCII are no host names and are refused.
- **EGR-4** The proxy looks a name up itself, and only after the list allowed it. A refused name is never looked up, because the name alone could carry data out.
- **EGR-5** A listed host is refused when any address it points to is not public: private, loopback, link-local, cloud metadata or reserved, also when written as an IPv6 address. The connection goes to an address that was checked, not to the name again.
- **EGR-6** A host in `EGRESS_INTERNAL_HOSTS` may have a private address, such as a registry in the operator's own network. Loopback, link-local and cloud metadata stay refused for it too. A name without a dot, or one below `.internal`, `.local`, `.svc` and the like, belongs there; in `EGRESS_HOSTS` it stops the start.
- **EGR-7** Each plain HTTP request is checked on its own, also the later ones of a connection. It goes to the host in its request line, whatever its `Host` header says, and is written anew, so that nothing hidden in its framing arrives as a second request.
- **EGR-24** A tunnel to port 443 has to begin with TLS for the host it was opened for. Otherwise it ends before anything reaches the host, the tool shows `unrecognized name`, and the log names the other host. Without this, one listed host would open every site of the CDN behind it, with a single option of curl. Tunnels to other ports are not looked into.

## Images of a private registry
- **EGR-8** A sandbox pulls images of one private container registry under their usual names and without a login. The proxy answers for the registry with a certificate the sandbox trusts and pulls with its own login. The sandbox sees neither the login nor a token made from it.
- **EGR-9** Only the manifests and layers of repositories below `REGISTRY_PROXY_ALLOWED_PREFIXES` can be read, matched by whole path segments. Every other request, and every write, is refused without asking the registry.
- **EGR-10** The login goes only to the token service in `REGISTRY_PROXY_TOKEN_REALM`, and asks for reading one repository. The token goes only to the registry. When the registry names another token service, nothing is sent and the pull fails.
- **EGR-11** When the registry sends a download on to its storage, the proxy follows, at most three times, over HTTPS to the hosts in `REGISTRY_PROXY_REDIRECT_HOSTS` only, without login or token.
- **EGR-12** A renewed certificate file counts from the next connection on, and a renewed login file from the next token on, which is at most an hour later. Neither needs a restart.
- **EGR-13** The log warns at the start and once a day when the certificate has less than 30 days left.

## Connections of the server
- **EGR-14** Where somebody else chose the address, the server connects to public addresses only, on ports 80 and 443, checked as in EGR-5 for every connection and every redirect. A proxy named in the environment is not used, because it would look the name up again. A name that exists only inside networks, such as `nexus` or `files.internal`, is refused without looking it up.
- **EGR-15** `REFUSED_DESTINATIONS` lists address ranges and host names that are internal although they look public, such as `203.0.113.0/24, *.mesh.example.com`. The server does not connect to them either.

## Failures
- **EGR-16** A refusal names the host where developer tools show it: `403 Forbidden (egress denied example.org:443)`. The text below it says why and what an operator can do. A listed host that cannot be reached is `egress failed`, 502 or 504, so that nobody asks to allow what is allowed.
- **EGR-17** The log has one line for each refusal, with host, port, sandbox and reason, and says what to add to which setting. It never holds the path or query of a request, a header or a credential; of a pull it names the repository.
- **EGR-18** A wrong setting stops the start. The message says for every wrong entry which setting it stands in and what is wrong, and never repeats the content of a file.
- **EGR-19** When a pull fails, Docker shows the proxy's own words. An answer of the registry's or the storage's own that is no success is never passed on, because it can hold addresses and tokens.

## Limits
- **EGR-20** One sandbox has at most 256 open connections, all together 1,024. Past that the proxy answers 503, and past twice as many it hangs up. One sandbox at its limit takes nothing from the others, and a pull waits only for the token of its own repository.
- **EGR-21** A connection ends after 10 minutes without a byte, after 6 hours, and after 16 GiB, so that a forgotten or hostile program holds nothing for ever.
- **EGR-23** When the connection of a sandbox ends, for whatever reason, the one to the host ends too, also while the host neither reads nor answers. Otherwise a sandbox could collect connections that no limit counts.
- **EGR-25** When a sandbox does not take what a host sends, or the other way round, the proxy keeps less than 1 MiB for the connection. Up to 32 connections at a time may keep more, usually 6 MiB, so that large downloads are fast. So 1 GiB of memory is enough for all connections the proxy accepts, and no sandbox can end it for the others.
- **EGR-22** A sandbox has 10 seconds to say where it wants to go, and the proxy tries for 10 seconds to get there.

## Dropped
- Proxies for the bot's own requests to models, Slack and services (`egress-agent`, `egress-tools`, the networks of the Compose stack). The operator or an administrator names those hosts, and a credential is only used for the host it was stored with. Nobody noticed the proxies except when a host was missing in a second list.
- The proxy for remote MCP servers. `internal/netguard` (EGR-14) checks the same things inside the server. Its list of admitted hosts and the closing of connections to removed servers are not needed: a call uses the connection as it is in the settings at that moment (TOL-3).
- The second process that held the registry login. `lumi egress` holds it, because it already stands between the sandbox and the registry; an operator runs one proxy instead of two.
- Letting every listed host have a private address. The owner of a public name could point it into the operator's network. An internal host is now named as such, and the log says so when one is missing there.
- Two lists for build hosts and hosts of running apps. Both allowed the same; only a word in the log differed.
- Settings for the number of connections, the idle time, the status port and the registry's service name. Nobody had a reason to change them; the service name comes from the registry and gives away nothing.
- The numbers of open tunnels as a web page inside the container. A refusal for too many is in the log.
- Logging every tunnel two or three times. One line at its end says host, sandbox, bytes and why it ended.
- Refusing a registry request that names another host or server name. Whatever it names, only this registry's allowed repositories can be read.
- Limits of their own for manifests (4 MiB), stalled layers (60 seconds) and parallel requests to the registry. The limits of a connection hold there too, and Docker checks sizes and digests itself.
- `config-check` for the proxies. The same checks run at the start and name every wrong entry (EGR-18).
- Refusing a manifest the registry keeps in its storage, and a download with a content coding. Both are passed on, the first under EGR-11, the second with its coding named.
- More than one registry with a login, and a login for Docker Hub. `lumi egress` signs in to one registry (EGR-10). Images of Docker Hub are pulled without a login, and Docker Hub limits those for each address: when many threads build at once, a pull can be refused with "toomanyrequests", which the model reads and tells. The way out is a copy of the image in the one private registry. The TypeScript version took such logins as a file inside the sandbox, where every command could read them, and could run one proxy for each registry.
- Logins for private npm, Go or Python registries. The TypeScript version had none; private Go modules come as Git dependencies.
