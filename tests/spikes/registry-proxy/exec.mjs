// Runs one command through the sandbox daemon (POST /v1/processes), as the
// command account with the daemon's fixed environment, and prints its output.
//
//   SANDBOX_URL=http://<ip>:8080 SANDBOX_TOKEN=... node exec.mjs '<command>' [timeoutMs]
//
// Exits with the command's exit code (124 on a timeout, 125 if the daemon refused).
const base = process.env.SANDBOX_URL;
const headers = {
  authorization: `Bearer ${process.env.SANDBOX_TOKEN}`,
  'content-type': 'application/json',
};
const [command, timeout = '300000'] = process.argv.slice(2);

const start = await fetch(`${base}/v1/processes`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ command, timeoutMs: Number(timeout) }),
}).catch((error) => ({ ok: false, status: 0, text: async () => error.message }));
if (!start.ok) {
  console.error(`daemon refused: ${start.status} ${await start.text()}`);
  process.exit(125);
}
const { id } = await start.json();
let offset = 0;
for (;;) {
  const res = await fetch(`${base}/v1/processes/${id}?offset=${offset}`, { headers });
  const status = await res.json();
  process.stdout.write(status.output);
  offset = status.nextOffset;
  if (!status.running) process.exit(status.timedOut ? 124 : (status.exitCode ?? 1));
  await new Promise((resolve) => setTimeout(resolve, 300));
}
