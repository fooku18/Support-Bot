package codemode

const guest = `
import * as std from 'qjs:std';
import * as os from 'qjs:os';

const { stringify, parse } = JSON;
const { code, functions, limits } = parse(std.in.getline());
for (const name of ['print', 'gc', 'navigator', 'performance', 'scriptArgs', 'execArgv', 'argv0']) delete globalThis[name];

const send = (line) => {
  std.out.puts(line + '\n');
  std.out.flush();
};

const waiting = Object.create(null);
let open = 0;
let made = 0;
let resting = true;
const rest = (turns) => queueMicrotask(turns ? () => rest(turns - 1) : receive);
const receive = () => {
  resting = open === 0;
  if (resting) return;
  const [id, how] = std.in.getline().split(' ');
  const body = std.in.getline();
  const { resolve, reject } = waiting[id];
  delete waiting[id];
  open--;
  try {
    if (how === 'refused') reject(new Error(parse(body)));
    else if (how === 'data') resolve({ ok: true, data: parse(body) });
    else resolve({ ok: how === 'text', output: parse(body) });
  } catch (error) {
    reject(error);
  }
  rest(100);
};

const call = (tool, input) => new Promise((resolve, reject) => {
  const args = stringify(input ?? {});
  if (args === undefined || args.length > limits.input) throw new RangeError('the arguments of one call must be JSON of at most ' + limits.input + ' characters');
  if (made === limits.reads) throw new Error('a script may make at most ' + limits.reads + ' read calls');
  waiting[++made] = { resolve, reject };
  open++;
  send('{"id":' + made + ',"tool":' + stringify(tool) + ',"input":' + args + '}');
  if (resting) {
    resting = false;
    rest(100);
  }
});
for (const name in functions) globalThis[name] = (input) => call(functions[name], input);

const logs = [];
let logged = 0;
const shown = (value) => {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return String(value);
  try {
    return stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};
const log = (...values) => {
  const line = values.map(shown).join(' ');
  logged += line.length + 1;
  if (logged <= limits.output) logs.push(line);
};
globalThis.console = Object.freeze({ log, info: log, warn: log, error: log, debug: log });

const end = (outcome) => {
  let text;
  try {
    text = stringify({ ...outcome, logs });
  } catch {
    text = '{"success":false,"error":{"name":"TypeError","message":"the script\'s result cannot be written as JSON; return plain, flat data"}}';
  }
  send(logged > limits.output || text.length > limits.output ? '{"large":true}' : '{"done":' + text + '}');
  std.exit(0);
};
const fail = (error) => {
  let told = { name: 'Error', message: 'the script threw something that cannot be shown' };
  try {
    told = { name: String(error?.name ?? 'Error'), message: error === null ? 'out of memory' : String(error?.message ?? error) };
  } catch {}
  end({ success: false, error: told });
};

os.setTimeout(() => fail(new Error('the script waits for something that never happens; only the external_* functions can be waited for')), 0);
const main = async () => {
  try {
    end({ success: true, result: await new Function(code + '\nreturn script')()() });
  } catch (error) {
    fail(error);
  }
};
main();
`
