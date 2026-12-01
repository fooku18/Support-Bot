// A fake Docker CLI: sends its arguments to the fake dockerd (`dockerd.mjs`)
// and prints what it answers. `docker events` streams until dockerd ends.
//
// Usage: docker.mjs <default socket> <record dir> <docker args...>
// `DOCKER_HOST=unix://…` wins over the default socket, as with the real CLI.
// Every call's arguments are appended to `<record>/cli-args.log`, with the
// git variables of its environment, so the command shim can be checked.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [defaultSocket, recordDir, ...args] = process.argv.slice(2);
const socketPath = process.env.DOCKER_HOST?.replace('unix://', '') || defaultSocket;
fs.appendFileSync(
  path.join(recordDir, 'cli-args.log'),
  `${JSON.stringify({ args, gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL ?? null })}\n`,
);

const request = http.request({ socketPath, path: '/cli', method: 'POST' }, (res) => {
  if (args[0] === 'events') {
    res.pipe(process.stdout);
    res.on('close', () => process.exit(1));
    return;
  }
  let body = '';
  res.on('data', (chunk) => (body += chunk));
  res.on('end', () => {
    const { code, stdout, stderr } = JSON.parse(body);
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = code;
  });
});
request.on('error', () => {
  process.stderr.write(
    `Cannot connect to the Docker daemon at unix://${socketPath}. Is the docker daemon running?\n`,
  );
  process.exit(1);
});
request.end(JSON.stringify({ args }));
