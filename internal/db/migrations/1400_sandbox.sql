create table installation (
  id text primary key default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
);
insert into installation default values;

create table sandbox_caches (
  name text primary key,
  projects text[] not null default '{}',
  used_at timestamptz not null
);

create table sandboxes (
  conversation_id uuid primary key references conversations on delete cascade,
  name text not null default '',
  cache text references sandbox_caches on delete set null,
  made_at timestamptz,
  used_at timestamptz not null,
  saved_at timestamptz not null,
  command text not null default '',
  checked text not null default '',
  lost text not null default '',
  news text not null default '',
  told text not null default ''
);
create unique index sandboxes_by_name on sandboxes (name) where name <> '';
create unique index sandboxes_by_cache on sandboxes (cache) where name <> '';

create table checkouts (
  conversation_id uuid not null references sandboxes on delete cascade,
  name text not null,
  project text not null,
  project_id text not null,
  url text not null,
  branch text not null,
  base text not null,
  placed text not null default '',
  changes text not null default '',
  tree text not null default '',
  bundle bytea,
  problem text not null default '',
  primary key (conversation_id, name),
  unique (conversation_id, project_id)
);

create table git_dependencies (
  conversation_id uuid not null references sandboxes on delete cascade,
  project_id text not null,
  project text not null,
  url text not null,
  branch text not null,
  placed text not null default '',
  primary key (conversation_id, project_id)
);

create table checks (
  id bigint generated always as identity primary key,
  conversation_id uuid not null,
  checkout text not null,
  dir text not null,
  command text not null,
  tree text not null,
  run_id uuid not null,
  passed boolean not null,
  result text not null,
  ended_at timestamptz not null,
  foreign key (conversation_id, checkout) references checkouts on delete cascade
);
create index checks_by_checkout on checks (conversation_id, checkout, command);
