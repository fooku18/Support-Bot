alter table runs add column published text[] not null default '{}';
alter table followed
  add column wanted text not null default '',
  add column shown_run uuid,
  add column seen_run uuid,
  add column ready_by text not null default '';
