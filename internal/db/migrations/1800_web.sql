create table conversation_links (
  conversation_id uuid not null references conversations on delete cascade,
  link bytea not null,
  primary key (conversation_id, link)
);
