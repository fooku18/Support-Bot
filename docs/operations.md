# Operations

How to run the bot: set it up, start it, watch it, deploy it, save it. What each
capability does stands in its [spec](../specs/README.md). A deployment of the TypeScript
version moves here with the [cutover](cutover.md).

## What runs

| Part | Image | Needs |
| --- | --- | --- |
| The server, `lumi serve`: Slack, agent, settings, webhooks | `ghcr.io/fooku18/support-bot` | about 20 MiB of memory at rest, a limit of 1 GiB, a writable `/tmp` |
| PostgreSQL 17 with everything the bot knows | yours | backups |
| For work on code only: the [proxy](#the-proxy-of-the-sandboxes), `lumi egress` | the same | a limit of 1 GiB |
| For work on code only: a [sandbox](#sandboxes) for each thread | `ghcr.io/fooku18/support-bot-sandbox` | 8 GiB for each |

Nothing else keeps state. One server works at a time. A second one on the same
database waits until the first has gone, and then takes over: at once when it was stopped
or killed, after about a minute when its machine or network failed. The server ends with
status 1 when it loses its database, so whatever runs it has to start it again, as
Compose and Kubernetes do with the files in `deploy/`.

Both images are built from one commit and carry the same tag, `sha-<commit>`. Always
use the two of the same commit. The tag `main` moves; its label
`org.opencontainers.image.revision` names the commit it stands for. To build them yourself,
run `docker build -f deploy/Dockerfile --target lumi -t <name> .` in a checkout, and the same
with `--target sandbox`.

## Settings of the server

The server reads environment variables. Instead of each one it also takes the path of
a file with the value, in a variable with `_FILE` at the end, such as
`ENCRYPTION_KEY_FILE`. A wrong setting keeps it from starting, with one message for
all of them. `lumi check` says the same without starting anything.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | required: `postgres://user:password@host:5432/lumi`, see [PostgreSQL](#postgresql) |
| `ENCRYPTION_KEY` | required: 32 bytes, `openssl rand -hex 32`. It encrypts every stored credential. Keep a copy apart from the backups; [without it](#a-lost-encryption-key) they are lost |
| `MODEL_CATALOG`, `MODEL_DEFAULT_KEY` | required: the [models](#models) |
| `NATIVE_ANTHROPIC_…`, `NATIVE_OPENAI_…`, `NATIVE_VERTEX_…` | the credentials of the models |
| `SLACK_APP_TOKEN` | the app-level token of the [Slack app](#slack-app). Without it the bot hears nothing |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` | the Slack app, for **Add to Slack** |
| `ADMIN_PUBLIC_URL`, `ADMIN_OIDC_…`, `ADMIN_PASSWORD_LOGIN` | the [settings pages](#settings-pages) |
| `THREAD_REPLY_MODEL` | the model that decides about [messages without a mention](#messages-without-a-mention). Without it the default model does |
| `REANSWER_LADDER` | the [models for another try](#models-for-another-try) after a vote |
| `PAGE_READER_MODEL`, `PAGE_READER_API_KEY`, `PAGE_READER_BASE_URL` | a Gemini model that reads [web pages](#web-pages-and-web-search) and watches videos, and its key. The third is for a gateway |
| `SANDBOX_…`, `DOCKER_HOST` | [work on code](#sandboxes) |
| `REFUSED_DESTINATIONS` | addresses the bot [must not reach](#connections-of-the-server) |
| `LISTEN` | the address of the HTTP server, default `:8080` |

Everything else is set on the settings pages and stored in the database. A changed
variable counts after a restart.

### Models

`MODEL_CATALOG` is a JSON list of 1 to 16 models, `MODEL_DEFAULT_KEY` the key of the
one that channels get which chose none. Keep a key when you replace the model behind
it: the channels keep their choice.

```json
[{"key":"claude","route":"anthropic","model":"claude-sonnet-5-5","label":"Claude Sonnet 5.5","webSearch":true},
 {"key":"gemini","route":"vertex-gemini","model":"gemini-2.5-pro"}]
```

| Field | Value |
| --- | --- |
| `key` | the name in the settings and in `!config` |
| `route` | `anthropic`, `openai`, `vertex-claude` or `vertex-gemini` |
| `model` | the ID the provider or gateway knows |
| `label` | what people read, default the key |
| `webSearch` | `true` when the model may use the web search of its provider |
| `contextTokens` | how much of a conversation one request holds, default 64000. More keeps more and costs more with every step; stay below what the model takes, because the descriptions of the tools and the answer come on top |
| `maxOutputTokens` | the longest reply, default 32000 |

Only the routes the catalog uses need credentials:

| Route | Directly | Through a gateway, in addition |
| --- | --- | --- |
| `anthropic` | `NATIVE_ANTHROPIC_API_KEY` | `NATIVE_ANTHROPIC_BASE_URL`, and `NATIVE_ANTHROPIC_AUTH_MODE=bearer` if it does not read `x-api-key` |
| `openai` | `NATIVE_OPENAI_API_KEY` | `NATIVE_OPENAI_BASE_URL` |
| `vertex-claude`, `vertex-gemini` | `NATIVE_VERTEX_CREDENTIALS_FILE` with the JSON key of a service account, `NATIVE_VERTEX_PROJECT`, `NATIVE_VERTEX_LOCATION` | instead of the service account `NATIVE_VERTEX_BASE_URL` and `NATIVE_VERTEX_API_KEY`, and `NATIVE_VERTEX_AUTH_MODE` with `x-goog-api-key` or `x-api-key` if it does not read a bearer token |

Choose the route by the API the gateway speaks, not by who made the model: Claude
behind a gateway with the Messages API has the route `anthropic`. The address is
`https://` and ends in front of `/v1/messages`, `/v1/responses` or, for Vertex, in
front of `/v1/projects`. A gateway that sets project and location itself gets the
address up to `/publishers` and neither variable. A gateway that lists prices under
`/model/info` is asked for them, otherwise the list prices of the provider count.

### PostgreSQL

The bot needs one database of its own. It is tested with PostgreSQL 17 and needs no
extension. Over a network, check the certificate:
`?sslmode=verify-full&sslrootcert=/run/secrets/database-ca.crt`; without `sslrootcert`
the CAs of the image count. In the password, write characters such as `@`, `/`, `:` and
`%` as `%40`, `%2F`, `%3A` and `%25`. A pooler in transaction mode, such as PgBouncer, does
not work in between: the server holds a lock for as long as its connection lives.

`lumi migrate` needs the owner of the database. The server can have a role of its own
that only reads and writes rows. Create it once, as the owner; the first line needs a role
that may create roles. Then give `lumi migrate` and `lumi serve` different values of
`DATABASE_URL`. With Compose that takes a file of your own that sets it for `lumi`:

```sql
create role lumi_server login password '…';
grant usage on schema public to lumi_server;
grant select, insert, update, delete on all tables in schema public to lumi_server;
grant usage, select on all sequences in schema public to lumi_server;
alter default privileges in schema public grant select, insert, update, delete on tables to lumi_server;
alter default privileges in schema public grant usage, select on sequences to lumi_server;
```

## On one machine

[`deploy/compose.yaml`](../deploy/compose.yaml) runs PostgreSQL and the server. It
needs Docker with Compose 2.24 or later.

1. Create the [Slack app](#slack-app).
2. Copy `deploy/.env.example` to `deploy/.env`, readable for you alone, and fill in
   what you use. `POSTGRES_PASSWORD` goes into an address, so make it with
   `openssl rand -hex 24`.
3. Check the settings and start:

   ```sh
   cd deploy
   docker compose run --rm --no-deps lumi check
   docker compose up -d --wait
   docker compose exec lumi lumi admin <your name>
   ```

4. Put a proxy with a certificate in front of port 8080 (`LUMI_PORT`), which is open
   on this machine only. See [settings pages](#settings-pages) for what it must send.
5. Sign in, add the bot to Slack, add connections, invite the bot to a channel.

For work on code add `-f compose.yaml -f compose.sandbox.yaml` to every command, or
set `COMPOSE_FILE=compose.yaml:compose.sandbox.yaml`, and read
[its warning](#sandboxes-with-docker) first. `DOCKER_GID` is what
`stat -c %g /var/run/docker.sock` prints.

## In Kubernetes

The files in [`deploy/kubernetes`](../deploy/kubernetes) are templates. Copy them to
where you keep your manifests and adapt them.

| File | Holds |
| --- | --- |
| `lumi.yaml` | the server with its settings, service, network policy |
| `secret.example.yaml` | the names of the secrets. Create the Secret `lumi` with your own means |
| `sandboxes.yaml` | only for work on code: namespace, template and rights of the sandboxes, their proxy, the network policies |

- Set the image in all places to the same `sha-<commit>`, best with its digest.
- PostgreSQL is not included. Use a managed one, or an operator that makes backups.
- The migrations run in an init container. The new pod must be ready before the old
  one ends, so a wrong setting or a failed migration leaves the old one at work.
- `terminationGracePeriodSeconds` is 150, because a change that a tool has begun may
  take two minutes to end.
- `GOMEMLIMIT` stays about a tenth below the memory limit.
- Send `ADMIN_PUBLIC_URL` to the Service with your ingress or gateway, which must set
  `X-Forwarded-Proto`. The network policy lets every pod reach port 8080; narrow it to
  your ingress.
- `kubectl -n lumi exec deploy/lumi -c lumi -- lumi admin <name>` creates the first
  administrator.
- To check changed settings before a deploy, run the image with the same environment
  and the argument `check`, for example in your pipeline.

## Watching it

`GET /livez`, `/healthz` and `/readyz` are for probes and monitors
([what each says](#settings-pages)). Alert when `/readyz` does not answer 200, and on the
line `run failed` in the log, which is how a dead key of a model shows. Never make
`/readyz` the readiness probe: an outage of Slack would take the settings pages and the
webhooks away.

The log is JSON on standard error, one object a line. It has IDs, names, numbers and
errors, never what people, models or tools wrote, and no credentials. For each request
there is a line `request finished`:

```json
{"level":"INFO","msg":"request finished","run":"…","team":"T0123456789","channel":"C0123456789","thread":"1700000000.000100","user":"U0123456789","kind":"mention","trigger":"","outcome":"answer","model":"claude","effort":"high","steps":4,"tools":6,"tools_failed":1,"input":51234,"output":1830,"cache_read":40210,"cache_write":9120,"usd":0.0713,"worked_s":38.2,"took_s":41}
```

`outcome` is `answer`, `silent`, `stopped`, `canceled`, `unanswered`, `replaced` (a
mention took its place), `failed` or `withheld`. The last two are worth a look: somebody
read that something went wrong, that the result cannot be shown, or nothing at all.
`trigger` is the ID of the schedule or webhook behind the request.

To see what a request in Slack did, look for its `thread`: the digits at the end of a
link to the first message of the thread, with a dot before the last six. The lines
`model step` and `tool call` with the same `run` have what happened before, with the time,
the tokens and the size of each.

With Claude a line `model step` also says whether the request could be read from the cache:

| Field | Says |
| --- | --- |
| `prefix_same` | `true`: the request began with everything the step before had sent. `false`: it did not. It is missing at the first step of a request and at the first one after a restart, after a change of model and after a pause: the request waited for the answer of a person, or until Slack said who may use the bot |
| `tools_hash`, `system_hash` | marks of the tools Claude reads from the start and of the instructions. A tool that a search finds is in neither |
| `messages_hash` | a mark of the whole conversation with model and effort. It is another one at every step; two requests have the same one only when they are the same |
| `tool_choice` | `none` where the model may call no tool any more: the last step, too little time, the second try of an answer that missed its form |

- `prefix_same` is `true` and `cache_read` is 0: the provider or the gateway lost it, or more
  than five minutes lay between the steps. One such step proves nothing; look at the share.
- `prefix_same` is `false`: compare with the line before. Another `tools_hash`: a tool was
  declared in full, a connection changed, or web search ended because private data came in.
  Another `system_hash`: settings, skills or the list of tools changed. Another
  `tool_choice`: only the messages are read again. All of these alike: the messages changed,
  most likely because a long conversation was shortened. A changed skill, a note of the bot
  about a reply that was cut off and another effort do it too.

The marks are made with a key that the process draws at its start. Compare them only
between two starts, and do not look for the same one after a deploy.

| Message | What to do |
| --- | --- |
| `model request failed` with `status` 400, and the request goes on | the provider refused the reasoning or the deferred tools of the request, and it was sent once more without (MDL-23, MDL-41). If every request to Claude has it, the gateway does not take deferred tools: answers are right, but each search costs the cache |
| `run failed` | `status` and `reason` are of the provider: a wrong key, no credit, a model that is gone |
| `run failed; the database refuses to store it` | a bug, unless PostgreSQL is at one of its limits: report it with `error` |
| `run crashed`, `tool crashed`, `a request to the server crashed`, `work in the background crashed…` | a bug: report it with `error` and `stack` |
| `run given up: it broke off again and again…` | three times in a row. With `run interrupted…` before it, that line has the reason: a bug, report it with `error`. Without it the process ended each time, most likely because it ran out of memory; look at its limit and at the files of the thread |
| `connection refused by its service`, `connection left out` | renew the credential of the connection in the settings |
| `slack event given up`, `answer given up` | Slack refused for a long time; the line has its reason |
| `merge requests not followed` | the database, `error` has the reason. It is tried again every half a minute; until then nobody reads how a pipeline ends |
| `merge request not read…`, `a GitLab comment waits…`, `the to-dos of the GitLab user are not read…` | GitLab or Slack did not answer or refused; `error` has the reason. The next look follows by itself |
| `the database does not answer; the process ends…`, `the search for open work failed…` | the database or the network to it is down. Once it is back, the bot goes on by itself |
| `the database answers but does not store; the run waits` | `error` has the reason, most likely a full disk. Make space; the requests wait and go on by themselves. Until then `/readyz` answers 503 |
| `run waits: slack does not say who may use the bot` | Slack limits the calls or is out of order. The request goes on by itself; after six hours it ends |
| `the process ends` | `error` says why the server or the proxy did not start or could not go on, such as every wrong setting |
| `the process ends` with `lost the lock that makes this the only working process` | the connection to the database broke, so another process may work now. This one ended with status 1, and whatever runs it has to start it again. If it happens often, look at PostgreSQL, the network to it and what stands between them |
| `the process before this one ended without a stop` | it was killed, its machine was, or it lost the database for more than two minutes |

`lumi ask` runs one question the way the bot would and prints the answer with
everything behind it: the instructions, the tools, each step, each call with its
result, tokens, price and time. It posts nothing to Slack and changes nothing, so it
works beside the server and answers what the log cannot: why did it say that? Run it
where the server runs, with `docker compose exec lumi` or `kubectl -n lumi exec
deploy/lumi -c lumi --` in front:

```sh
lumi ask "Which pipeline failed last night?"                      # standard instructions, no connections
lumi ask -channel C0123456789 "Which pipeline failed last night?" # as in this channel
lumi ask -channel C0123456789 -model gpt -effort high -json -     # another model, question from standard input, JSON
```

Whoever runs it reads everything the connections of the channel can read, and with a link
in the question the thread behind it, in every channel the bot is in. The question
comes from no thread, so the search of Slack and the list of the threads of the channel
are missing. Its cost is in the usage records under `ask` and counts for the budgets of the
channel, and its calls of MCP servers count for their daily limits. Where a budget is used
up it is refused.

`lumi decide` asks the real model whether it would answer messages nobody addressed to
the bot. Run it after a change of a text in `internal/decide/prompts` and before
another model decides (`THREAD_REPLY_MODEL`). The cases are made up and their right verdict is
known; [cases.json](../internal/decide/cases.json) has some for each prompt. It reads
them from the standard input, so it runs where the settings of the models are, also beside
the server:

```sh
kubectl -n lumi exec -i deploy/lumi -c lumi -- lumi decide < internal/decide/cases.json
docker compose exec -T lumi lumi decide -n 5 < internal/decide/cases.json # five times each instead of three
```

It prints the model, each case with a wrong verdict or a failed call, and a total for each
prompt, and ends with status 1 when a single verdict is wrong. To try a new text against
the version that runs, put it into the file; it is then sent in place of the text of the
program for the cases of that prompt, `thread`, `message` or `alert`:

```sh
jq --rawfile text internal/decide/prompts/alert.md '.prompts.alert = $text' internal/decide/cases.json |
  kubectl -n lumi exec -i deploy/lumi -c lumi -- lumi decide
```

A call starts every 2 seconds, so the 108 calls of the file take a little under four minutes
and print nothing until the end. The server uses the same key and shares the provider's limit
per minute with them: never start two runs at once. When the provider refuses a request
because of the limit (HTTP 429), the run starts no further call, names the calls that were not made
and ends with status 1. Wait a few minutes and repeat it. Ctrl-C at the commands above ends
only `kubectl` or `docker`, because they have no terminal; the run in the container may go on
until its end, so wait four minutes before the next one.

It needs no database and posts nothing. The provider bills the calls, three for each case,
but the usage records do not have them. A new case needs one right answer by the text of the
prompt; one that people would argue about makes every run fail.

## Deploying and going back

1. Make a [backup](#backup-and-restore).
2. Take over what changed in `deploy/` since your version, all files together.
3. Change the tag of both images and start: `docker compose up -d --wait`, or your
   deploy to Kubernetes.
4. See `working` in the log. A sandbox that still runs from a version that speaks
   another protocol is replaced when its thread needs it next: the thread gets its changes
   as last stored, and a command that was running there is cut off.
5. If the bot works on code, [prove that its sandboxes are shut in](#prove-that-they-are-shut-in).

A stop loses nothing. What a tool has begun to change is finished; everything else
continues with the new version from its last step, and people read their answers a
little later. Slack sends messages again that nobody took.

To go back, start the version before in the same way. A release only adds to the
database, so the version before works on it and says in its log which migrations it
does not know. Never undo a migration by hand; when a release has damaged data,
restore the backup.

**Going back past migration `0011_provided_files.sql`** is not safe while threads exist that
put a file into their sandbox. The version before does not know of these files: in such a
thread it takes requests from GitLab comments again, whose answers everybody in the project
can read, and its package cache can go to other threads again. Both can then hold content of
the file. Stop the server and see whether there are such threads:

```sql
select count(distinct conversation_id) as threads, max(s.used_at) + interval '30 days' as until
from provided_files join sandboxes s using (conversation_id);
```

- With 0 threads, go back as above.
- Otherwise start the version before only without work on code: without
  `compose.sandbox.yaml`, or in Kubernetes without the ConfigMap `lumi-sandboxes`. It then
  makes no sandbox, follows no merge request and answers no GitLab comment. Turn work on
  code on again only with a version that has this migration.
- To go back with work on code, stay on a version that has the migration, with work on code
  on, until the query says 0. A thread drops out by itself 30 days after its last request;
  `until` is the earliest time for all of them, and each new request or file moves it. Do not
  delete the rows by hand: the stored changes can still hold the content.

**Going back past migration `0012_results.sql`** is safe. The version before ends the drafts of
merge requests by itself again when their pipeline has passed. It shows the state in a message
of its own, and the lines and buttons below earlier answers stay as they were, without effect.
Once this version works again, the next change of a merge request puts that right.

**Going back past migration `0013_folds.sql`** is safe. The version before folds nothing and
answers no press on **Details**, and a change of the state of a merge request can bring
folded results back whole. Those stay whole when this version works again; whatever was still
due folds then, unless it is older than a day and its next try fails.

**Going back past migration `0014_allowed_projects.sql`** is safe. The version before asks for
a confirmation of each new plan again, and goes on with the plans in force. To a question that
waits with **Allow changes** or **Build it** it does not know the answer: it shows the plan
again with its own buttons. What was allowed in a thread counts again when this version works
again.

**Going back past migration `0015_steered_threads.sql`** is safe. The version before needs a mention
for every change again. It does not know that a `stop` or the last merge ends the steering, so
before this version works again, end it in every thread:

```sh
psql "$DATABASE_URL" -c "update conversations set steered = false where steered"
```

`lumi migrate` does everything or nothing. It waits at most 10 seconds for a table
that somebody uses and then fails with nothing changed; run it again.

## Backup and restore

Everything is in the database, so a copy of it is a complete backup, also while the
server works:

```sh
docker compose exec -T postgres pg_dump -U lumi -Fc lumi > lumi.dump   # Compose
pg_dump -Fc -f lumi.dump "$DATABASE_URL"                               # elsewhere
```

A backup holds conversations and their files, so protect it like them. Credentials in
it are encrypted, and `ENCRYPTION_KEY` is not in it. You need both.

To restore, stop the server, replace the database by an empty one and fill it:

```sh
docker compose stop lumi
docker compose exec -T postgres dropdb -U lumi lumi
docker compose exec -T postgres createdb -U lumi lumi
docker compose exec -T postgres pg_restore -U lumi --no-owner --exit-on-error -d lumi < lumi.dump
```

If the server has [a role of its own](#postgresql), a new PostgreSQL needs both roles
first, under the names they had: the owner of the database and the role of the server.
The backup holds their rights, not the roles, and `pg_restore` stops without them. Run it
as the owner. After a restore that failed, start again with an empty database.

Then start the same version or a newer one. The server sees that this is another
database than the one it ran on, and continues nothing that was open in it: it may
have been finished after the backup, and nobody wants an answer or a change twice.
Schedules and follow-ups that are due already are skipped. The log names each thread
(`request of the backup not continued`), so you can tell the people to ask again. Merge
requests from before the backup are no longer followed until the bot publishes to them
again; look after them in GitLab.
Everything newer than the backup is gone; Slack still has the threads, and the bot
reads them again.

- A snapshot of a disk or of a managed database looks like the same database. Say so
  before the server starts on it: `update installation set home = 'restored';`
- To move the bot to another PostgreSQL, stop the server first, copy, and run
  `update installation set home = '';` in the copy. Then nothing is given up: open requests
  go on there. Never do that with a backup of a server that went on working.
- A server on a copy is the bot: it answers and runs the schedules of all channels. To
  look into a backup, use `psql`. Or run `update workspaces set bot_token = '';` first and
  start the server without `SLACK_APP_TOKEN` and `SANDBOX_IMAGE`; with the second it would
  delete the sandboxes of the real one.
- Try a restore before you need one.

### A lost encryption key

Without `ENCRYPTION_KEY` the stored credentials cannot be opened, and the server does
not start with another key. Everything else is still there. Set a new key, delete the
credentials and enter them again:

```sql
update workspaces set bot_token = '';
update connections set credential = null where credential is not null;
```

Start the server, choose **Add to Slack** for each workspace and enter the credential
of each connection. Do the same to replace a key that has leaked, and renew the
credentials at their services as well.

## What is kept

| What | How long |
| --- | --- |
| Events of Slack, once handled | 7 days |
| Operational notes that threads of a workspace share | 1 to 48 hours, as the note says; they are deleted in the hourly cleanup after that |
| Which untrusted bots were ignored in a channel, with name and count and without their messages | 30 days after the last message, at most 20 bots for each channel |
| A hash of the title of each monitoring alert, to recognise a repeat, with how often it came in 30 days | until the alert is deleted, or the next alert of its channel after 30 days |
| What the model remembers of a conversation, with files and results of tools | 90 days after its last request. The thread in Slack is read again when somebody asks later |
| A conversation in a [direct message](../specs/direct.md), with its questions, answers and votes | deleted entirely 90 days after its last request. Its usage records stay as below |
| Usage records, with who, when and cost and without text | 400 days |
| Work on code that was not published | 30 days after its last use |
| Requests with their corrections, questions, plans and answers, the projects that were allowed in a thread, who asked, votes, written feedback until an administrator deletes it, the history of the settings; all of this in channels, not in direct messages | for ever |

## Settings pages

Set `ADMIN_PUBLIC_URL` to the public address of the server, such as
`https://lumi.example.com`, without a path. Without it the pages, the API and
[webhooks](#webhooks) are off, and the bot links to no settings in Slack. The server
speaks HTTP on `LISTEN` (`:8080`), so put a proxy with a certificate in front of it.
The proxy must set `X-Forwarded-Proto: https` itself and never pass on the one of the
sender: requests without it are refused. Only the health checks work without HTTPS:

| Address | Answers 200 | For |
| --- | --- | --- |
| `/livez` | always | restarting a process that hangs |
| `/healthz` | while the process can use its database | the proxy |
| `/readyz` | the same, unless a request waits because the database does not store, or the process has had no connection to Slack for three minutes. The body says whether this process works and is connected to Slack | people and monitors |

Create the first administrator with `lumi admin <name>` where the server runs, with
its environment. It prints a password once; sign in and change it under your name.
The same command lets an administrator in again whose password is lost, unless
passwords are turned off. Do not use it for a member, whom it makes an administrator: an
administrator gives them a new password under **Accounts**.

**Single sign-on.** Register a confidential OpenID Connect client with your
provider, with the redirect address `<ADMIN_PUBLIC_URL>/login/oidc/callback` and the
scopes `openid email`. Then set all four:

| Variable | Value |
| --- | --- |
| `ADMIN_OIDC_ISSUER` | the address of the provider, such as `https://accounts.example.com` |
| `ADMIN_OIDC_CLIENT_ID`, `ADMIN_OIDC_CLIENT_SECRET` | the client |
| `ADMIN_OIDC_EMAIL_DOMAINS` | the domains that may sign in, separated by commas; a subdomain needs its own entry |

- The provider must send `email` and `email_verified: true`. Microsoft Entra ID
  sends no `email_verified` and does not work.
- With Google (`https://accounts.google.com`) the account must also belong to a
  Workspace with one of the domains, which keeps out personal accounts that use an
  address of the company.
- The server needs HTTPS to the provider. For Google that is `accounts.google.com`
  and `oauth2.googleapis.com`.
- Everybody of these domains becomes a member with the first sign-in. Make one of
  them an administrator under **Accounts**, then `ADMIN_PASSWORD_LOGIN=false` turns
  passwords off. To get in without single sign-on, set it to `true` again.

### API

`lumi token <name>` or **API tokens** creates a token; send it as
`Authorization: Bearer <token>`. It can do whatever an administrator can and does not
expire, so give each script its own and delete it when the script goes.

Bodies and answers are JSON, and a change answers with the new state. `null` takes the
default, and an unknown field is refused. So is, with status 409, a change made on an old
state: send the `fingerprint` of the last `GET`, its `revision` as `expectedRevision` or its
`configRevision` as `expectedConfigRevision`. `<team>` stands for
`/api/installations/<team ID>`, `<channel>` for `<team>/channels/<channel ID>`.

The channel ID `direct` stands for the shared settings of all
[direct messages](../specs/direct.md). It works with `<channel>` itself, `/tools`,
`/model`, `/prompt`, `/budget`, `/mcp-servers`, their `/limits` and `/skills`; every other
address answers 404, and `<team>/channels` does not list it. The ID of a single direct
message (`D…`) answers 404 everywhere.

| Address | Methods | Fields of a change |
| --- | --- | --- |
| `/api/installations` | `GET` | |
| `/api/installations/authorize` | `POST` | none; answers with the link of **Add to Slack** |
| `<team>` | `PATCH`, `DELETE` | `trustedBotSenders`: a list of `botId` with `allChannels` or `channelIds` |
| `<team>/channels` | `GET` | `?live=1` adds those of Slack, `&refresh=1` asks Slack anew |
| `<channel>` | `PUT` | `enabled` |
| `<team>/cross-post` | `GET`, `PUT` | `crossPost` |
| `<team>/model` | `GET`, `PUT` | `key`, always; `planningKey`, `codingKey`, `effort` |
| `<channel>/model` | `PUT` | the same, and `fingerprint` |
| `<team>/prompt` | `GET`, `PUT` | `text` |
| `<channel>/prompt` | `PUT` | the same, and `fingerprint` |
| `<channel>/replies` | `PUT` | `autoReplies`, `newThreads`, `fingerprint` |
| `<team>/budget`, `<channel>/budget` | `GET`, `PUT` | `monthlyUsd`, such as `"49.99"` |
| `<team>/tools` | `GET`, `POST` | `kind`, `label`, `note`, `settings`, `credential`, `status`: `enabled` or `disabled` |
| `<team>/tools/<ID>` | `PUT`, `DELETE` | the same without `kind`; what is left out stays |
| `<channel>/tools` | `GET` | all settings of the channel, with their `fingerprint` |
| `<channel>/tools/<kind>` | `PUT`, `DELETE` | `instanceId`: the ID of a connection |
| `<team>/skills` | `GET`, `POST` | `slug`, `description`, `instructions`, `enabled`, `scope`: `all_channels` or `selected_channels`, or `channelId` for a skill of one channel |
| `<team>/skills/<ID>` | `GET`, `PATCH`, `DELETE` | the same without `channelId`; always `expectedRevision` |
| `<channel>/skills` | `GET`, `PUT` | `skillIds`, `fingerprint` |
| `<team>/mcp-servers` | `GET`, `POST` | `slug`, `label`, `endpoint`, and `token` or `tokenUrl`, `clientId` and `clientSecret`; `giveToNewChannels`, `membersCanAssign` |
| `<team>/mcp-servers/<ID>` | `GET`, `PATCH`, `DELETE` | the same; `mode`: `auto` with `denied`, or `custom` with `allowed`, a list of `name` with `schemaHash`; `whenToUse`; always `expectedConfigRevision` |
| `<channel>/mcp-servers` | `GET`, `PUT` | `serverIds`, `fingerprint` |
| `<team>/mcp-servers/<ID>/limits`, `<channel>/mcp-servers/<ID>/limits` | `GET`, `PUT` | `tool`, `dailyCalls` |
| `/api/audit` | `GET` | `?limit=` up to 1000 |
| `/api/costs`, `/costs.csv` | `GET` | `?from=2026-11-01&to=2026-11-30&group=`: `day`, `channel`, `purpose`, `model` or `route`. A line of the file has the key of its group, then `label`, `requests`, `completed_requests`, `failed_requests`, `interrupted_requests`, `input_tokens`, `output_tokens`, `agent_model_estimate_usd`, `priced_steps`, `steps` |

## Slack app

1. Put the host of `ADMIN_PUBLIC_URL` into `redirect_urls` of the
   [manifest](../deploy/slack-app-settings.json), choose a name, and create the app
   with **Create New App → From a manifest**. It asks for the scopes and events the
   bot uses.
2. Create an app-level token with the scope `connections:write` and set it as
   `SLACK_APP_TOKEN`. One app belongs to one database: Slack gives each event to
   only one of the connections of an app.
3. Set `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`, open **Workspaces** and choose
   **Add to Slack**. The link works for ten minutes and once, so somebody else who
   may install apps can use it. Send it to nobody else: it can add any workspace, and
   everybody there can then use the bot at your cost.
4. Invite the bot to a channel, which turns the channel on.
5. For [direct messages](../specs/direct.md) open the page **Direct messages** of the
   workspace, choose tools and a budget, and turn them on. They are off at first.

Install the app again the same way after its scopes changed; that stores the new
token. `chat:write.public` is optional: without it the bot posts in another channel
only where it was invited.

An app that was created before the bot answered direct messages needs three changes in
its settings at Slack: the scopes `im:history` and `im:read`, the event `message.im`, and
under **App Home** the Messages tab with **Allow users to send Slash commands and messages
from the messages tab**. Then choose **Add to Slack** again. Set tools and budget on the page
**Direct messages** before that: from then on every full member can write to the bot, if
the page says **On**. The page names a scope that is missing, not a missing event or tab.
To stop them at once, turn them off there; people then read that the bot does not answer.

## Sandboxes

Work on code needs a place to run it ([spec](../specs/sandbox.md)). The server
makes one sandbox for each thread and removes it again. Without `SANDBOX_IMAGE`
there is no work on code.

| Setting | Meaning |
| --- | --- |
| `SANDBOX_IMAGE` | Image of the sandbox, `ghcr.io/fooku18/support-bot-sandbox` with the tag of the server |
| `SANDBOX_POD_TEMPLATE` | The template below, or its path in `SANDBOX_POD_TEMPLATE_FILE`. The sandboxes are then pods |
| `SANDBOX_NETWORK` | Name of a Docker network. The sandboxes are then containers in it |
| `SANDBOX_PROXY` | Address of [their proxy](#the-proxy-of-the-sandboxes), such as `http://egress:3128`. They get it as `HTTPS_PROXY` and `HTTP_PROXY` |
| `SANDBOX_MAX` | How many may exist at a time, default 5. Plan 8 GiB of memory for each |
| `DOCKER_HOST` | With Docker: `unix://` or `tcp://` address of the engine, default `unix:///var/run/docker.sock` |

The server needs a writable temporary directory with room for the projects it
clones, 10 GiB is ample. It reaches every sandbox on port 17080.

### Sandboxes in Kubernetes

[`deploy/kubernetes/sandboxes.yaml`](../deploy/kubernetes/sandboxes.yaml) has all of
it. Its ConfigMap `lumi-sandboxes` turns work on code on after a restart of the
server. Adapt the names of the runtime class and the storage class, and the hosts.

The runtime class must hold back hostile code, as gVisor does. Give the sandboxes a
namespace of their own: whoever may create pods in a namespace can read its secrets.

The template has one Pod with a container `sandbox` and a volume `workspace`. The
capabilities in it are for Docker inside the sandbox and count only within gVisor. A
PersistentVolumeClaim as second document is optional: with it, downloaded packages are
kept for the next sandbox of the same project. The server fills in name, labels, image
and key, and adds `SANDBOX_PROXY`. Its service account needs, in that namespace,
`create`, `get`, `list` and `delete` on `pods` and `create` and `delete` on
`persistentvolumeclaims`.

An environment variable of the container `sandbox` reaches every command. `GOPRIVATE`,
which private Go modules need, also reaches the services and builds of Docker in there.

Nothing in a pod keeps its code away from the cluster network, the metadata service of
the cloud or the other sandboxes. The [network policies](#the-proxy-in-kubernetes) do.

### Sandboxes with Docker

For development, on a machine that holds nothing else of value. It is no wall: a command
in a sandbox can take over the machine ([D22](decisions.md)), and the server needs the
Docker socket, which makes it root there too. The sandboxes share the
[network](#the-proxy-with-docker) and reach each other's ports; the daemon in each
accepts only the server.

### Prove that they are shut in

A network policy that nobody enforces shows nowhere. Run this after the first deploy and
after each change to the cluster, its network, the template or the proxy:

```sh
kubectl -n lumi exec deploy/lumi -c lumi -- lumi sandbox-check \
  -allowed registry.npmjs.org -image registry.example.com/group/image:1 10.0.0.10:443
```

It makes a sandbox with the settings of the server, prints a line for each check, removes
the sandbox and ends with a status other than 0 when one failed. `-allowed` is a host from
`EGRESS_HOSTS`; it must answer through the proxy, while a host on no list is refused, and
a sandbox must not find its address by itself. `-image`, which can be left out, must be
possible to pull. None of these may answer directly: the allowed host, the metadata
service, the database, the API of the cluster and each `host:port` after the options, such
as an internal service. Run one check at a time; it removes what one that was interrupted
left. With Docker it is `docker compose exec lumi lumi sandbox-check …`.

### When a sandbox fails

The model tells the user the reason that Docker or Kubernetes gives, and the log has
it in `sandbox ended`. When it names two versions, the images of the server and the
sandbox have different tags. Sandboxes carry the label `lumi.sandbox` in Docker and
`support-agent/sandbox-owner` in Kubernetes, each with an ID that belongs to the
database. After a crash the server removes those it does not know, so never let two
databases with the same content use one cluster.

## The proxy of the sandboxes

`lumi egress` is the only way out of a sandbox ([spec](../specs/egress.md)). It
runs from the same image as the server, needs no volume and no database, and one
instance is enough. More than one also works.

| Setting | Meaning |
| --- | --- |
| `EGRESS_HOSTS` | Hosts sandboxes may reach, `host` or `host:port`, separated by commas or line breaks. Without a port that is 443 |
| `EGRESS_INTERNAL_HOSTS` | The same for hosts of your own network, whose addresses are private |
| `LISTEN` | Default `:3128` |

At least one host or a private registry is needed. The list is what keeps the code in
a sandbox from leaving. Everything a listed host accepts can be sent there, so list
hosts that serve packages, not general storage, and no port 80 where 443 will do: on
other ports than 443 the proxy does not check which site of a CDN a tunnel is used
for. A start for most projects: `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`,
`proxy.golang.org`, `sum.golang.org`, `repo.packagist.org`. Images of Docker Hub need
`registry-1.docker.io`, `auth.docker.io` and, because it sends downloads to either,
`production.cloudfront.docker.com` and `production.cloudflare.docker.com`.

**When a tool in a sandbox fails** with `403 Forbidden (egress denied example.org:443)`,
the proxy refused the host. Its log says what to add to which setting:

```json
{"level":"WARN","msg":"egress denied","host":"example.org","port":443,"sandbox":"10.0.4.17","reason":"the host is not on the sandbox egress allowlist","advice":"add example.org:443 to EGRESS_HOSTS"}
```

`unrecognized name` in a TLS error means that a tool opened a tunnel to an allowed host
and asked for another one in it; the log names both. `egress failed` means that the
host is allowed and did not answer. A change of the
settings needs a restart of the proxy, which cuts off running downloads.

### The proxy with Docker

The sandboxes stand in a network without a way out. The proxy is in that one and in
one that has it. Put nothing else but the server into either: whoever reaches the proxy
can use it, the private images included.

[`deploy/compose.sandbox.yaml`](../deploy/compose.sandbox.yaml) has it that way. The
server joins the network of the sandboxes as well, because it talks to them. Use Docker
26 or later: before, the DNS of an `internal` network also asked outside, and a query can
carry data out.

### The proxy in Kubernetes

It is a Deployment with the argument `egress`, a Service on port 3128 and the probe
`GET /livez` on the same port, without a service account token. Leave its memory limit at
1 GiB: at rest it uses about 10 MiB, but a hostile sandbox can make it use several
hundred. In a service mesh keep the name `tcp-proxy` of the port, so that the mesh leaves
it alone.

NetworkPolicies make the proxy the only way out, if the network plugin of the cluster
enforces them. Without them it is an offer, which
[`lumi sandbox-check`](#prove-that-they-are-shut-in) finds. If a listed host has another port than 443 or
80, add it to the last rule of the policy `lumi-egress`.

The template gives a sandbox no name server, because a query for a name can carry data out.
You may give it one that knows only names inside the cluster and never asks outside. Then
let the NetworkPolicy `sandboxes` allow DNS to that name server and to no other, and run
[`lumi sandbox-check`](#prove-that-they-are-shut-in) afterwards.

Without a name server a sandbox needs the address of the proxy instead of its name. In
`lumi.yaml` Kubernetes puts that of the Service `lumi-egress` into `SANDBOX_PROXY`. The
Service must be in the namespace of the server and there before the server starts.
Restart the server after you made it anew.

### Images of a private registry

The proxy pulls with its own login and answers under the registry's name, so image
references stay as they are and no sandbox holds a login. All settings are needed:

| Setting | Meaning |
| --- | --- |
| `REGISTRY_PROXY_HOST` | The registry as image references name it, such as `registry.example.com`. It need not be in `EGRESS_HOSTS` |
| `REGISTRY_PROXY_ALLOWED_PREFIXES` | Repositories sandboxes may pull, such as `group/images, group/tools/base` |
| `REGISTRY_PROXY_TOKEN_REALM` | Address of the registry's token service. `curl -i https://registry.example.com/v2/` shows it as `realm` |
| `REGISTRY_PROXY_REDIRECT_HOSTS` | Hosts the registry sends downloads to, usually its object storage |
| `REGISTRY_PROXY_CREDENTIALS_FILE` | A Docker `config.json` with the login under `auths`. Use an account that can only pull |
| `REGISTRY_PROXY_TLS_CERT_FILE`, `REGISTRY_PROXY_TLS_KEY_FILE` | Certificate for the registry's name and its key, in PEM |

The certificate comes from a CA of your own that only the sandboxes trust:

```sh
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=Sandbox images" -keyout ca.key -out ca.crt
openssl req -newkey rsa:3072 -nodes -subj "/CN=registry.example.com" -keyout tls.key -out tls.csr
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -out tls.crt \
  -extfile <(echo "subjectAltName=DNS:registry.example.com")
```

The proxy gets `tls.crt` and `tls.key`, the sandboxes get `ca.crt` as
`/etc/sandbox/certs.d/registry.example.com/ca.crt`: in Kubernetes mount it in the
template, with Docker build an image from the sandbox's that contains it. Keep `ca.key`
offline. Files of the proxy that are replaced count at once. It warns in its log from
30 days before the certificate ends. If the registry itself has a certificate of a
private CA, mount that CA into the proxy and add its directory to `SSL_CERT_DIR`.

## Messages without a mention

The settings of a channel say whether the bot answers replies in its threads and new
messages there; the [spec](../specs/replies.md) says which. An app that was not made
from the [manifest](../deploy/slack-app-settings.json) needs the events
`message.channels` and `message.groups` beside `app_mention`.

- **The model that decides.** `THREAD_REPLY_MODEL` holds a key of `MODEL_CATALOG`.
  It has 5 seconds. Take a model of middle size, such as Claude Sonnet: the
  smallest ones answer more of what people say to each other.
- **Trusting another app.** Turn on new messages in its channel and let the app
  post something. The settings page of the channel then lists it under **Ignored bots**,
  where an administrator trusts it with one button, and `!config` names it. The log line
  `bot message skipped` with `reason=sender_not_trusted` holds the bot ID too.
- **Why it answered or kept quiet.** The lines `automatic reply accepted` and
  `automatic reply skipped` name the reason, channel, message and thread. The reason
  `decider` is the judgement of the model, and `decider_unavailable` means that it gave
  none. `repeated_alert` means that the alert got a line with a link to the thread of the
  same alert instead of an analysis. The others name a rule or a limit.

## Models for another try

`REANSWER_LADDER` lists the models that the buttons after a **Not helpful** vote
offer: at most two families of keys of `MODEL_CATALOG`, each from the weakest to
the strongest, such as `{"claude":["sonnet","opus"],"gemini":["flash","pro"]}`.
Without it the buttons offer the same model again and more effort.

## Cost and budgets

- **Where the figures come from.** Each request to a model is a row in the database
  with its tokens and the list price of that moment ([spec](../specs/analytics.md)).
  They are estimates: discounts of a contract and taxes are not in them, so compare
  them with the invoice before you set tight budgets. A model without a known price
  costs nothing here, and the pages say how many requests are priced. The first page
  and **Analytics** need the right `TEMP` for the database user, which PostgreSQL gives
  to everybody unless somebody revoked it.
- **Reports.** `GET /api/costs?from=2026-11-01&to=2026-11-30&group=channel` and
  `/costs.csv` with the same parameters take an API token. `group` is `day`,
  `channel`, `purpose`, `model` or `route`. Rows older than 400 days are deleted, so
  export what you need longer.
- **A budget** ([spec](../specs/budgets.md)) stops new work, not work that runs, so a
  month can end above it. The log line `request refused` with the reason
  `channel_budget_used_up` or `workspace_budget_used_up` says that one was;
  `automatic reply skipped` with the same reason is a new message in a busy channel
  that nobody was told about. Follow-ups, schedules and webhook deliveries that are
  due meanwhile are skipped, and only the log says so. An administrator raises the
  budget on the page the overview links to, and the next message is answered; a
  refused one has to be sent again. A question that waited can then be answered.

## Connections

An administrator adds a connection in the settings and assigns it to the
channels that may use it. Everybody in such a channel can ask for everything the
credential can read. So use an account whose access matches what these people
may see. The bot checks every connection when it starts and every five minutes,
and shows what is wrong with it.

To renew a credential, create the new one, enter it, wait for the check, then
revoke the old one. A field that stays empty keeps its credential. Note the date
on which a credential expires: the bot cannot see it coming.

### Slack

The connection has no credential of its own: it uses the token of the installed app.
With it the bot follows links to messages, lists earlier threads of its channel,
searches public channels and looks up people. The
[manifest](../deploy/slack-app-settings.json) has everything it needs:

| What | Scopes |
| --- | --- |
| Links and threads | `channels:history`, `groups:history`, `channels:read`, `groups:read` |
| People | `users:read`, and `users:read.email` for addresses |
| Search | `search:read.public` and the feature **Agents & AI Apps** |

Install the app again through the settings after a change of its scopes. A link is
read only when the bot is a member of that channel, so invite it where people link to.
Slack allows a search only after somebody has mentioned the bot, and the bot forgets
that at a restart: a new mention brings the search back.

### GitLab

Enter the host and an access token with the scopes `read_api` and `read_repository`. The
second is for cloning: without it the bot reads through the API but cannot look into a
project in a [sandbox](#sandboxes), and says so. The role Reporter is enough while the bot
only reads. The bot reads every project the token reaches. A personal token dies with the
account of its owner; the token of a group or a project does not. Another host needs the
token again: the stored one is never sent to it.

To open merge requests ([spec](../specs/publish.md)) the token needs the scope `api`,
which includes the two and pushing, and the role Developer in each project that may be changed. The
bot pushes only branches that begin with `support-agent/` and never merges, but only the
token and the protection of your branches make sure of that. Commits carry the name and
the commit address of its user. Without these rights the bot still answers from GitLab,
and says what is missing before it plans a change. Whether somebody edited a merge
request in the moment the bot updates it can be seen from GitLab 19.7 on. The oldest
version the bot is made for is 19.6.

With that token the bot also follows its merge requests
([spec](../specs/pipeline-watch.md)), repairs failed pipelines, answers comments that
name its user ([spec](../specs/gitlab-mentions.md)) and comments on merge requests
after somebody pressed **Start review** ([spec](../specs/review.md)). It asks GitLab
every minute or less often; nothing has to be set up there.

- Give the bot a user of its own, best the one of a group token. It reads the To-Dos
  of this user and marks them as done when it has taken them on.
- Rotate a group token, never delete and create it again. A new token has a new user,
  so comments that name the old one reach nobody, and the bot takes merge requests and
  comments of the old user for somebody else's.
- **Reviewers** of the connection takes up to five user names. They are asked for a
  review once the pipeline of a merge request of the bot has passed. Leave it empty if
  the project has its own rules.
- Everybody with the role Developer in a project can ask for a change on the bot's merge
  requests there. It is made with the access of the person in Slack whose request
  published the merge request last.
- The pipeline of a `support-agent/` branch runs before anybody has read the change, and
  its jobs can read every CI/CD variable that is not protected. So protect the variables
  and the runners that deploy.
- A comment on a line of code opens a thread. If a project demands that all threads are
  resolved, a review of the bot holds the merge back until somebody resolves them.

The server needs HTTPS to the host, on port 443.

### Jira and Confluence

Create the tokens as the account the bot should read with, at
<https://id.atlassian.com/manage-profile/security/api-tokens>, with **Create API
token with scopes**. A token belongs to one product. One is enough if the bot
needs only that product.

| Product | App | Scopes |
| --- | --- | --- |
| Jira | Jira | `read:jira-work`, `read:jira-user` |
| Confluence | Confluence | `search:confluence`, `read:page:confluence` |

- Select no scope that writes, deletes or manages. A token without scopes, or
  one for the app "Atlassian MCP", does not work.
- A token lasts at most one year.
- The cloud ID is the `cloudId` that `https://<site>/_edge/tenant_info` shows.
- The server needs HTTPS to `api.atlassian.com`.

### Datadog

A connection needs the site, such as `datadoghq.eu`, and an access token. The bot
speaks with `https://mcp.<site>/v1/mcp` only, and the server needs HTTPS to that
host. Government sites have no such server.

Create the token under **Organization Settings → Access Tokens**. A personal token
dies with the account of its owner; a **service access token** of a service account
does not. Its expiry cannot be changed later. Give it the scope `mcp_read` and the
read scopes of what the bot should see. With `mcp_read` alone every tool fails for a
missing permission.

| Data | Scopes |
| --- | --- |
| Search logs | `logs_read_data`, `logs_read_index_data` |
| Count and group logs | the above and `timeseries_query` |
| Say that logs have expired | `logs_read_config` |
| Monitors | `monitors_read` |
| Metrics | `metrics_read`, `timeseries_query` |
| Traces | `apm_read` |
| Error tracking | `error_tracking_read` |
| Dashboards | `dashboards_read` |
| Incidents | `incident_read` |
| Events | `events_read`, `timeseries_query` |
| Hosts | `hosts_read`, `timeseries_query` |
| Real user monitoring | `rum_apps_read` |

Never give it `mcp_write` or another scope that ends in `_write`. The bot leaves out
the tools that change something, but only the token makes sure: some of Datadog's
tools read or change depending on their inputs. When an answer names a missing
permission, create a new token with that read scope too. The bot sees all that the
owner of the token sees.

Datadog allows 50 calls in 10 seconds and 100,000 a month.

### Cloudflare

A connection needs an API token. Prefer one of the account (**Manage Account →
Account API Tokens**), because one of a user dies with the user. Its permissions are
all `Read`:

| Scope | Permission | Needed for |
| --- | --- | --- |
| Zone | Zone | the list of zones; no connection works without it |
| Zone | Analytics | requests, traffic, cache |
| Zone | Logs | firewall events |
| Account | Account Settings | a connection with an account ID |
| Account | Account Analytics | datasets of the whole account |

Limit its zone resources to what the bot may see, and set no filter for client
addresses. Never use a token with an `Edit` permission or the global API key. Names
of zones in the connection narrow this further, but not for data of the whole
account: leave the account ID empty when the bot must not see other zones.

Cloudflare allows 1,200 requests and 300 queries in 5 minutes. The server needs
HTTPS to `api.cloudflare.com`.

### Opsgenie

Enter the API key of a user, or better of an API integration that may only read.
A key sees the routing, the schedules and the alerts of the whole account.
Accounts in the EU region do not work.

The server needs HTTPS to `api.opsgenie.com`.

### Optimizely

Enter a [personal access token](https://docs.developers.optimizely.com/feature-experimentation/docs/personal-access-tokens).
It has no scopes and can do what its user can; the bot only reads. The user's
access decides which projects the bot sees, so a user with a read-only role in
only those projects is the safest. The names and descriptions of the projects in
Optimizely are what the model chooses by.

The server needs HTTPS to `api.optimizely.com`.

### Web pages and web search

Both are connections without a credential. An administrator adds **Web fetch** and
**Web search** once and gives them to the channels that may use them.

Web fetch needs a model at Google that opens the page:

| Setting | Meaning |
| --- | --- |
| `PAGE_READER_MODEL` | A Gemini model that can read a URL, such as `gemini-flash-latest`. It also describes videos. What it costs is in no figure and no budget of the bot |
| `PAGE_READER_API_KEY` | A key of the Gemini API |
| `PAGE_READER_BASE_URL` | Only for a gateway. It must pass on the tool `urlContext` |

Google opens the page, not the server, so a page inside your network cannot be read. The
address and the question go to Google, without the company's data around them: the bot
reads only a link that a person sent, and after a tool has brought private data into a
thread the model can no longer search there. Use a paid key, because Google may use what
is sent with a free one.

Web search belongs to the model. Set `"webSearch": true` in `MODEL_CATALOG` on each
model whose provider has it and whose gateway passes it on. In a channel whose model has
no search, the connection does nothing. Where the bot can change code, a request may
search without the connection too, as long as no tool has read private data; leave
`webSearch` out of the models that must not search at all.

### Remote MCP servers

The bot can use the read tools of any server that speaks MCP over HTTPS on port 443
([spec](../specs/mcp.md)). Add it under **Connections**, then choose its tools on its
page: a new server offers none.

- Give it an account that can only read. The bot trusts what a server says about its
  tools, and only the account makes sure.
- **Bearer token**: 16 or more characters. For access tokens that expire, give the token
  URL, a client ID and a client secret. The token URL has the host of the server, takes
  the secret by HTTP Basic (`client_secret_basic`) and answers `token_type` `Bearer` and
  `expires_in`. A token that lives less than half a minute leaves gaps.
- A tool such as `execute_query` is blocked by its name. Select it in **Custom** only if
  the server itself refuses writes.
- A server that asks before an expensive call answers
  `{"error": "confirmation_required"}` and runs the call when it comes again with
  `confirmed: true`. The requester then decides with a button. Look for `mcp approval` in
  the log to see what became of a call, and for `the requester did not press` when nobody
  allowed it; neither names arguments.
- Limits for each day count calls, not cost.
- The bot tells people in the other channels of the workspace that a server exists, by its
  label, and who can add it. So choose a label that says what the server is for and that
  everybody there may read.
- **Channel members can add this server**, on its page, lets people give it to the channels
  they are in. It is off at first. They need single sign-on, and the Slack app the scope
  `users:read.email`.
- The server must be reachable as [described below](#connections-of-the-server).

## Webhooks

A webhook lets another system wake the bot in a channel. It needs the same
`ADMIN_PUBLIC_URL` and the same proxy as the [settings pages](#settings-pages).
Webhooks and schedules are added on the pages of a channel, by administrators and by
members of the channel who use single sign-on, or by asking the bot in a thread. The
pages find a member by e-mail address, for which the Slack app needs the scope
`users:read.email`.

- The systems that send deliveries must reach `/hooks/` through the proxy, also when
  the pages are open to your own network only.
- The address of a webhook holds its secret. Keep the path out of the access log of
  the proxy. Whoever has the address can wake the bot; a new webhook replaces one
  that has leaked.
- 202 means that the delivery is stored and will run. A sender should repeat it after
  a 429 or 503, with the same `Idempotency-Key`, `Webhook-Id` or
  `X-GitHub-Delivery`, so that it never runs twice.
- When a run fails, the channel reads nothing. Look for `nothing is posted` in the log;
  the line has the ID of the webhook.

## Cross-posts

Cross-posting is off until an administrator turns it on for a whole workspace. It
then holds for every public channel in which the bot is on. When it is turned off, a
card that is open already posts nothing.

One request can name up to 80 channels, which get the same message after one press on
Post. When somebody names the destination only in words, the bot offers matching public
channels. For that it needs the [Slack](#slack) connection in the channel of the thread
and its scope for searches. Without them it asks for the channel, picked with `#`.

A request can also describe the channels, such as "all channels that are not alert
channels". The bot then chooses among the public channels it is a member of, by their
names, topics and purposes, and needs neither the connection nor another scope. When it
says that it could not read the complete list of its channels, look for
`list_unavailable` in the log: `error` in that line names the cause.

The Slack app may post in public channels that it has not joined only with the scope
`chat:write.public`. The [manifest](../deploy/slack-app-settings.json) has it. Without
it, invite the bot to the destination. A new scope counts after the app was installed
again, through the settings or on Slack's own pages. If Slack gives the bot another
token then, install it through the settings, which store the token.

## Connections of the server

The server connects directly to Slack, the models and the services of its
connections. The NetworkPolicy in `lumi.yaml` lets it out to DNS, to the ports 443, 80,
5432 (PostgreSQL) and 6443 (the API of the cluster) everywhere, and to the sandboxes on
port 17080. When your database, gateway, proxy or a service has another port, add it there.

With `HTTPS_PROXY` set, the requests to Slack, the models and the services go through
that proxy instead, and `NO_PROXY` names the exceptions. So to limit the server to a
list of hosts, run a second `lumi egress` with those hosts and point the server at it.
Its `EGRESS_HOSTS` needs:

| For | Hosts |
| --- | --- |
| Slack | `slack.com`, `wss-primary.slack.com`, `wss-backup.slack.com` and `files.slack.com`. Without the second and third the bot hears nothing |
| Each entry of `MODEL_CATALOG` | the host of its gateway, or `api.anthropic.com`, `api.openai.com` and, for Vertex, `oauth2.googleapis.com` with `<location>-aiplatform.googleapis.com`. The location `global` has `aiplatform.googleapis.com`; `us` and `eu` have `aiplatform.<location>.rep.googleapis.com` |
| The page reader | the host of `PAGE_READER_BASE_URL`, or `generativelanguage.googleapis.com` |
| [Single sign-on](#settings-pages) and each [connection](#connections) | the hosts their sections name |

A host with a private address, such as a gateway in your network, belongs to
`EGRESS_INTERNAL_HOSTS` instead. For each host it refuses, the proxy logs `egress denied`
and what to add.

If a host has a certificate of a CA of your own, mount one file with the CAs of the
system and yours, and set `SSL_CERT_FILE` to its path. It then counts for everything the
server connects to, Git included. If a connection fails with `certificate signed by unknown
authority`, the file is missing at that path or lacks the CA. `lumi migrate` needs it too
when the certificate of PostgreSQL comes from that CA and `sslrootcert` does not name it.

Where somebody else chooses the address, such as that of a remote MCP server,
the server ignores `HTTPS_PROXY` and connects itself, on port 443 or 80. It needs that
way out. It reaches public addresses only. If your
network uses public addresses inside, or a service mesh sends certain names to inside
services, list them in `REFUSED_DESTINATIONS`: address ranges, host names and
`*.example.com`, separated by commas.

## Import from the TypeScript version

`lumi import` takes the settings over: workspaces, channels, connections and MCP servers
with their credentials, skills, budgets, notes, webhooks, schedules, accounts, feedback,
usage and the record of changes. The [spec](../specs/import.md) says in detail what comes
over and what does not.

1. Run the [last TypeScript version](cutover.md#the-typescript-version-in-this-repository)
   once, so that its settings service brings the old store up to date. For PostgreSQL that is
   `node apps/admin/dist/cli.js provision-postgres`.
2. Create an empty PostgreSQL database and run `lumi migrate`.
3. Give the command the environment of the server and the old store:

   | Variable | Value |
   | --- | --- |
   | `ADMIN_DATABASE_URL` | the old PostgreSQL database; a role that may only read is enough |
   | `ADMIN_DB` | or the path of the old SQLite file |
   | `ADMIN_STORE_KEY` | the key of the old credentials, also as `ADMIN_STORE_KEY_FILE` |

   With Compose they stand in `.env`, and `docker compose run --rm lumi import` runs the
   command, for a SQLite file with `-v <its folder>:/old` in front of `lumi`.
4. Run `lumi import --dry-run` and read the report. It changes nothing, and the old
   version can go on working. Correct what you want to keep, there or in
   `MODEL_CATALOG`, and run it again.
5. Stop the old version, then run `lumi import`.
6. Start `lumi serve` and work off the last part of the report. An administrator has to
   confirm each channel that is shared with another organization once: turn it off and
   on again, or confirm it on its page after somebody mentioned the bot there.

The report names workspaces, channels, connections and schedules, but no
credential. The import happens whole or not at all, and a second run changes nothing,
so a job may repeat it. The old store stays as it is: to go back, stop this version and
start the old one. What was changed here in the meantime does not go back with you.

A SQLite file that the old version has open, or had open when it was killed, consists of
three files. Give the command their folder: with the file alone, the latest changes are
missing and nothing says so. A copy made with `VACUUM INTO` is one whole file. Remove
`ADMIN_DATABASE_URL`, `ADMIN_DB` and `ADMIN_STORE_KEY` after the import; the server does
not use them.
