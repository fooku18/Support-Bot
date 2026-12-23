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

alter table runs
  add column origin text not null default '',
  add column origin_name text not null default '',
  add column instructions text not null default '';
create index runs_by_origin on runs (origin, created_at) where origin <> '';
