create table skills (
  id text primary key,
  team_id text not null references workspaces on delete cascade,
  channel_id text,
  slug text not null,
  description text not null,
  instructions text not null,
  everywhere boolean not null default false,
  enabled boolean not null default true,
  revision int not null default 1,
  updated_at timestamptz not null default now(),
  unique (team_id, id),
  unique (team_id, slug),
  foreign key (team_id, channel_id) references channels on delete cascade,
  check (channel_id is null or not everywhere)
);
create index skills_by_channel on skills (team_id, channel_id);

create table channel_skills (
  team_id text not null,
  channel_id text not null,
  skill_id text not null,
  primary key (team_id, channel_id, skill_id),
  foreign key (team_id, channel_id) references channels on delete cascade,
  foreign key (team_id, skill_id) references skills (team_id, id) on delete cascade
);
create index channel_skills_by_skill on channel_skills (team_id, skill_id);
