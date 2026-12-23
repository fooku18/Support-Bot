alter table runs
  add column crashes int not null default 0,
  add column reported boolean not null default false;
update runs set reported = true where state = 'done';
create index runs_unreported on runs (conversation_id) where state = 'done' and not reported;

alter table installation
  add column home text not null default '',
  add column stopped boolean not null default true;

create index slack_events_handled on slack_events (handled_at) where handled_at is not null;
create index effects_by_age on effects (started_at);
