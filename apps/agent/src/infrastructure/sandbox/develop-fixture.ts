/**
 * The fixture project of `sandbox-check --develop` (handover section 8a). It
 * ships inside the agent bundle (`dist/native/sandbox-check.mjs`), like the
 * base level's page server: the runtime image's build context leaves out
 * `.gitignore`, `*.md` and `compose*.yaml` files (`.dockerignore`), and the
 * check writes the tree to a temp mirror at run time anyway.
 *
 * - `package.json` and `package-lock.json`: one tiny public package, pinned
 *   with its registry integrity, so `npm ci` must fetch it through the proxy;
 *   `uses-dependency.cjs` proves it was installed.
 * - `compose.yaml`, `web.cjs` and `api.cjs`: two services on the check's
 *   image. `web` answers its page only after calling `api` by its service
 *   name (an `extra_hosts` entry of the generated override); `api` answers
 *   the run's marker. Their ports are literal, so the override's report names
 *   them, and lie below the kernel's ephemeral range, so no outgoing
 *   connection holds them in a fresh sandbox.
 * - `.gitignore`: `node_modules/` and `.env` (the mirror round trip writes an
 *   ignored `.env`, which must not come back).
 */

/** The page's title; the screenshot and the video record it. */
const FIXTURE_TITLE = 'sandbox-check';
/** What `node uses-dependency.cjs` prints once `npm ci` installed the dependency. */
export const DEPENDENCY_OK = 'sandbox-check dependency ok';
/** What `web` renders once `api` answered: the prefix of the marker. */
export const API_ANSWERED = 'api answered: ';

const PACKAGE = {
  name: 'sandbox-check-develop',
  version: '1.0.0',
  private: true,
  dependencies: { ms: '2.1.3' },
};

const LOCK = {
  name: 'sandbox-check-develop',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': {
      name: 'sandbox-check-develop',
      version: '1.0.0',
      dependencies: { ms: '2.1.3' },
    },
    'node_modules/ms': {
      version: '2.1.3',
      resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
      integrity:
        'sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==',
      license: 'MIT',
    },
  },
};

const COMPOSE = `# sandbox-check --develop: web calls api by its service name.
services:
  web:
    image: \${CHECK_IMAGE}
    pull_policy: never
    working_dir: /app
    volumes:
      - .:/app:ro
    command: [node, web.cjs]
    environment:
      PORT: "24780"
      API_URL: http://api:24781/
  api:
    image: \${CHECK_IMAGE}
    pull_policy: never
    working_dir: /app
    volumes:
      - .:/app:ro
    command: [node, api.cjs]
    environment:
      PORT: "24781"
      CHECK_MARKER: \${CHECK_MARKER}
`;

const WEB = `const http = require('node:http');
const escape = (text) => String(text).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');
// A moving box: a video of the page has frames that differ.
const page = (body) =>
  '<!doctype html><html><head><meta charset="utf-8"><title>${FIXTURE_TITLE}</title></head>' +
  '<body style="margin:0;font-family:sans-serif"><h1>sandbox-check develop</h1>' + body +
  '<div id="box" style="position:absolute;top:120px;width:60px;height:60px;background:#c33"></div>' +
  '<script>let x = 0; setInterval(() => { x = (x + 9) % 500; box.style.left = x + "px"; }, 40);</script>' +
  '</body></html>';
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page(body));
};
http
  .createServer((req, res) => {
    if (req.url !== '/') return send(res, 404, '<p>not found</p>');
    // The service name resolves only through the override's extra_hosts.
    const call = http.get(process.env.API_URL, (answer) => {
      let data = '';
      answer.setEncoding('utf8');
      answer.on('data', (chunk) => (data += chunk));
      answer.on('end', () => {
        let marker = '';
        try {
          marker = JSON.parse(data).marker;
        } catch {}
        if (answer.statusCode !== 200 || !marker)
          return send(res, 502, '<p id="api-error">api answered ' + answer.statusCode + '</p>');
        send(res, 200, '<p id="api">${API_ANSWERED}' + escape(marker) + '</p>');
      });
    });
    call.setTimeout(5000, () => call.destroy(new Error('timeout')));
    call.on('error', (error) =>
      send(res, 502, '<p id="api-error">api unreachable: ' + escape(error.code || error.message) + '</p>'),
    );
  })
  .listen(Number(process.env.PORT), '127.0.0.1', () => console.log('web listening on ' + process.env.PORT));
`;

const API = `const http = require('node:http');
http
  .createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'api', marker: process.env.CHECK_MARKER || '' }));
  })
  .listen(Number(process.env.PORT), '127.0.0.1', () => console.log('api listening on ' + process.env.PORT));
`;

const USES_DEPENDENCY = `const ms = require('ms');
console.log('${DEPENDENCY_OK} ' + ms('2 days'));
`;

/** The fixture tree: relative path → content. */
export const DEVELOP_FIXTURE: Readonly<Record<string, string>> = {
  'README.md':
    '# sandbox-check develop fixture\n\nUploaded by `admin-cli sandbox-check --develop`.\n',
  '.gitignore': 'node_modules/\n.env\n',
  'package.json': `${JSON.stringify(PACKAGE, null, 2)}\n`,
  'package-lock.json': `${JSON.stringify(LOCK, null, 2)}\n`,
  'uses-dependency.cjs': USES_DEPENDENCY,
  'compose.yaml': COMPOSE,
  'web.cjs': WEB,
  'api.cjs': API,
};
