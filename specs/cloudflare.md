# Cloudflare

The bot reads traffic, cache and firewall analytics of zones, and their settings
such as DNS records, to find out what happened at the edge. It never changes
anything there. What holds for every [service](services.md), such as waiting when it
is asked too often, holds here too.

## Connection
- **CFL-1** An administrator gives an API token, and may add an account ID and up to 200 names of zones. What does not fit is refused with a message that says what to enter.
- **CFL-2** The token goes only to `https://api.cloudflare.com/client/v4`. A redirect to anywhere else is not followed.
- **CFL-3** The check of a connection reports a token that Cloudflare does not accept, an account or a named zone that the token cannot see, and a token that sees no zone, each with what to do about it. When Cloudflare only fails to answer, nothing changes.

## Reading
- **CFL-4** `cloudflare_graphql` runs one query of the analytics, and `cloudflare_get` reads one resource of a zone or the account, or the status of the token.
- **CFL-5** The descriptions of both tools list the zones of the connection with their IDs, and its account ID, so that the model does not have to look them up. Above 50 zones the rest is found with the path `/zones`.
- **CFL-6** A connection reaches its own zones only: those an administrator named, otherwise all that the token sees, in the given account if there is one. The ID of another zone is refused before anything is sent, in a path and in every filter of a query, also where a variable or its default holds it, and every `zones` selection of a query has to say which zones it means. The path `/zones` lists no others.
- **CFL-7** Data of a whole account needs the account ID in the connection, and is limited to that account. It covers all zones of the account, also for a connection that names only some. Accounts cannot be listed.
- **CFL-8** The bot only reads. A query with a mutation, a subscription or a second operation is refused before anything is sent. Words in comments and texts do not count as one.
- **CFL-9** Resources that hold credentials are refused: Logpush jobs with those of their destination, and the tokens of tunnels.
- **CFL-10** The model reads the data as Cloudflare returns it. If a part of a query failed, it reads the errors with the data. Errors and page numbers come first, so that a cut answer still has them.

## Failures
- **CFL-11** Cloudflare's reason for a failed call reaches the model, for a query with the place of the mistake, so that it can correct it. Of each mistake it reads at most 300 characters.
- **CFL-14** An answer that reports a failure is an error, also when its HTTP status says 200. It never passes for an empty result, and the zones of the connection stay as they were.

## Limits
- **CFL-12** A query has at most 16,384 bytes, its variables 8,192, a path 512 characters and 16 parameters, and a page 100 entries. One answer has at most 2 MB; a larger one is refused with the advice to ask for less.
- **CFL-13** A connection knows the first 1,000 zones of its token by name. The list is read with every check of the connection, so a new zone is there after 5 minutes at most.

## Dropped
- The list of admitted hosts in the environment. There was one value to enter.
- Refusing the path `/zones` for a connection with named zones. It lists exactly those.
- Ending a run because the zones of the connection changed at Cloudflare. It goes on with the new list.
- Replacing Cloudflare's error texts by fixed sentences. Secrets are removed from them like from any result, and the real reason helps more.
- The path `/accounts/tokens/verify`. Cloudflare has no such address; the status of an account's token is at `/accounts/{account_id}/tokens/verify`.
- Status and plan of the zones, a hash of their list and a fingerprint of the token in the operator's readiness report. A connection says whether it works and what to do if not.
