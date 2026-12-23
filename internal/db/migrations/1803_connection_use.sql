alter table connections add column used_at timestamptz;
alter table connections add column used_in text not null default '';
