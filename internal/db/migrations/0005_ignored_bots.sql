create table ignored_bots (
  team_id text not null,
  channel_id text not null,
  bot_id text not null check (bot_id ~ '^B[A-Z0-9]{2,20}$'),
  bot_name text not null default '' check (char_length(bot_name) <= 80),
  last_seen_at timestamptz not null,
  last_message_ts text not null default '' check (last_message_ts = '' or last_message_ts ~ '^[0-9]{10,12}\.[0-9]{6}$'),
  seen_count int not null default 1 check (seen_count >= 1),
  primary key (team_id, channel_id, bot_id),
  foreign key (team_id, channel_id) references channels on delete cascade
);

create index ignored_bots_seen_idx on ignored_bots (last_seen_at);
