create table folds (
  run_id uuid not null references runs on delete cascade,
  call_id text not null default '',
  conversation_id uuid not null references conversations on delete cascade,
  message_ts text not null,
  line text not null,
  by_user text not null,
  created_at timestamptz not null,
  due_at timestamptz,
  tries int not null default 0,
  folded_at timestamptz,
  primary key (run_id, call_id)
);
create index folds_due on folds (due_at) where due_at is not null;
create index folds_by_conversation on folds (conversation_id);
