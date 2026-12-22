create table accounts (
  id bigint generated always as identity primary key,
  name text not null unique,
  password text not null default '',
  admin boolean not null default false,
  disabled boolean not null default false,
  created_at timestamptz not null default now(),
  signed_in_at timestamptz
);

create table sessions (
  id bytea primary key,
  account_id bigint not null references accounts on delete cascade,
  notice text not null default '',
  expires_at timestamptz not null
);
create index sessions_by_account on sessions (account_id);

create table api_tokens (
  id bigint generated always as identity primary key,
  name text not null unique,
  hash bytea not null unique,
  created_by text not null,
  created_at timestamptz not null default now()
);

create table install_links (
  id bytea primary key,
  expires_at timestamptz not null
);
