alter table conversations drop constraint conversations_team_id_channel_id_thread_ts_epoch_key;
alter table conversations add unique (team_id, channel_id, thread_ts);
alter table conversations
  add column muted boolean not null default false,
  add column forked_thread text not null default '',
  add column forked_ts text not null default '';

alter table messages add column epoch int not null default 1;
alter table messages alter column epoch drop default;
alter table messages drop constraint messages_pkey;
alter table messages add primary key (conversation_id, epoch, seq);

alter table channels add column next_note int not null default 1;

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
