create table allowed_projects (
  conversation_id uuid not null references conversations on delete cascade,
  project_id text not null,
  by text not null,
  at timestamptz not null default now(),
  primary key (conversation_id, project_id)
);

create or replace view plans_in_force as
  select newest.* from (
    select distinct on (p.conversation_id) p.* from plans p left join questions q using (run_id, call_id) where q.run_id is not null or p.confirmed_at is not null
    order by p.conversation_id, coalesce(q.asked_at, p.confirmed_at) desc, p.proposed_at desc
  ) newest where confirmed_at is not null and not dropped_since(run_id);
