/**
 * Runs the OAuth + MCP test server on its own, over HTTPS:
 *
 *   OAUTH_MCP_HOST         its public host name, for example mcp-dummy.test
 *   OAUTH_MCP_TLS_KEY      key and certificate files for that name
 *   OAUTH_MCP_TLS_CERT
 *   OAUTH_MCP_CREDENTIALS  JSON file with clientId and clientSecret; written
 *                          with random values if it does not exist
 *   OAUTH_MCP_CONTROL      Unix socket for the test switches
 *   OAUTH_MCP_PORT         443 unless set
 *
 * A POST to the control socket takes any of `set` (see OauthMcpControls),
 * `rotateSecret` and `revokeTokens`, and answers the request log. stdout gets
 * one JSON line per request. Neither holds a secret.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createOauthMcp, oauthMcpCredentials } from './server.js';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};

const file = env('OAUTH_MCP_CREDENTIALS');
if (!fs.existsSync(file))
  fs.writeFileSync(file, JSON.stringify(oauthMcpCredentials()), { mode: 0o600 });
const dummy = createOauthMcp(
  `https://${env('OAUTH_MCP_HOST')}`,
  JSON.parse(fs.readFileSync(file, 'utf8')),
  (entry) => console.log(JSON.stringify(entry)),
);

http
  .createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { set, rotateSecret, revokeTokens } = JSON.parse(
      Buffer.concat(chunks).toString() || '{}',
    );
    Object.assign(dummy.controls, set);
    if (rotateSecret)
      fs.writeFileSync(
        file,
        JSON.stringify({ clientId: dummy.clientId, clientSecret: dummy.rotateSecret() }),
      );
    if (revokeTokens) dummy.revokeTokens();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(dummy.log));
  })
  .listen(env('OAUTH_MCP_CONTROL'));

https
  .createServer(
    {
      key: fs.readFileSync(env('OAUTH_MCP_TLS_KEY')),
      cert: fs.readFileSync(env('OAUTH_MCP_TLS_CERT')),
    },
    dummy.handler,
  )
  .listen(Number(process.env.OAUTH_MCP_PORT ?? 443), () =>
    console.log(JSON.stringify({ event: 'oauth-mcp-listening' })),
  );
