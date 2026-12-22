create table workspaces (
  team_id text primary key,
  name text not null default '',
  bot_user_id text not null,
  bot_id text not null default '',
  bot_token bytea not null,
  scopes text not null default '',
  installed_by text not null default '',
  installed_at timestamptz not null default now(),
  model text not null default '',
  planning_model text not null default '',
  coding_model text not null default '',
  effort text not null default '',
  instructions text not null default '',
  cross_post boolean not null default false
);

create table channels (
  team_id text not null references workspaces on delete cascade,
  channel_id text not null,
  name text not null default '',
  private boolean not null default false,
  enabled boolean not null default false,
  test boolean not null default false,
  model text not null default '',
  planning_model text not null default '',
  coding_model text not null default '',
  effort text not null default '',
  instructions text not null default '',
  auto_replies boolean not null default true,
  new_threads boolean not null default false,
  primary key (team_id, channel_id)
);

create table slack_events (
  id text primary key,
  seq bigint generated always as identity,
  lane text not null,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  handled_at timestamptz,
  attempts int not null default 0
);
create index slack_events_open on slack_events (lane, seq) where handled_at is null;

create table conversations (
  id uuid primary key default gen_random_uuid(),
  team_id text not null,
  channel_id text not null,
  thread_ts text not null,
  epoch int not null default 1,
  private boolean not null default false,
  created_at timestamptz not null default now(),
  unique (team_id, channel_id, thread_ts, epoch)
);

create table runs (
  id uuid primary key default gen_random_uuid(),
  event_key text not null unique,
  kind text not null,
  conversation_id uuid not null references conversations on delete cascade,
  team_id text not null,
  channel_id text not null,
  thread_ts text not null,
  user_id text not null,
  source_ts text not null,
  request text not null,
  state text not null default 'queued' check (state in ('queued', 'working', 'asking', 'waiting', 'answered', 'done')),
  outcome text not null default '' check (outcome in ('', 'answer', 'stopped', 'failed', 'canceled', 'withheld', 'unanswered')),
  model text not null default '',
  effort text not null default '',
  answer text not null default '',
  retry boolean not null default false,
  steps int not null default 0,
  worked_ms bigint not null default 0,
  created_at timestamptz not null default clock_timestamp(),
  ended_at timestamptz
);
create index runs_open on runs (created_at) where state <> 'done';
create index runs_by_conversation on runs (conversation_id, created_at);

create table messages (
  conversation_id uuid not null references conversations on delete cascade,
  seq int not null,
  run_id uuid not null references runs on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  blocks jsonb not null,
  stop text not null default '',
  created_at timestamptz not null default now(),
  primary key (conversation_id, seq)
);

create table tool_results (
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  result jsonb not null,
  primary key (run_id, call_id)
);

create table effects (
  key text primary key,
  state text not null check (state in ('started', 'done', 'uncertain')),
  result jsonb,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
