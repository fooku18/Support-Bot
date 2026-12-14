/**
 * `admin-cli gitlab-probe --project <path> --service upload-pack|receive-pack
 * [--instance <id>]`, run inside the agent container: proves that the bot's
 * GitLab credential can fetch (`upload-pack`) or push (`receive-pack`) a
 * project over git's smart HTTP, the transport clone and publication use.
 *
 * It resolves the credential exactly as a clone does, requests
 * `info/refs?service=git-<service>` without following redirects, and passes
 * only on HTTP 200 with the service's advertisement content type and its
 * `# service=` line. Without `--instance` it uses the single ready GitLab
 * instance and refuses with `ambiguous` if there are several. It prints the
 * status and the result only, never the credential.
 */
import { parseArgs } from 'node:util';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import { configureOutbound, toolFetch } from '../infrastructure/outbound.js';
import { fetchCliRuntimeReadiness } from '../integrations/tools/tool-runtime-readiness.js';
import {
  resolveGitlabCredential,
  type GitlabCredentialSource,
} from '../application/bindings/gitlab-credential.js';
import { agentConfiguration } from './configuration.js';
import { PLACEHOLDER } from './settings.js';

const SERVICES = ['upload-pack', 'receive-pack'] as const;
type Service = (typeof SERVICES)[number];
const PROJECT_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
const USAGE =
  'gitlab-probe: usage: admin-cli gitlab-probe --project <path> --service upload-pack|receive-pack [--instance <id>]';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value || PLACEHOLDER.test(value)) throw new RuntimeConfigurationError(`${name} required`);
  return value;
}

/** Loopback hosts are deterministic test fixtures over plain HTTP. */
function baseUrl(host: string): string {
  const name = new URL(`http://${host}`).hostname;
  return `${['127.0.0.1', 'localhost'].includes(name) ? 'http' : 'https'}://${host}`;
}

export async function probeGitlabService(options: {
  host: string;
  credential: string;
  project: string;
  service: Service;
  fetchImpl?: typeof fetch;
}): Promise<{ status: number | null; pass: boolean; reason: string }> {
  const wire = `git-${options.service}`;
  const url = `${baseUrl(options.host)}/${options.project}.git/info/refs?service=${wire}`;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? toolFetch)(url, {
      redirect: 'manual',
      headers: {
        authorization: `Basic ${Buffer.from(`oauth2:${options.credential}`).toString('base64')}`,
        'user-agent': 'git/2 support-agent-gitlab-probe',
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return {
      status: null,
      pass: false,
      reason: `request failed (${error instanceof Error ? error.name : 'error'})`,
    };
  }
  const status = response.status;
  if (status !== 200) {
    await response.body?.cancel();
    const location = response.headers.get('location');
    return {
      status,
      pass: false,
      reason: status >= 300 && status < 400 ? `redirect${location ? ' refused' : ''}` : 'refused',
    };
  }
  const type = response.headers.get('content-type') ?? '';
  if (type.split(';')[0]?.trim() !== `application/x-${wire}-advertisement`) {
    await response.body?.cancel();
    return { status, pass: false, reason: 'not a git service advertisement' };
  }
  // Only the first pkt-line matters: `<4 hex length># service=<wire>\n`.
  const head = await readPrefix(response, 64);
  const length = /^[0-9a-f]{4}/.test(head) ? parseInt(head.slice(0, 4), 16) : NaN;
  // The whole declared packet must be there: a short body never passes.
  const line = length >= 5 && head.length >= length ? head.slice(4, length) : '';
  const announced = /^# service=(git-[a-z-]+)\n$/.exec(line)?.[1];
  if (announced === undefined) return { status, pass: false, reason: 'malformed advertisement' };
  if (announced !== wire)
    return { status, pass: false, reason: 'advertisement for another service' };
  return { status, pass: true, reason: 'advertised' };
}

/** At most `limit` bytes of the body as Latin-1 text; the rest is never read. */
async function readPrefix(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString('latin1');
}

export async function runGitlabProbe(
  argv: string[],
  env: NodeJS.ProcessEnv,
  print: (line: string) => void,
  fetchImpl?: typeof fetch,
): Promise<number> {
  let values: { project?: string; service?: string; instance?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        project: { type: 'string' },
        service: { type: 'string' },
        instance: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    print(USAGE);
    return 64;
  }
  const project = values.project ?? '';
  const service = values.service as Service;
  if (!PROJECT_PATH.test(project) || !SERVICES.includes(service)) {
    print(USAGE);
    return 64;
  }
  try {
    const { cli, adminCodingToken } = agentConfiguration(env, { offline: true });
    if (!cli) throw new RuntimeConfigurationError('CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN required');
    const source: GitlabCredentialSource = {
      adminUrl: new URL(required(env, 'ADMIN_URL')).origin,
      adminToken: required(env, 'ADMIN_INTERNAL_TOKEN'),
      ...(adminCodingToken ? { codingToken: adminCodingToken } : {}),
      ...cli,
    };
    configureOutbound(env.EGRESS_PROXY_URL);
    const ready = await fetchCliRuntimeReadiness(source.url, source.token);
    const instances = ready.instances.filter(
      (i) => i.kind === 'gitlab' && i.state === 'ready' && i.gitlab?.ready === true,
    );
    const chosen =
      values.instance !== undefined
        ? instances.filter((i) => i.instanceId === values.instance)
        : instances;
    if (chosen.length !== 1) {
      print(
        chosen.length === 0
          ? `gitlab-probe: refused: ${values.instance !== undefined ? `instance ${values.instance} is not a ready GitLab instance` : 'no ready GitLab instance'}`
          : `gitlab-probe: refused: ambiguous: ${chosen.length} ready GitLab instances (${chosen.map((i) => i.instanceId).join(', ')}); pass --instance <id>`,
      );
      return 1;
    }
    const entry = chosen[0]!;
    const credential = await resolveGitlabCredential(
      source,
      {
        instanceId: entry.instanceId,
        label: entry.label,
        host: entry.gitlab!.host.toLowerCase(),
        credentialVersion: entry.credentialVersion,
      },
      entry.teamId,
    );
    const result = await probeGitlabService({
      host: credential.host,
      credential: credential.credential,
      project,
      service,
      fetchImpl,
    });
    print(
      credential.redact(
        `gitlab-probe: ${service} ${project} on instance ${entry.instanceId}: HTTP ${result.status ?? 'none'}: ${result.pass ? 'pass' : `fail (${result.reason})`}`,
      ),
    );
    return result.pass ? 0 : 1;
  } catch (error) {
    print(
      `gitlab-probe: refused: ${error instanceof RuntimeConfigurationError || error instanceof Error ? error.message.slice(0, 200) : 'unavailable'}`,
    );
    return 1;
  }
}

const invokedAsMain = process.argv[1]?.endsWith('gitlab-probe.mjs') === true;
if (invokedAsMain)
  process.exitCode = await runGitlabProbe(process.argv.slice(2), process.env, (line) =>
    console.log(line),
  );
