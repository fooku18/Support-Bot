#!/bin/sh
# The sandbox image's entrypoint, run by tini (PID 1): starts the daemon.
#
# Under gVisor (the pod) nothing else happens. SANDBOX_RUNC_COMPAT=1 adapts
# a non-privileged runc container (the image contract test under runc, a
# Compose test host) so that dockerd can start nested containers with the
# same 17 capabilities and Docker's default seccomp profile:
# - runc mounts the container's cgroup2 namespace read-only: remount it
#   read-write (CAP_SYS_ADMIN; only the container's own subtree) and move
#   every process into a leaf, so nested containers can enable controllers
#   (cgroup v2 allows no processes in an inner node);
# - the default seccomp profile refuses pivot_root and keyctl: unless a
#   /etc/docker/daemon.json exists, write one whose default runtime is runc
#   with chroot instead of pivot_root and without a session keyring. Inside
#   the sandbox this isolates nested containers less, which is no loss:
#   commands reach the Docker socket anyway; the outer container (gVisor in
#   the pod) is the boundary.
set -eu
if [ "${SANDBOX_RUNC_COMPAT:-}" = 1 ]; then
  cgroup=/sys/fs/cgroup
  if awk -v dir="$cgroup" '$2 == dir && $3 == "cgroup2" && $4 ~ /^ro(,|$)/ { found = 1 } END { exit !found }' /proc/self/mounts; then
    mount -o remount,rw "$cgroup"
    mkdir -p "$cgroup/init"
    while read -r pid; do
      echo "$pid" > "$cgroup/init/cgroup.procs" 2>/dev/null || :
    done < "$cgroup/cgroup.procs"
    read -r controllers < "$cgroup/cgroup.controllers" || :
    for controller in $controllers; do
      echo "+$controller" > "$cgroup/cgroup.subtree_control" 2>/dev/null || :
    done
  fi
  if [ ! -e /etc/docker/daemon.json ]; then
    mkdir -p /etc/docker
    printf '%s\n' '{"runtimes": {"runc-compat": {"runtimeType": "io.containerd.runc.v2", "options": {"NoPivotRoot": true, "NoNewKeyring": true}}}, "default-runtime": "runc-compat"}' \
      > /etc/docker/daemon.json
  fi
fi
exec node /app/apps/sandbox/dist/main.js
