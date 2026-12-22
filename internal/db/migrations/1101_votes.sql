create table votes (
  run_id uuid not null references runs on delete cascade,
  user_id text not null,
  vote text not null check (vote in ('up', 'down')),
  reason text not null default '',
  voted_at timestamptz not null default now(),
  primary key (run_id, user_id)
);
create index votes_at on votes (voted_at);

alter table runs add column read_to text not null default '';
alter table conversations add column model text not null default '';
