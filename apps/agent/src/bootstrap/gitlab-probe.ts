/**
 * `admin-cli gitlab-probe --project <path> --service upload-pack|receive-pack
 * [--instance <id>]`, run inside the agent container: proves that git's
 * smart HTTP, the transport clone and publication use, reaches a project
 * through the CLI runtime's Git broker with the bot's GitLab credential,
 * for fetching (`upload-pack`) or pushing (`receive-pack`).
 *
 * It asks the broker exactly as the agent's git does (the runtime bearer
 * and the instance's pins) for `info/refs?service=git-<service>` without
 * following redirects, and passes only on HTTP 200 with the service's
 * advertisement content type and its `# service=` line. Both are reads: the
 * receive-pack advertisement works before publishing is on. Without
 * `--instance` it uses the single ready GitLab instance and refuses with
 * `ambiguous` if there are several. It prints the status and the result
 * only; the agent never holds the GitLab credential.
 */
import { parseArgs } from 'node:util';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import { GIT_BROKER_HEADERS, gitBrokerRepositoryUrl } from '../contracts/git-broker.js';
import { fetchCliRuntimeReadiness } from '../integrations/tools/tool-runtime-readiness.js';
import { agentConfiguration } from './configuration.js';

const SERVICES = ['upload-pack', 'receive-pack'] as const;
type Service = (typeof SERVICES)[number];
const PROJECT_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
const USAGE =
  'gitlab-probe: usage: admin-cli gitlab-probe --project <path> --service upload-pack|receive-pack [--instance <id>]';

/** The broker and the pins of one GitLab instance. */
export interface ProbeTarget {
  /** `CLI_RUNTIME_URL`. */
  url: string;
  /** `CLI_RUNTIME_TOKEN`. */
  token: string;
  instanceId: string;
  teamId: string;
  credentialVersion: number;
  host: string;
}

export async function probeGitlabService(options: {
  target: ProbeTarget;
  project: string;
  service: Service;
  fetchImpl?: typeof fetch;
}): Promise<{ status: number | null; pass: boolean; reason: string }> {
  const wire = `git-${options.service}`;
  const { target } = options;
  const url = `${gitBrokerRepositoryUrl(target.url, target.instanceId, options.project)}/info/refs?service=${wire}`;
  let response: Response;
  try {
    // The broker is a cluster service: plain fetch, never through the egress proxy.
    response = await (options.fetchImpl ?? fetch)(url, {
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${target.token}`,
        [GIT_BROKER_HEADERS.team]: target.teamId,
        [GIT_BROKER_HEADERS.credentialVersion]: String(target.credentialVersion),
        [GIT_BROKER_HEADERS.host]: target.host,
        'user-agent': 'git/2 support-agent-gitlab-probe',
      },
      signal: AbortSignal.timeout(40_000),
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
    // The broker's refusal is a fixed sentence (never a credential); one line of it.
    const reason = (await readPrefix(response, 300)).split('\n')[0]?.replace(/[^\x20-\x7e]/g, '');
    return {
      status,
      pass: false,
      reason:
        status >= 300 && status < 400
          ? 'redirect refused'
          : `refused${reason ? `: ${reason}` : ''}`,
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
    const { cli } = agentConfiguration(env, { offline: true });
    if (!cli) throw new RuntimeConfigurationError('CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN required');
    const ready = await fetchCliRuntimeReadiness(cli.url, cli.token);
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
    const result = await probeGitlabService({
      target: {
        ...cli,
        instanceId: entry.instanceId,
        teamId: entry.teamId,
        credentialVersion: entry.credentialVersion,
        host: entry.gitlab!.host.toLowerCase(),
      },
      project,
      service,
      fetchImpl,
    });
    const line = `gitlab-probe: ${service} ${project} on instance ${entry.instanceId} through the CLI runtime: HTTP ${result.status ?? 'none'}: ${result.pass ? 'pass' : `fail (${result.reason})`}`;
    print(cli.token.length >= 8 ? line.replaceAll(cli.token, '[redacted]') : line);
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
