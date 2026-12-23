alter table publications
  add column tree text not null default '',
  add column adopted text not null default '',
  add column draft text not null default '' check (draft in ('', 'begun', 'ending')),
  add column pushed_at timestamptz not null default clock_timestamp();

create table followed (
  conversation_id uuid not null,
  project_id text not null,
  commit text not null,
  look_at timestamptz not null,
  message_ts text not null default '',
  messages int not null default 0,
  shown text not null default '',
  judged text not null default '',
  line text not null default '',
  running boolean not null default false,
  repairs int not null default 0,
  repair uuid references runs on delete set null,
  halted boolean not null default false,
  ended text not null default '',
  comments json,
  primary key (conversation_id, project_id),
  foreign key (conversation_id, project_id) references publications on delete cascade
);

create table bound (
  run_id uuid primary key references runs on delete cascade,
  project_id text not null
);
