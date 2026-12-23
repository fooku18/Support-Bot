create table publications (
  conversation_id uuid not null references conversations on delete cascade,
  project_id text not null,
  project text not null,
  plan_id uuid not null,
  published boolean not null default true check (published),
  target text not null,
  run_id uuid not null references runs on delete cascade,
  branch text not null,
  base text not null,
  commits text[] not null default '{}',
  commit text not null default '',
  iid bigint not null default 0,
  url text not null default '',
  title text not null default '',
  sending boolean not null default true,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (conversation_id, project_id),
  foreign key (plan_id, project_id, published, target) references planned_projects (plan_id, project_id, published, branch)
);

create view work_begun as
  select conversation_id from plans_in_force
  union select conversation_id from publications;
