create table attachments (
  conversation_id uuid not null references conversations on delete cascade,
  file_id text not null,
  name text not null,
  mime text not null,
  bytes int not null,
  message_ts text not null,
  used boolean not null default false,
  primary key (conversation_id, file_id)
);
