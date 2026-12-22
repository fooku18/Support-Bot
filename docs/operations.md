# Operations

What an operator sets up outside the bot. What each capability does stands in its
[spec](../specs/README.md).

## Sandboxes

Work on code needs a place to run it ([spec](../specs/sandbox.md)). The server
makes one sandbox for each thread and removes it again. Without `SANDBOX_IMAGE`
there is no work on code.

| Setting | Meaning |
| --- | --- |
| `SANDBOX_IMAGE` | Image of the sandbox, built from the same commit as the server: `docker build -f deploy/sandbox/Dockerfile .` |
| `SANDBOX_POD_TEMPLATE_FILE` | Path of the template below. The sandboxes are then pods |
| `SANDBOX_NETWORK` | Name of a Docker network. The sandboxes are then containers in it |
| `SANDBOX_PROXY` | Address of the proxy that is their only way out, such as `http://egress:3128` |
| `SANDBOX_MAX` | How many may exist at a time, default 5. Plan 8 GiB of memory for each |
| `DOCKER_HOST` | With Docker: `unix://` or `tcp://` address of the engine, default `unix:///var/run/docker.sock` |

The server needs a writable temporary directory with room for the projects it
clones, 10 GiB is ample. It reaches every sandbox on port 17080.

### Kubernetes

The runtime class must hold back hostile code, as gVisor does. Give the sandboxes a
namespace of their own: whoever may create pods in a namespace can read its secrets.

```yaml
apiVersion: v1
kind: Pod
metadata:
  namespace: sandboxes
spec:
  runtimeClassName: gvisor
  terminationGracePeriodSeconds: 20
  containers:
    - name: sandbox
      securityContext:
        seccompProfile: { type: RuntimeDefault }
        capabilities:
          drop: [ALL]
          add: [AUDIT_WRITE, CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, MKNOD, NET_ADMIN, NET_BIND_SERVICE,
            NET_RAW, SETFCAP, SETGID, SETPCAP, SETUID, SYS_ADMIN, SYS_CHROOT, SYS_PTRACE]
      resources:
        requests: { cpu: "1", memory: 4Gi }
        limits: { memory: 8Gi }
      volumeMounts:
        - { name: workspace, mountPath: /workspace }
        - { name: workspace, mountPath: /tmp, subPath: .tmp }
  volumes:
    - name: workspace
      ephemeral:
        volumeClaimTemplate:
          spec:
            accessModes: [ReadWriteOnce]
            storageClassName: fast
            resources: { requests: { storage: 50Gi } }
---
apiVersion: v1
kind: PersistentVolumeClaim
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: fast
  resources: { requests: { storage: 20Gi } }
```

The capabilities are for Docker inside the sandbox and count only within gVisor. The
second document is optional: with it, downloaded packages are kept for the next
sandbox of the same project. The server fills in name, labels, image and key, and
adds `SANDBOX_PROXY`. Its service account needs, in that namespace, `create`, `get`,
`list` and `delete` on `pods` and `create` and `delete` on `persistentvolumeclaims`.

### Docker

For development, or a machine that serves nothing else. Two things are weaker than in
Kubernetes: the sandboxes share the kernel of the machine and hold `SYS_ADMIN`, and
the server needs the Docker socket, which makes it root on the machine. The network
should be internal, so that the proxy is the only way out. The server has to be in it
too.

### When something fails

The model tells the user the reason that Docker or Kubernetes gives, and the log has
it in `sandbox ended`. Sandboxes carry the label `lumi.sandbox` in Docker and
`support-agent/sandbox-owner` in Kubernetes, each with an ID that belongs to the
database. After a crash the server removes those it does not know, so never let two
databases with the same content use one cluster.

### A private registry

Its images come through the proxy. The sandbox trusts a certificate it finds at
`/etc/sandbox/certs.d/<host>/ca.crt`. In Kubernetes mount it in the template; with
Docker build an image from the sandbox's that contains it.

### Coming from the TypeScript version

| Before | Now |
| --- | --- |
| `SANDBOX_PROVIDER` | Follows from `SANDBOX_POD_TEMPLATE_FILE` or `SANDBOX_NETWORK` |
| `SANDBOX_TEMPLATE_FILE`, `SANDBOX_CLAIM_TEMPLATE_FILE` | `SANDBOX_POD_TEMPLATE_FILE`. The workspace is an `ephemeral` volume in the pod, a claim is only for the cache |
| `SANDBOX_NAMESPACE` | `metadata.namespace` in the template |
| `SUPPORT_AGENT_INSTANCE` | An ID in the database |
| `SANDBOX_MAX_PARKED`, `SANDBOX_IDLE_TTL_SECONDS`, `SANDBOX_PARK_TTL_DAYS`, `SANDBOX_READY_TIMEOUT_SECONDS`, `SANDBOX_COMMAND_TIMEOUT_MS`, `CODING_WORKSPACE_TTL_DAYS` | Gone; the limits are in the spec |
| `SANDBOX_STATIC_URL`, `SANDBOX_STATIC_TOKEN`, `SANDBOX_RUNC_COMPAT` | Gone; `SANDBOX_NETWORK` makes a sandbox for each thread |
| `CODING_MODE` | `SANDBOX_IMAGE` turns work on code on |
| `NATIVE_CODING_STORE` and its volume | Gone; the work is in the database |

The old pods and claims are not taken over. Delete them once the old version is off.
