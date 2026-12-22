create table budgets (
  team_id text not null references workspaces on delete cascade,
  channel_id text,
  usd numeric(9, 2) not null check (usd between 0 and 1000000),
  unique nulls not distinct (team_id, channel_id),
  foreign key (team_id, channel_id) references channels on delete cascade
);

alter table model_requests add column measured boolean generated always as
  (outcome = 'completed' or input_tokens + output_tokens + cache_read_tokens + cache_write_tokens > 0) stored;
