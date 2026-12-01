// A fake dockerd with a tiny engine, for the daemon's T1 tests.
//
// Usage: dockerd.mjs <record dir> <scenario> <dockerd args...>
//
// It records its arguments and environment per start (`start-<n>.json`),
// writes network state into the data root (as dockerd does), answers
// `GET /_ping` on the `--host` socket and runs the Docker CLI calls of the
// fake CLI (`docker.mjs`, `POST /cli`). The store is a JSON file in the data
// root (`fake-engine.json`), so damage is scripted by editing it while the
// fake is stopped; named volumes are real directories under `volumes/`.
//
// Scenarios: `ok`, `slow` (ready after 500 ms), `docker0-once` (the gVisor
// bridge error on the first start), `docker0-always`, `fail` (a containerd
// timeout), `never-ready`. Start failures by file: `<record>/fail-starts.json`
// ({"<start number>": "message"}), `<data root>/fake-start-error` (a damaged
// root: every start on it fails with the file's text) and
// `<data root>/volumes/fake-refuse` (the volume store is refused).
//
// Commands in the sandbox may also `pull` (a name with `missing` fails),
// `build -t`, `run --rm`, `compose -p -f up|ps|down`, `ps [-a] --format
// '{{.ID}} {{.Names}}'`, `stop` and `rm --force` of several containers, and
// `volume prune` and `network prune` (recorded; the fake has no networks).
//
// Image faults (`fault` of an image in the store): `snapshot` (every create
// fails with a snapshot error), `flaky` (the first create fails with one),
// `vanish` (removed by a concurrent prune between the list and the create),
// `enospc`, `mount` (a read-only file system), `content` (save fails: a blob
// is missing). A container with `broken: true` won't start (RWLayer is nil).
// While `<record>/run-error` exists, `run` creates a container that won't
// start and fails with the file's text (a sentinel that keeps failing).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [recordDir, scenario, ...args] = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const socket = arg('--host').replace('unix://', '');
const dataRoot = arg('--data-root');
const n = fs.readdirSync(recordDir).filter((f) => f.startsWith('start-')).length + 1;
const kvDb = path.join(dataRoot, 'network', 'files', 'local-kv.db');
fs.writeFileSync(
  path.join(recordDir, `start-${n}.json`),
  JSON.stringify({
    args,
    env: process.env,
    kvDbPresent: fs.existsSync(kvDb),
    pid: process.pid,
    dataRootEntries: fs.existsSync(dataRoot) ? fs.readdirSync(dataRoot).sort() : null,
  }),
);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if ((scenario === 'docker0-once' && n === 1) || scenario === 'docker0-always') {
  fail(
    'failed to start daemon: Error initializing network controller: ' +
      'existing interface docker0 is not a bridge',
  );
}
if (scenario === 'fail')
  fail('failed to start containerd: timeout waiting for containerd to start');
const scripted = readJson(path.join(recordDir, 'fail-starts.json'), {})[n];
if (scripted) fail(scripted);
const rootError = path.join(dataRoot, 'fake-start-error');
if (fs.existsSync(rootError)) fail(fs.readFileSync(rootError, 'utf8'));
if (fs.existsSync(path.join(dataRoot, 'volumes', 'fake-refuse'))) {
  fail(
    'failed to start daemon: error while opening volume store metadata database ' +
      `(${dataRoot}/volumes/metadata.db): timeout`,
  );
}
if (scenario === 'never-ready') {
  setInterval(() => undefined, 1000);
} else {
  fs.mkdirSync(path.join(dataRoot, 'volumes'), { recursive: true });
  if (!fs.existsSync(path.join(dataRoot, 'volumes', 'metadata.db'))) {
    fs.writeFileSync(path.join(dataRoot, 'volumes', 'metadata.db'), 'volumes');
  }
  fs.mkdirSync(path.dirname(kvDb), { recursive: true });
  fs.writeFileSync(kvDb, 'network state');
  setTimeout(serve, scenario === 'slow' ? 500 : 0);
}

const stateFile = path.join(dataRoot, 'fake-engine.json');
const state = readJson(stateFile, { images: [], containers: [], seq: 0 });
// dockerd brings back what `--restart unless-stopped` asks for.
for (const container of state.containers) {
  container.running = container.restart === 'unless-stopped' && !container.userStopped;
  if (container.broken) container.running = false;
}
const subscribers = new Set();

/** Atomic (a temporary file renamed over it): a test may read the store at any moment. */
function save() {
  const temp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 1));
  fs.renameSync(temp, stateFile);
}

function emit(Type, Action, attributes) {
  const line = `${JSON.stringify({ Type, Action, Actor: { ID: attributes.id, Attributes: attributes } })}\n`;
  for (const res of subscribers) res.write(line);
}

const nextId = () => `sha256:${String((state.seq += 1)).padStart(64, '0')}`;
const result = (code, stdout = '', stderr = '') => ({ code, stdout, stderr });

function findImage(ref) {
  const bare = ref.replace(/^sha256:/, '');
  return state.images.find(
    (image) =>
      image.tags.includes(ref) ||
      image.id === ref ||
      (bare.length >= 12 && image.id.replace(/^sha256:/, '').startsWith(bare)),
  );
}

function findContainer(ref) {
  return state.containers.find(
    (c) => c.name === ref || c.id === ref || (ref.length >= 12 && c.id.includes(ref)),
  );
}

function removeImage(image) {
  state.images = state.images.filter((other) => other !== image);
  emit('image', 'delete', { id: image.id, name: image.tags[0] ?? image.id });
}

function removeContainer(container) {
  state.containers = state.containers.filter((other) => other !== container);
  if (container.running) emit('container', 'die', { id: container.id, name: container.name });
  emit('container', 'destroy', { id: container.id, name: container.name });
}

const VALUE_FLAGS = new Set([
  '--name',
  '--restart',
  '--network',
  '--net',
  '--entrypoint',
  '--label',
  '--mount',
  '-e',
  '--env',
  '-v',
  '--volume',
  '--pull',
]);

/** `run`/`create` arguments: the flags we know and the image. */
function parseCreate(rest) {
  const flags = {};
  let i = 0;
  for (; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('-')) break;
    if (VALUE_FLAGS.has(token)) {
      flags[token] = rest[i + 1];
      i += 1;
    } else {
      flags[token] = true;
    }
  }
  return { flags, image: rest[i] };
}

const SNAPSHOT_ERROR = (image) =>
  `Error response from daemon: failed to create container: failed to prepare ${image.id}: ` +
  `snapshot ${image.id} does not exist: not found`;

function create(rest, start) {
  const { flags, image: ref } = parseCreate(rest);
  const image = ref === undefined ? undefined : findImage(ref);
  if (image === undefined) return result(125, '', `Unable to find image '${ref}' locally`);
  if (image.fault === 'vanish') {
    removeImage(image);
    return result(1, '', `Error response from daemon: No such image: ${ref}`);
  }
  if (image.fault === 'snapshot') return result(1, '', SNAPSHOT_ERROR(image));
  if (image.fault === 'flaky' && !image.flaked) {
    image.flaked = true;
    save();
    return result(1, '', SNAPSHOT_ERROR(image));
  }
  if (image.fault === 'enospc') {
    return result(
      1,
      '',
      `Error response from daemon: write ${dataRoot}/x: no space left on device`,
    );
  }
  if (image.fault === 'mount') {
    return result(1, '', `Error response from daemon: mkdir ${dataRoot}/x: read-only file system`);
  }
  const name = flags['--name'] ?? null;
  if (name !== null && findContainer(name)) {
    return result(125, '', `Conflict. The container name "/${name}" is already in use`);
  }
  const container = {
    id: nextId().slice(7),
    name,
    image: image.id,
    restart: flags['--restart'] ?? 'no',
    running: start,
    userStopped: false,
  };
  state.containers.push(container);
  const runError = path.join(recordDir, 'run-error');
  if (start && fs.existsSync(runError)) {
    container.running = false;
    container.broken = true;
    save();
    emit('container', 'create', { id: container.id, name: container.name });
    emit('container', 'die', { id: container.id, name: container.name });
    return result(125, '', fs.readFileSync(runError, 'utf8'));
  }
  save();
  emit('container', 'create', { id: container.id, name: container.name });
  if (start) emit('container', 'start', { id: container.id, name: container.name });
  if (start && flags['--rm']) {
    removeContainer(container);
    save();
    return result(0);
  }
  return result(0, `${container.id}\n`);
}

/** A pulled or built image under `ref`, replacing that tag elsewhere. */
function addImage(ref) {
  for (const image of state.images) image.tags = image.tags.filter((t) => t !== ref);
  const image = { id: nextId(), tags: [ref], labels: {} };
  state.images.push(image);
  save();
  emit('image', 'pull', { id: image.id, name: ref });
  return image;
}

/** `compose -p <project> -f <file> up|ps|down …`: the file's services, kept per project. */
function compose(rest) {
  const project = rest[rest.indexOf('-p') + 1];
  const file = rest[rest.indexOf('-f') + 1];
  state.compose ??= {};
  if (rest.includes('up')) {
    state.compose[project] = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => /^ {2}[a-z0-9-]+:$/.test(line))
      .map((line) => line.trim().slice(0, -1));
    save();
    return result(0);
  }
  if (rest.includes('ps'))
    return result(0, (state.compose[project] ?? []).map((s) => `${s}\n`).join(''));
  if (rest.includes('down')) {
    delete state.compose[project];
    save();
    return result(0);
  }
  return result(2, '', `fake docker: unsupported: compose ${rest.join(' ')}`);
}

function exec(argv) {
  fs.appendFileSync(
    path.join(recordDir, 'cli.log'),
    `${JSON.stringify({ start: n, args: argv })}\n`,
  );
  const [cmd, ...rest] = argv;
  const sub = rest[0];
  if (cmd === 'image' && sub === 'ls') {
    return result(0, state.images.map((image) => `${image.id}\n`).join(''));
  }
  if (cmd === 'image' && sub === 'inspect') {
    // `image inspect --format <f> <ref>` (the daemon) or `image inspect <ref>`.
    const [format, ref] = rest.length === 2 ? [undefined, rest[1]] : [rest[2], rest[3]];
    const image = findImage(ref);
    if (image === undefined) return result(1, '[]\n', `Error: No such image: ${ref}`);
    const out = format === '{{.Id}}' ? image.id : JSON.stringify(image.labels ?? null);
    return result(0, `${out}\n`);
  }
  if (cmd === 'load') {
    const input = rest[rest.indexOf('--input') + 1];
    const loadError = path.join(recordDir, 'load-error');
    if (fs.existsSync(loadError)) return result(1, '', fs.readFileSync(loadError, 'utf8'));
    const spec = JSON.parse(fs.readFileSync(input, 'utf8'));
    for (const image of state.images) image.tags = image.tags.filter((t) => !spec.tags.includes(t));
    const existing = state.images.find((image) => image.id === spec.id);
    if (existing) existing.tags.push(...spec.tags);
    else state.images.push({ id: spec.id, tags: [...spec.tags], labels: spec.labels });
    save();
    emit('image', 'load', { id: spec.id, name: spec.tags[0] });
    return result(0, `Loaded image: ${spec.tags[0]}\n`);
  }
  if (cmd === 'save') {
    const image = findImage(rest[0]);
    if (image === undefined)
      return result(1, '', `Error response from daemon: No such image: ${rest[0]}`);
    if (image.fault === 'content') {
      return result(1, '', `Error response from daemon: content digest ${image.id}: not found`);
    }
    return result(0, 'tar bytes');
  }
  if (cmd === 'create') return create(rest, false);
  if (cmd === 'run') return create(rest, true);
  // What a command in the sandbox runs (sandbox-check): pull, build, Compose.
  if (cmd === 'pull') {
    const ref = rest.at(-1);
    if (ref.includes('missing'))
      return result(1, '', 'Error response from daemon: manifest unknown');
    return result(0, `pulled ${addImage(ref).id}\n`);
  }
  if (cmd === 'build') {
    const tag = rest[rest.indexOf('-t') + 1];
    return result(0, `${addImage(tag).id}\n`);
  }
  if (cmd === 'compose') return compose(rest);
  if (cmd === 'container' && sub === 'inspect') {
    const ref = rest[3];
    const container = findContainer(ref);
    if (container === undefined) return result(1, '[]\n', `Error: No such container: ${ref}`);
    return result(0, `${container.running ? 'running' : 'exited'}\n`);
  }
  if (cmd === 'start') {
    const container = findContainer(rest[0]);
    if (container === undefined) return result(1, '', `Error: No such container: ${rest[0]}`);
    if (container.broken) {
      return result(
        1,
        '',
        `Error response from daemon: RWLayer of container ${container.id} is unexpectedly nil`,
      );
    }
    container.running = true;
    container.userStopped = false;
    save();
    emit('container', 'start', { id: container.id, name: container.name });
    return result(0, `${rest[0]}\n`);
  }
  if (cmd === 'ps') {
    const all = rest.includes('-a') || rest.includes('--all');
    const format = rest[rest.indexOf('--format') + 1];
    if (format !== '{{.ID}} {{.Names}}')
      return result(2, '', `fake docker: unsupported: ps ${rest.join(' ')}`);
    const listed = state.containers.filter((c) => all || c.running);
    return result(
      0,
      listed.map((c) => `${c.id} ${c.name ?? `anon-${c.id.slice(0, 8)}`}\n`).join(''),
    );
  }
  if (cmd === 'stop') {
    const refs = rest.filter((token) => !token.startsWith('-'));
    for (const ref of refs) {
      const container = findContainer(ref);
      if (container === undefined) return result(1, '', `Error: No such container: ${ref}`);
      container.running = false;
      container.userStopped = true;
      emit('container', 'die', { id: container.id, name: container.name });
      emit('container', 'stop', { id: container.id, name: container.name });
    }
    save();
    return result(0, refs.map((ref) => `${ref}\n`).join(''));
  }
  if ((cmd === 'volume' || cmd === 'network') && sub === 'prune') {
    fs.appendFileSync(path.join(recordDir, 'prunes.log'), `${cmd} ${rest.join(' ')}\n`);
    return result(0, '');
  }
  if (cmd === 'rm') {
    const force = rest.includes('--force') || rest.includes('-f');
    const refs = rest.filter((token) => !token.startsWith('-'));
    for (const ref of refs) {
      const container = findContainer(ref);
      if (container === undefined) return result(1, '', `Error: No such container: ${ref}`);
      if (container.running && !force) {
        return result(
          1,
          '',
          `Error response from daemon: cannot remove container: container is running`,
        );
      }
      removeContainer(container);
    }
    save();
    return result(0, refs.map((ref) => `${ref}\n`).join(''));
  }
  if (cmd === 'rmi') {
    const image = findImage(rest.filter((token) => !token.startsWith('-'))[0]);
    if (image === undefined) return result(1, '', 'Error: No such image');
    if (state.containers.some((c) => c.image === image.id && c.running)) {
      return result(
        1,
        '',
        'Error response from daemon: conflict: image is being used by running container',
      );
    }
    removeImage(image);
    save();
    return result(0, `Deleted: ${image.id}\n`);
  }
  if (cmd === 'system' && sub === 'prune') {
    // `--x-stop-first NAME` (test control): `docker stop NAME` and the prune before anyone
    // could react to the stop, as when a restore loses the race.
    const stopFirst = rest.indexOf('--x-stop-first');
    if (stopFirst !== -1) {
      const container = findContainer(rest[stopFirst + 1]);
      container.running = false;
      container.userStopped = true;
      emit('container', 'die', { id: container.id, name: container.name });
    }
    for (const container of state.containers.filter((c) => !c.running)) removeContainer(container);
    for (const image of state.images.filter(
      (i) => !state.containers.some((c) => c.image === i.id),
    )) {
      removeImage(image);
    }
    save();
    return result(0, 'Total reclaimed space: 1MB\n');
  }
  // Test controls: a store that silently lost every image, a sentinel that won't start.
  if (cmd === 'x-lose-images') {
    state.images = [];
    save();
    return result(0);
  }
  if (cmd === 'x-break') {
    const container = findContainer(rest[0]);
    container.broken = true;
    container.running = false;
    save();
    emit('container', 'die', { id: container.id, name: container.name });
    return result(0);
  }
  return result(1, '', `fake docker: unsupported: ${argv.join(' ')}`);
}

function serve() {
  fs.rmSync(socket, { force: true });
  const server = http.createServer((req, res) => {
    if (req.url === '/_ping') {
      res.end('OK');
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { args: argv } = JSON.parse(body);
      if (argv[0] === 'events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.flushHeaders();
        subscribers.add(res);
        res.on('close', () => subscribers.delete(res));
        return;
      }
      res.end(JSON.stringify(exec(argv)));
    });
  });
  server.listen(socket, () =>
    fs.writeFileSync(path.join(recordDir, `ready-${n}`), String(Date.now())),
  );
  process.on('SIGTERM', () => {
    fs.writeFileSync(path.join(recordDir, `stopped-${n}`), 'SIGTERM');
    save();
    for (const res of subscribers) res.destroy();
    server.close();
    process.exit(0);
  });
}
