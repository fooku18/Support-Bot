create table trusted_bots (
  team_id text not null references workspaces on delete cascade,
  bot_id text not null,
  everywhere boolean not null default false,
  channels text[] not null default '{}',
  primary key (team_id, bot_id),
  check (everywhere = (cardinality(channels) = 0))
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
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (team_id, id, kind)
);

create table channel_connections (
  team_id text not null,
  channel_id text not null,
  kind text not null,
  connection_id text not null,
  primary key (team_id, channel_id, kind),
  foreign key (team_id, channel_id) references channels on delete cascade,
  foreign key (team_id, connection_id, kind) references connections (team_id, id, kind)
);
create index channel_connections_by_connection on channel_connections (connection_id);

create table run_connections (
  run_id uuid not null references runs on delete cascade,
  kind text not null,
  connection_id text not null,
  settings jsonb not null,
  primary key (run_id, kind)
);

create table audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  target text not null,
  detail jsonb not null default '{}'
);
