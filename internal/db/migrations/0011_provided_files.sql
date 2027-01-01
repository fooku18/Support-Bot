create table provided_files (
  conversation_id uuid not null references sandboxes on delete cascade,
  file_id text not null,
  name text not null,
  sha256 text not null,
  placed text not null default '',
  gone boolean not null default false,
  primary key (conversation_id, file_id)
);
