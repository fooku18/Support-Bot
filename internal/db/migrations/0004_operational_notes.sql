create table operational_notes (
  team_id text not null references workspaces on delete cascade,
  channel_id text,
  entity_key text not null check (entity_key ~ '^[a-z0-9][a-z0-9._:/-]{1,79}$'),
  status text not null check (status in ('investigating', 'identified', 'mitigated', 'resolved')),
  summary text not null check (char_length(summary) between 1 and 300),
  source_channel_id text not null,
  source_channel_name text not null,
  source_thread_ts text not null default '',
  source_run_id uuid not null,
  source_kind text not null check (source_kind in ('human_stated', 'bot_triage')),
  superseded_count int not null default 0 check (superseded_count >= 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > created_at),
  unique nulls not distinct (team_id, channel_id, entity_key),
  foreign key (team_id, channel_id) references channels on delete cascade
);

create index operational_notes_active_idx
  on operational_notes (team_id, channel_id, expires_at);

create table operational_note_calls (
  run_id uuid not null references runs on delete cascade,
  call_id text not null check (length(call_id) between 1 and 255),
  recorded_at timestamptz not null default now(),
  primary key (run_id, call_id)
);
