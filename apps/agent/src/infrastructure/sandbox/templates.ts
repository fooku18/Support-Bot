/**
 * The deployment's sandbox manifests (`pod.yaml`, `pvc.yaml`). The deployment
 * owns them; the agent only validates them, then fills in what is per
 * workspace: the names (dropping `generateName`), the three labels on Pod and
 * claim, the claim on the volume `workspace`, the image and `SANDBOX_TOKEN`
 * on the container `sandbox`, and `automountServiceAccountToken: false` on
 * the pod. A template that would weaken the sandbox boundary or that still
 * carries templating markers is refused.
 */
import { parseAllDocuments } from 'yaml';

export const LABEL_SANDBOX = 'support-agent/sandbox';
export const LABEL_OWNER = 'support-agent/sandbox-owner';
export const LABEL_WORKSPACE = 'support-agent/workspace';
/** Claim annotation the deployment's backstop reads (decision 96). */
export const ANNOTATION_LAST_USED = 'support-agent/last-used';
export const SANDBOX_CONTAINER = 'sandbox';
export const WORKSPACE_VOLUME = 'workspace';

type Json = Record<string, unknown>;

/** A validated manifest, kept as the parsed document. */
export interface SandboxTemplates {
  pod: Json;
  claim: Json;
}

/** Why a template is refused; the message names the problem, never content. */
export class TemplateError extends Error {}

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const record = (value: unknown): Json => (isRecord(value) ? value : {});

const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);

function parseManifest(text: string, kind: string): Json {
  // Checked on the raw text: an unrendered marker may sit in a comment or a key.
  if (text.includes('{{') || text.includes('}}'))
    throw new TemplateError('contains a templating marker ({{ or }})');
  let documents;
  try {
    documents = parseAllDocuments(text);
  } catch {
    throw new TemplateError('is not valid YAML');
  }
  if (!Array.isArray(documents)) throw new TemplateError('is not valid YAML');
  const contents = documents.filter((doc) => doc.contents !== null);
  if (contents.length !== 1) throw new TemplateError('must contain exactly one document');
  const doc = contents[0]!;
  if (doc.errors.length > 0) throw new TemplateError('is not valid YAML');
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new TemplateError('is not valid YAML');
  }
  if (!isRecord(value)) throw new TemplateError('must be a mapping');
  if (value.apiVersion !== 'v1' || value.kind !== kind)
    throw new TemplateError(`must be apiVersion v1, kind ${kind}`);
  if (record(record(value.metadata).labels)[LABEL_SANDBOX] !== 'true')
    throw new TemplateError(`must carry the label ${LABEL_SANDBOX}: "true"`);
  return value;
}

function containers(spec: Json): Json[] {
  return [
    ...list(spec.initContainers),
    ...list(spec.containers),
    ...list(spec.ephemeralContainers),
  ];
}

/** Validates `pod.yaml`; throws TemplateError with the reason. */
export function parsePodTemplate(text: string): Json {
  const pod = parseManifest(text, 'Pod');
  const spec = record(pod.spec);
  for (const field of ['hostNetwork', 'hostPID', 'hostIPC'])
    if (spec[field] === true) throw new TemplateError(`must not set ${field}`);
  if (containers(spec).some((c) => record(c.securityContext).privileged === true))
    throw new TemplateError('must not run a privileged container');
  if (typeof spec.runtimeClassName !== 'string' || spec.runtimeClassName.trim() === '')
    throw new TemplateError('must set runtimeClassName');
  if (!list(spec.containers).some((c) => c.name === SANDBOX_CONTAINER))
    throw new TemplateError(`must have a container named ${SANDBOX_CONTAINER}`);
  // A service-account token would be readable by every sandbox command. The
  // agent renders `automountServiceAccountToken: false`; a template may only
  // agree with it.
  if (
    spec.automountServiceAccountToken !== undefined &&
    spec.automountServiceAccountToken !== false
  )
    throw new TemplateError('must not set automountServiceAccountToken to anything but false');
  const volumes = list(spec.volumes);
  if (
    volumes.some((v) =>
      list(record(v.projected).sources).some((s) => s.serviceAccountToken !== undefined),
    )
  )
    throw new TemplateError('must not project a service account token into a volume');
  if (volumes.some((v) => v.ephemeral !== undefined))
    throw new TemplateError('must not use an ephemeral volume');
  const workspace = volumes.filter((v) => v.name === WORKSPACE_VOLUME);
  const sources =
    workspace.length === 1 ? Object.keys(workspace[0]!).filter((k) => k !== 'name') : [];
  if (sources.length !== 1 || sources[0] !== 'persistentVolumeClaim')
    throw new TemplateError(
      `must have one volume named ${WORKSPACE_VOLUME} of type persistentVolumeClaim`,
    );
  return pod;
}

/** Validates `pvc.yaml`; throws TemplateError with the reason. */
export function parseClaimTemplate(text: string): Json {
  const claim = parseManifest(text, 'PersistentVolumeClaim');
  const spec = record(claim.spec);
  if (typeof spec.storageClassName !== 'string' || spec.storageClassName.trim() === '')
    throw new TemplateError('must set storageClassName');
  const size = record(record(spec.resources).requests).storage;
  if ((typeof size !== 'string' || size.trim() === '') && typeof size !== 'number')
    throw new TemplateError('must request a storage size');
  return claim;
}

export interface SandboxIdentity {
  owner: string;
  /** First 16 hex characters of the workspace id (also its label value). */
  workspace16: string;
}

export const podName = (workspace16: string) => `sandbox-${workspace16}`;
export const claimName = (workspace16: string) => `sandbox-ws-${workspace16}`;

export function sandboxLabels(identity: SandboxIdentity): Record<string, string> {
  return {
    [LABEL_SANDBOX]: 'true',
    [LABEL_OWNER]: identity.owner,
    [LABEL_WORKSPACE]: identity.workspace16,
  };
}

function withMetadata(template: Json, name: string, namespace: string, identity: SandboxIdentity) {
  const object = structuredClone(template);
  const metadata = { ...record(object.metadata) };
  delete metadata.generateName;
  metadata.name = name;
  metadata.namespace = namespace;
  metadata.labels = { ...record(metadata.labels), ...sandboxLabels(identity) };
  object.metadata = metadata;
  return object;
}

/** The claim to create for a workspace; `lastUsed` is the backstop's annotation. */
export function renderClaim(
  templates: SandboxTemplates,
  options: { namespace: string; identity: SandboxIdentity; lastUsed: string },
): Json {
  const claim = withMetadata(
    templates.claim,
    claimName(options.identity.workspace16),
    options.namespace,
    options.identity,
  );
  const metadata = record(claim.metadata);
  metadata.annotations = {
    ...record(metadata.annotations),
    [ANNOTATION_LAST_USED]: options.lastUsed,
  };
  return claim;
}

/** The pod to create on the workspace's claim. */
export function renderPod(
  templates: SandboxTemplates,
  options: { namespace: string; identity: SandboxIdentity; image: string; token: string },
): Json {
  const pod = withMetadata(
    templates.pod,
    podName(options.identity.workspace16),
    options.namespace,
    options.identity,
  );
  const spec = record(pod.spec);
  // Kubernetes mounts a token by default when the template omits this.
  spec.automountServiceAccountToken = false;
  for (const volume of list(spec.volumes))
    if (volume.name === WORKSPACE_VOLUME)
      volume.persistentVolumeClaim = {
        ...record(volume.persistentVolumeClaim),
        claimName: claimName(options.identity.workspace16),
      };
  for (const container of list(spec.containers))
    if (container.name === SANDBOX_CONTAINER) {
      container.image = options.image;
      container.env = [
        ...list(container.env).filter((entry) => entry.name !== 'SANDBOX_TOKEN'),
        { name: 'SANDBOX_TOKEN', value: options.token },
      ];
    }
  return pod;
}
