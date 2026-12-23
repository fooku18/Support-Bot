alter table runs drop constraint runs_outcome_check;
alter table runs add constraint runs_outcome_check
  check (outcome in ('', 'answer', 'stopped', 'failed', 'canceled', 'withheld', 'unanswered', 'replaced', 'silent'));

create index runs_by_channel on runs (team_id, channel_id, created_at);
