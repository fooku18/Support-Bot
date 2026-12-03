import type { SettingsDatabase } from './database.js';

export function createMcpTables(database: SettingsDatabase): Promise<void> {
  const timestamp = database.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
  return database.exec(`
    CREATE TABLE mcp_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1))
    );
    INSERT INTO mcp_settings (id, enabled) VALUES (1, 0);
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY NOT NULL,
      team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
      slug TEXT NOT NULL, label TEXT NOT NULL, endpoint TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('custom','auto')),
      allowed_json TEXT NOT NULL, denied_json TEXT NOT NULL,
      endpoint_revision INTEGER NOT NULL, grant_generation INTEGER NOT NULL, config_revision INTEGER NOT NULL,
      created_at ${timestamp} NOT NULL, updated_at ${timestamp} NOT NULL,
      created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
      UNIQUE (team_id, id), UNIQUE (team_id, slug)
    );
    CREATE TABLE mcp_server_credentials (
      server_id TEXT PRIMARY KEY NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      bearer_enc TEXT NOT NULL
    );
    CREATE TABLE mcp_server_status (
      server_id TEXT PRIMARY KEY NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      report_json TEXT NOT NULL, reported_at ${timestamp} NOT NULL
    );
    CREATE TABLE channel_mcp_servers (
      team_id TEXT NOT NULL, channel_id TEXT NOT NULL, server_id TEXT NOT NULL,
      PRIMARY KEY (team_id, channel_id, server_id),
      FOREIGN KEY (team_id, channel_id) REFERENCES channels(team_id,channel_id) ON DELETE CASCADE,
      FOREIGN KEY (team_id, server_id) REFERENCES mcp_servers(team_id,id) ON DELETE RESTRICT
    );
    CREATE INDEX channel_mcp_servers_by_server ON channel_mcp_servers(server_id);
  `);
}
