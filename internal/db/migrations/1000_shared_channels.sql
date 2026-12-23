alter table channels
  add column shared boolean not null default false,
  add column shared_confirmed boolean not null default false;
