alter table messages alter column blocks type json;
alter table tool_results alter column result type json;

create table model_requests (
  id bigint generated always as identity primary key,
  at timestamptz not null,
  purpose text not null,
  run_id uuid,
  team_id text not null,
  channel_id text not null,
  thread_ts text not null,
  user_id text not null,
  model_key text not null,
  route text not null,
  model text not null,
  effort text not null,
  outcome text not null check (outcome in ('completed', 'failed', 'interrupted')),
  status int not null,
  duration_ms bigint not null,
  input_tokens bigint not null,
  output_tokens bigint not null,
  cache_read_tokens bigint not null,
  cache_write_tokens bigint not null,
  searches int not null,
  usd double precision
);
create index model_requests_at on model_requests (at);
create index model_requests_by_run on model_requests (run_id) where run_id is not null;
create index model_requests_by_channel on model_requests (team_id, channel_id, at);
