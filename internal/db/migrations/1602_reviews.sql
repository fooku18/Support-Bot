create table reviews (
  run_id uuid not null references runs on delete cascade,
  project_id text not null,
  iid bigint not null,
  name text not null,
  url text not null,
  primary key (run_id, project_id, iid)
);

create table reviewed_commits (
  project_id text not null,
  iid bigint not null,
  commit text not null,
  run_id uuid not null,
  primary key (project_id, iid, commit),
  foreign key (run_id, project_id, iid) references reviews on delete cascade
);
create index reviewed_commits_by_run on reviewed_commits (run_id);

create table change_reviews (
  run_id uuid not null references runs on delete cascade,
  project_id text not null,
  tree text not null,
  checks text not null,
  report jsonb not null,
  primary key (run_id, project_id, tree, checks)
);
