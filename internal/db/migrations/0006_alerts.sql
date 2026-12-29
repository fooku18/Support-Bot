create table alerts (
  team_id text not null,
  channel_id text not null,
  source_ts text not null,
  key bytea not null,
  event_key text not null default '',
  created_at timestamptz not null,
  primary key (team_id, channel_id, source_ts),
  foreign key (team_id, channel_id) references channels on delete cascade
);

create index alerts_by_key on alerts (team_id, channel_id, key, created_at);
