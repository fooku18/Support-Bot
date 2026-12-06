import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** `GIT_SSH_COMMAND` inside containers: port 22 is dropped, not refused (decision 94). */
export const CONTAINER_GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=5';

/** Long boolean options of `docker run` and `docker create` (all others take a value). */
const RUN_BOOLEANS = [
  'detach',
  'interactive',
  'tty',
  'rm',
  'init',
  'privileged',
  'publish-all',
  'read-only',
  'sig-proxy',
  'oom-kill-disable',
  'no-healthcheck',
  'disable-content-trust',
  'quiet',
  'help',
  'use-api-socket',
];

/** A word for bash, in single quotes. */
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function script(
  options: { realDocker: string; gitDeps: string; gitConfig: string },
  goPrivateEnv: string,
): string {
  return `#!/bin/bash
# The sandbox's docker, written by the sandbox daemon at every start and first
# in every command's PATH. run, create and build get --network host (bridge
# networks have no outbound access under gVisor) unless the call names
# --network or --net itself (for run and create: before the image). run and
# create also get the git dependencies read-only, GIT_CONFIG_GLOBAL and
# GIT_SSH_COMMAND, ahead of the call's own options (a later -e wins). When
# set, GOPRIVATE is forwarded by name to containers and as a build argument.
# Every other call reaches the real CLI unchanged.
real=${quote(options.realDocker)}
deps=${quote(options.gitDeps)}
gitconfig=${quote(options.gitConfig)}
args=("$@")
n=\${#args[@]}
i=0
# The CLI's global options come before the command.
while (( i < n )); do
  case \${args[i]} in
    --config|-c|--context|-H|--host|-l|--log-level|--tlscacert|--tlscert|--tlskey) i=$((i + 2)) ;;
    -*) i=$((i + 1)) ;;
    *) break ;;
  esac
done
kind=
at=$((i + 1))
case \${args[i]:-} in
  run|create) kind=container ;;
  build) kind=build ;;
  container)
    case \${args[i + 1]:-} in run|create) kind=container; at=$((i + 2)) ;; esac ;;
  image|builder|buildx)
    if [[ \${args[i + 1]:-} == build ]]; then kind=build; at=$((i + 2)); fi ;;
esac
if [[ -z $kind ]]; then exec "$real" "$@"; fi
explicit=
for (( j = at; j < n; j++ )); do
  a=\${args[j]}
  case $a in
    --network|--network=*|--net|--net=*) explicit=1; break ;;
    --) break ;;
  esac
  if [[ $kind == build ]]; then continue; fi
  if [[ $a == --*=* ]]; then :
  elif [[ $a =~ ^--(${RUN_BOOLEANS.join('|')})$ ]]; then :
  elif [[ $a == --* ]]; then j=$((j + 1))
  elif [[ $a =~ ^-[ditPq]+$ ]]; then :
  elif [[ $a =~ ^-[A-Za-z]$ ]]; then j=$((j + 1))
  elif [[ $a == -* ]]; then :
  else break
  fi
done
extra=()
if [[ -z $explicit ]]; then extra+=(--network host); fi
if [[ $kind == container ]]; then
  extra+=(--mount "type=bind,source=$deps,target=$deps,readonly"
    -e "GIT_CONFIG_GLOBAL=$gitconfig"
    -e ${quote(`GIT_SSH_COMMAND=${CONTAINER_GIT_SSH_COMMAND}`)})
  if [[ -n $GOPRIVATE ]]; then extra+=(--env-file ${quote(goPrivateEnv)}); fi
elif [[ -n $GOPRIVATE ]]; then
  extra+=(--build-arg GOPRIVATE)
fi
exec "$real" "\${args[@]:0:at}" "\${extra[@]}" "\${args[@]:at}"
`;
}

/**
 * Writes the command shim `<dir>/docker` (root-owned, 0755; replaced
 * atomically on every start) with the real CLI and the git dependency paths
 * baked in.
 */
export function writeDockerShim(options: {
  dir: string;
  realDocker: string;
  gitDeps: string;
  gitConfig: string;
}): void {
  fs.mkdirSync(options.dir, { recursive: true, mode: 0o755 });
  const goPrivateEnv = path.join(options.dir, 'goprivate.env');
  fs.writeFileSync(goPrivateEnv, 'GOPRIVATE\n', { mode: 0o644 });
  const temp = path.join(options.dir, `.docker-${randomBytes(6).toString('hex')}`);
  fs.writeFileSync(temp, script(options, goPrivateEnv), { mode: 0o755, flag: 'wx' });
  fs.renameSync(temp, path.join(options.dir, 'docker'));
}
