create table installation (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
  home text not null default '',
  stopped boolean not null default true
);
insert into installation default values;

create table accounts (
  id bigint generated always as identity primary key,
  name text not null unique,
  password text not null default '',
  admin boolean not null default false,
  disabled boolean not null default false,
  created_at timestamptz not null default now(),
  signed_in_at timestamptz
);

create table sessions (
  id bytea primary key,
  account_id bigint not null references accounts on delete cascade,
  expires_at timestamptz not null
);
create index sessions_by_account on sessions (account_id);

create table api_tokens (
  id bigint generated always as identity primary key,
  name text not null unique,
  hash bytea not null unique,
  created_by text not null,
  created_at timestamptz not null default now()
);

create table install_links (
  id bytea primary key,
  expires_at timestamptz not null
);

create table audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  target text not null,
  detail jsonb not null default '{}'
);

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
  shared boolean not null default false,
  shared_confirmed boolean not null default false,
  enabled boolean not null default false,
  test boolean not null default false,
  model text not null default '',
  planning_model text not null default '',
  coding_model text not null default '',
  effort text not null default '',
  instructions text not null default '',
  auto_replies boolean not null default true,
  new_threads boolean not null default false,
  next_note int not null default 1,
  primary key (team_id, channel_id)
);

create table channel_notes (
  team_id text not null,
  channel_id text not null,
  id int not null,
  text text not null,
  created_by text not null,
  confirmed_by text not null,
  confirmed_at timestamptz not null,
  thread_ts text not null,
  source_ts text not null,
  primary key (team_id, channel_id, id),
  foreign key (team_id, channel_id) references channels on delete cascade
);

create table trusted_bots (
  team_id text not null references workspaces on delete cascade,
  bot_id text not null,
  everywhere boolean not null default false,
  channels text[] not null default '{}',
  primary key (team_id, bot_id),
  check (everywhere = (cardinality(channels) = 0))
);

create table budgets (
  team_id text not null references workspaces on delete cascade,
  channel_id text,
  usd numeric(9, 2) not null check (usd between 0 and 1000000),
  unique nulls not distinct (team_id, channel_id),
  foreign key (team_id, channel_id) references channels on delete cascade
);

create table skills (
  id text primary key,
  team_id text not null references workspaces on delete cascade,
  channel_id text,
  slug text not null,
  description text not null,
  instructions text not null,
  everywhere boolean not null default false,
  enabled boolean not null default true,
  revision int not null default 1,
  updated_at timestamptz not null default now(),
  unique (team_id, id),
  unique (team_id, slug),
  foreign key (team_id, channel_id) references channels on delete cascade,
  check (channel_id is null or not everywhere)
);
create index skills_by_channel on skills (team_id, channel_id);

create table channel_skills (
  team_id text not null,
  channel_id text not null,
  skill_id text not null,
  primary key (team_id, channel_id, skill_id),
  foreign key (team_id, channel_id) references channels on delete cascade,
  foreign key (team_id, skill_id) references skills (team_id, id) on delete cascade
);
create index channel_skills_by_skill on channel_skills (team_id, skill_id);

create table triggers (
  id text primary key,
  team_id text not null,
  channel_id text not null,
  kind text not null check (kind in ('schedule', 'webhook')),
  name text not null,
  instructions text not null,
  creator text not null,
  enabled boolean not null default true,
  cron text not null default '',
  zone text not null default '',
  next_run timestamptz,
  secret bytea,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (team_id, channel_id) references channels on delete cascade,
  check ((kind = 'webhook') = (secret is not null)),
  check ((kind = 'schedule') = (cron <> ''))
);
create index triggers_by_channel on triggers (team_id, channel_id, kind, created_at);
create index triggers_by_time on triggers (next_run) where enabled;

create table feedback_reports (
  id bigint generated always as identity primary key,
  team_id text not null references workspaces on delete cascade,
  channel_id text not null,
  thread_ts text not null,
  source_ts text not null,
  user_id text not null,
  text text not null,
  created_at timestamptz not null default now(),
  unique (team_id, channel_id, source_ts)
);

create table connections (
  id text primary key,
  team_id text not null references workspaces on delete cascade,
  kind text not null,
  label text not null,
  note text not null default '',
  settings jsonb not null default '{}',
  credential bytea,
  version int not null default 1,
  enabled boolean not null default true,
  problem text not null default '',
  warning text not null default '',
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (team_id, id, kind)
);
create unique index connections_by_slug on connections (team_id, (settings->>'slug')) where kind = 'mcp';

create table channel_connections (
  team_id text not null,
  channel_id text not null,
  kind text not null,
  connection_id text not null,
  slot text generated always as (case when kind = 'mcp' then connection_id else kind end) stored,
  primary key (team_id, channel_id, slot),
  foreign key (team_id, channel_id) references channels on delete cascade,
  foreign key (team_id, connection_id, kind) references connections (team_id, id, kind)
);
create index channel_connections_by_connection on channel_connections (connection_id);

create table mcp_servers (
  connection_id text primary key references connections on delete cascade,
  auto boolean not null default false,
  new_channels boolean not null default false,
  for_members boolean not null default false,
  listed_at timestamptz
);

create table mcp_tools (
  connection_id text not null references mcp_servers on delete cascade,
  name text not null,
  class text not null check (class in ('read_only', 'unannotated', 'name_blocked', 'blocked')),
  reason text not null,
  hash text not null,
  input json not null,
  reserved boolean not null,
  confirms boolean not null,
  listed boolean not null default true,
  new boolean not null,
  allowed text not null default '',
  denied boolean not null default false,
  hint text not null default '',
  primary key (connection_id, name)
);

create table mcp_limits (
  connection_id text not null references connections on delete cascade,
  team_id text not null,
  channel_id text,
  tool text not null,
  most int not null check (most between 0 and 1000000),
  foreign key (team_id, channel_id) references channels on delete cascade,
  unique nulls not distinct (connection_id, channel_id, tool)
);

create table mcp_calls (
  connection_id text not null references connections on delete cascade,
  tool text not null,
  day date not null,
  channel_id text not null,
  calls int not null,
  primary key (connection_id, tool, day, channel_id)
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
create index slack_events_handled on slack_events (handled_at) where handled_at is not null;

create table conversations (
  id uuid primary key default gen_random_uuid(),
  team_id text not null,
  channel_id text not null,
  thread_ts text not null,
  epoch int not null default 1,
  model text not null default '',
  private boolean not null default false,
  muted boolean not null default false,
  forked_thread text not null default '',
  forked_ts text not null default '',
  created_at timestamptz not null default now(),
  unique (team_id, channel_id, thread_ts)
);

create table conversation_links (
  conversation_id uuid not null references conversations on delete cascade,
  link bytea not null,
  primary key (conversation_id, link)
);

create table runs (
  id uuid primary key default gen_random_uuid(),
  event_key text not null unique,
  kind text not null,
  origin text not null default '',
  origin_name text not null default '',
  instructions text not null default '',
  conversation_id uuid not null references conversations on delete cascade,
  team_id text not null,
  channel_id text not null,
  thread_ts text not null,
  user_id text not null,
  source_ts text not null,
  read_to text not null default '',
  request text not null,
  state text not null default 'queued' check (state in ('queued', 'working', 'asking', 'waiting', 'answered', 'done')),
  outcome text not null default '' check (outcome in ('', 'answer', 'silent', 'stopped', 'failed', 'canceled', 'withheld', 'unanswered', 'replaced')),
  model text not null default '',
  effort text not null default '',
  answer text not null default '',
  answer_ts text not null default '',
  retry boolean not null default false,
  steps int not null default 0,
  worked_ms bigint not null default 0,
  crashes int not null default 0,
  reported boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  ended_at timestamptz
);
create index runs_open on runs (created_at) where state <> 'done';
create unique index runs_one_question on runs (conversation_id) where state in ('asking', 'waiting');
create index runs_unreported on runs (conversation_id) where state = 'done' and not reported;
create index runs_by_conversation on runs (conversation_id, created_at);
create index runs_by_channel on runs (team_id, channel_id, created_at);
create index runs_by_origin on runs (origin, created_at) where origin <> '';

create table run_connections (
  run_id uuid not null references runs on delete cascade,
  kind text not null,
  connection_id text not null,
  settings jsonb not null,
  slot text generated always as (case when kind = 'mcp' then connection_id else kind end) stored,
  primary key (run_id, slot)
);

create table messages (
  conversation_id uuid not null references conversations on delete cascade,
  epoch int not null,
  seq int not null,
  run_id uuid not null references runs on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  blocks json not null,
  stop text not null default '',
  created_at timestamptz not null default now(),
  primary key (conversation_id, epoch, seq)
);

create table tool_results (
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  result json not null,
  primary key (run_id, call_id)
);

create table effects (
  key text primary key,
  state text not null check (state in ('started', 'done', 'uncertain')),
  result jsonb,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create index effects_by_age on effects (started_at);

create table questions (
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  question json not null,
  message_ts text not null default '',
  asked_at timestamptz not null default now(),
  answer jsonb,
  answered_at timestamptz,
  primary key (run_id, call_id)
);

create table corrections (
  run_id uuid not null references runs on delete cascade,
  source_ts text not null,
  text text not null,
  read boolean not null default false,
  primary key (run_id, source_ts)
);

create table progress (
  run_id uuid primary key references runs on delete cascade,
  posting boolean not null default false,
  message_ts text not null default '',
  steps jsonb,
  step_updates int not null default 0
);

create table votes (
  run_id uuid not null references runs on delete cascade,
  user_id text not null,
  vote text not null check (vote in ('up', 'down')),
  reason text not null default '',
  voted_at timestamptz not null default now(),
  primary key (run_id, user_id)
);
create index votes_at on votes (voted_at);

create table followups (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  instruction text not null,
  cron text not null default '',
  zone text not null default '',
  created_at timestamptz not null,
  due_at timestamptz not null,
  ends_at timestamptz not null,
  unique (run_id, call_id)
);
create index followups_by_time on followups (due_at);

create table model_requests (
  id bigint generated always as identity primary key,
  at timestamptz not null,
  purpose text not null,
  run_id uuid,
  team_id text not null,
  channel_id text not null,
  thread_ts text not null,
  user_id text not null,
  model_key text not null,
  route text not null,
  model text not null,
  effort text not null,
  outcome text not null check (outcome in ('completed', 'failed', 'interrupted')),
  status int not null,
  duration_ms bigint not null,
  input_tokens bigint not null,
  output_tokens bigint not null,
  cache_read_tokens bigint not null,
  cache_write_tokens bigint not null,
  searches int not null,
  usd double precision,
  measured boolean generated always as (outcome = 'completed' or input_tokens + output_tokens + cache_read_tokens + cache_write_tokens > 0) stored
);
create index model_requests_at on model_requests (at);
create index model_requests_by_run on model_requests (run_id) where run_id is not null;
create index model_requests_by_channel on model_requests (team_id, channel_id, at);

create table sandbox_caches (
  name text primary key,
  projects text[] not null default '{}',
  used_at timestamptz not null
);

create table sandboxes (
  conversation_id uuid primary key references conversations on delete cascade,
  name text not null default '',
  cache text references sandbox_caches on delete set null,
  made_at timestamptz,
  used_at timestamptz not null,
  saved_at timestamptz not null,
  command text not null default '',
  checked text not null default '',
  lost text not null default '',
  news text not null default '',
  told text not null default ''
);
create unique index sandboxes_by_name on sandboxes (name) where name <> '';
create unique index sandboxes_by_cache on sandboxes (cache) where name <> '';

create table checkouts (
  conversation_id uuid not null references sandboxes on delete cascade,
  name text not null,
  project text not null,
  project_id text not null,
  url text not null,
  branch text not null,
  base text not null,
  placed text not null default '',
  changes text not null default '',
  tree text not null default '',
  bundle bytea,
  problem text not null default '',
  primary key (conversation_id, name),
  unique (conversation_id, project_id)
);

create table git_dependencies (
  conversation_id uuid not null references sandboxes on delete cascade,
  project_id text not null,
  project text not null,
  url text not null,
  branch text not null,
  placed text not null default '',
  primary key (conversation_id, project_id)
);

create table checks (
  id bigint generated always as identity primary key,
  conversation_id uuid not null,
  checkout text not null,
  dir text not null,
  command text not null,
  tree text not null,
  wrote boolean not null default false,
  run_id uuid not null,
  passed boolean not null,
  result text not null,
  ended_at timestamptz not null,
  foreign key (conversation_id, checkout) references checkouts on delete cascade
);
create index checks_by_checkout on checks (conversation_id, checkout, command);

create table plans (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations on delete cascade,
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  plan json not null,
  checked json not null,
  request text not null,
  remark text not null default '',
  proposed_at timestamptz not null default clock_timestamp(),
  confirmed_at timestamptz,
  model text not null default '',
  steps int not null default 0,
  worked_ms bigint not null default 0,
  unique (run_id, call_id)
);
create index plans_by_conversation on plans (conversation_id);

create table planned_projects (
  plan_id uuid not null references plans on delete cascade,
  project_id text not null,
  checkout text not null,
  branch text not null,
  published boolean not null,
  primary key (plan_id, project_id),
  unique (plan_id, project_id, published, branch)
);

create table routes (
  run_id uuid primary key references runs on delete cascade
);

create table offers (
  run_id uuid primary key references runs on delete cascade
);

create table publications (
  conversation_id uuid not null references conversations on delete cascade,
  project_id text not null,
  project text not null,
  plan_id uuid not null,
  published boolean not null default true check (published),
  target text not null,
  run_id uuid not null references runs on delete cascade,
  branch text not null,
  base text not null,
  commits text[] not null default '{}',
  commit text not null default '',
  tree text not null default '',
  adopted text not null default '',
  iid bigint not null default 0,
  url text not null default '',
  title text not null default '',
  draft text not null default '' check (draft in ('', 'begun', 'ending')),
  sending boolean not null default true,
  pushed_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (conversation_id, project_id),
  foreign key (plan_id, project_id, published, target) references planned_projects (plan_id, project_id, published, branch)
);

create table followed (
  conversation_id uuid not null,
  project_id text not null,
  commit text not null,
  look_at timestamptz not null,
  message_ts text not null default '',
  messages int not null default 0,
  shown text not null default '',
  judged text not null default '',
  line text not null default '',
  running boolean not null default false,
  repairs int not null default 0,
  repair uuid references runs on delete set null,
  stopped_at timestamptz,
  ended text not null default '',
  comments json,
  primary key (conversation_id, project_id),
  foreign key (conversation_id, project_id) references publications on delete cascade
);

create table bound (
  run_id uuid primary key references runs on delete cascade,
  project_id text not null
);

create table gitlab_comments (
  host text not null,
  note_id bigint not null,
  project_id text not null,
  iid bigint not null,
  team_id text not null,
  channel_id text not null,
  author text not null default '',
  run_id uuid references runs on delete set null,
  conversation_id uuid references conversations on delete set null,
  tries int not null default 0,
  reply text not null default '',
  created_at timestamptz not null,
  ended_at timestamptz,
  primary key (host, note_id)
);
create index gitlab_comments_open on gitlab_comments (note_id) where ended_at is null;
create index gitlab_comments_run on gitlab_comments (run_id);

create table reviews (
  run_id uuid not null references runs on delete cascade,
  project_id text not null,
  iid bigint not null,
  name text not null,
  url text not null,
  primary key (run_id, project_id, iid)
);

create table reviewed_commits (
  project_id text not null,
  iid bigint not null,
  commit text not null,
  run_id uuid not null,
  primary key (project_id, iid, commit),
  foreign key (run_id, project_id, iid) references reviews on delete cascade
);
create index reviewed_commits_by_run on reviewed_commits (run_id);

create table change_reviews (
  run_id uuid not null references runs on delete cascade,
  project_id text not null,
  tree text not null,
  checks text not null,
  report jsonb not null,
  primary key (run_id, project_id, tree, checks)
);

create function dropped_since(run uuid) returns boolean language sql stable as $$
  select exists (select 1 from runs c join runs r on r.conversation_id = c.conversation_id
    where r.id = run and c.outcome = 'canceled' and c.kind in ('mention', 'bot_mention', 'again', 'change') and c.model <> '' and c.created_at >= r.created_at)
$$;

create view plans_in_force as
  select newest.* from (
    select distinct on (p.conversation_id) p.* from plans p join questions q using (run_id, call_id) order by p.conversation_id, q.asked_at desc, p.proposed_at desc
  ) newest where confirmed_at is not null and not dropped_since(run_id);

create view work_begun as
  select conversation_id from plans_in_force
  union select conversation_id from publications;
