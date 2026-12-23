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
