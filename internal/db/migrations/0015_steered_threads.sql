alter table conversations add column steered boolean not null default false;

alter table corrections add column user_id text not null default '';

alter table followed add column reopened int not null default 0;

create or replace function dropped_since(run uuid) returns boolean language sql stable as $$
  select exists (select 1 from runs c join runs r on r.conversation_id = c.conversation_id
    where r.id = run and c.outcome = 'canceled' and c.kind in ('mention', 'bot_mention', 'again', 'change', 'steer') and c.model <> '' and c.created_at >= r.created_at)
$$;
