alter table runs add column answer_ts text not null default '';

create table progress (
  run_id uuid primary key references runs on delete cascade,
  message_ts text not null default '',
  steps jsonb,
  step_updates int not null default 0
);
