alter table alerts
  add column times int not null default 1,
  add column since timestamptz;
