create table plans (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations on delete cascade,
  run_id uuid not null references runs on delete cascade,
  call_id text not null,
  plan json not null,
  checked json not null,
  request text not null,
  remark text not null default '',
  proposed_at timestamptz not null default clock_timestamp(),
  confirmed_at timestamptz,
  model text not null default '',
  steps int not null default 0,
  worked_ms bigint not null default 0,
  unique (run_id, call_id)
);
create index plans_by_conversation on plans (conversation_id);

create table planned_projects (
  plan_id uuid not null references plans on delete cascade,
  project_id text not null,
  checkout text not null,
  branch text not null,
  published boolean not null,
  primary key (plan_id, project_id),
  unique (plan_id, project_id, published, branch)
);

create table routes (
  run_id uuid primary key references runs on delete cascade
);

create table offers (
  run_id uuid primary key references runs on delete cascade
);

create function dropped_since(run uuid) returns boolean language sql stable as $$
  select exists (select 1 from runs c join runs r on r.conversation_id = c.conversation_id
    where r.id = run and c.outcome = 'canceled' and c.kind in ('mention', 'bot_mention', 'again', 'change') and c.model <> '' and c.created_at >= r.created_at)
$$;

create view plans_in_force as
  select newest.* from (
    select distinct on (p.conversation_id) p.* from plans p join questions q using (run_id, call_id) order by p.conversation_id, q.asked_at desc, p.proposed_at desc
  ) newest where confirmed_at is not null and not dropped_since(run_id);
