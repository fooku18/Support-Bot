create unique index runs_one_question on runs (conversation_id) where state in ('asking', 'waiting');

create table questions (
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  question jsonb not null,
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
