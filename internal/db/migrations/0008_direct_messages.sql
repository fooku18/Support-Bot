insert into channels (team_id, channel_id, name, private, enabled, auto_replies)
  select team_id, 'direct', 'Direct messages', true, false, false from workspaces
  on conflict do nothing;
