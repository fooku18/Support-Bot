create table followups (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  instruction text not null,
  cron text not null default '',
  zone text not null default '',
  created_at timestamptz not null,
  due_at timestamptz not null,
  ends_at timestamptz not null,
  unique (run_id, call_id)
);
create index followups_by_time on followups (due_at);

alter table runs drop constraint runs_outcome_check;
alter table runs add constraint runs_outcome_check check (outcome in ('', 'answer', 'silent', 'stopped', 'failed', 'canceled', 'withheld', 'unanswered', 'replaced'));

alter table runs add column read_to text not null default '';
update runs set read_to = source_ts where thread_read;
alter table runs drop column thread_read;
