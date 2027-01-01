# Support Bot

An AI assistant for Slack that helps teams find information and understand code.
Questions, answers and results stay in the Slack thread where the work began.

It looks things up in GitLab, Jira, Confluence, Datadog, Cloudflare, Opsgenie,
Optimizely, Slack and any server that speaks MCP, reads web pages and searches the
web. Answers only read. Where work on code is turned on, the bot also makes a change
in an isolated sandbox when you ask for it, opens a draft merge request on GitLab and
follows its pipeline. It changes only projects that somebody named in the thread or allowed.

An administrator decides in the settings which of this a channel has.

## Using the bot

Invite the bot to a channel and mention it with a request:

> @Support Bot Why did the last pipeline of group/project fail?
>
> @Support Bot Which merge requests changed the date formatting last week?
>
> @Support Bot Summarize this CSV.
>
> @Support Bot Post the open alerts here every weekday at 9.
>
> @Support Bot Fix the date format in the export and open a merge request.

- It works in the thread of your message, marks the message with ⏳ and shows what it
  does. It may ask you something first.
- Go on in the same thread. It remembers what was said there, and unless the channel
  has turned that off, a clear follow-up needs no mention.
- Once it works on a code change, everybody in the channel can steer it the same way, also
  while it works, until somebody says `stop` or the last merge request is merged.
- Attach text, PDFs, pictures and short videos to your message.
- **Helpful** and **Not helpful** stand below each answer. After **Not helpful** you
  can have it answered again.

These words, alone in a message of the thread, control the bot:

| Word | What it does |
| --- | --- |
| `status` | tells you what the bot is doing |
| `cancel` | ends your request |
| `stop` | ends everything in the thread, also what is planned for later |
| `continue`, `retry` | runs a request again that ended without an answer |
| `continue <answer>` | answers a question of the bot, with a mention also one to somebody else. Questions about a code change take the reply of anybody |

And these commands stand after a mention:

| Command | What it does |
| --- | --- |
| `!help` | what the bot can do in this channel |
| `!config` | when it answers here, its model and the channel's instructions |
| `!memory` | notes for the channel that the bot reads with every request |
| `!mute`, `!unmute` | in a thread: nothing unasked |
| `!restart` | in a thread: a fresh conversation |
| `!fork <prompt>` | goes on in a new thread that knows this one |
| `!feedback` | a message to the people who run the bot |

## Starting it

You need Docker with Compose, a key for a model of Anthropic, OpenAI or Google, and a [Slack
app](docs/operations.md#slack-app) of your own.

Copy `deploy/.env.example` to `deploy/.env` and fill in what you use; the
[settings](docs/operations.md#settings-of-the-server) are explained one by one. Then:

```sh
cd deploy
docker compose run --rm --no-deps lumi check
docker compose up -d --wait
docker compose exec lumi lumi admin <your name>
```

The last command prints a password. Sign in to the settings with it, add the bot to
Slack and connect the services it may read. [On one machine](docs/operations.md#on-one-machine)
has each step in detail, with the proxy the settings pages need; there are templates [for
Kubernetes](docs/operations.md#in-kubernetes) too.

## How it is built

One Go program and one PostgreSQL database.

```mermaid
flowchart LR
    User[Team member] <-->|messages, files| Slack
    Slack <-->|Socket Mode, Web API| Bot[lumi serve]
    Admin[Administrator] -->|settings pages| Bot
    Bot <--> DB[(PostgreSQL)]
    Bot --> Model[Model provider]
    Bot --> Services[GitLab and other services]
    Bot <-->|code, commands| Sandbox[Sandbox, one per thread]
    Sandbox --> Proxy[lumi egress] --> Hosts[Allowed hosts]
```

Every step of a request is stored, so a restart loses none. Access is checked again
before each use of a tool and each post, and the model never sees a credential. A
sandbox holds none either, and reaches only the hosts an operator allowed.

## Further reading

- **Set it up and run it:** [operations](docs/operations.md).
- **What it does, in detail:** the [specs](specs/README.md).
- **Change it:** [AGENTS.md](AGENTS.md), the [architecture](docs/architecture.md) and the
  [decisions](docs/decisions.md). `go run ./cmd/check` tests it all and needs only Go and Docker.
