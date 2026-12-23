alter table channel_connections add column slot text generated always as (case when kind = 'mcp' then connection_id else kind end) stored;
alter table channel_connections drop constraint channel_connections_pkey;
alter table channel_connections add primary key (team_id, channel_id, slot);

alter table run_connections add column slot text generated always as (case when kind = 'mcp' then connection_id else kind end) stored;
alter table run_connections drop constraint run_connections_pkey;
alter table run_connections add primary key (run_id, slot);

create unique index connections_by_slug on connections (team_id, (settings->>'slug')) where kind = 'mcp';

create table mcp_servers (
  connection_id text primary key references connections on delete cascade,
  auto boolean not null default false,
  new_channels boolean not null default false,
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
