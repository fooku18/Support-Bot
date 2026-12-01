/**
 * Sandbox templates (handover section 8, row Template): every refusal, and
 * what the agent fills in on Pod and claim.
 */
import { describe, expect, it } from 'vitest';
import {
  ANNOTATION_LAST_USED,
  LABEL_OWNER,
  LABEL_SANDBOX,
  LABEL_WORKSPACE,
  parseClaimTemplate,
  parsePodTemplate,
  renderClaim,
  renderPod,
} from '../../../src/infrastructure/sandbox/templates.js';
import { POD_YAML, PVC_YAML } from './template-fixtures.js';

const replace = (text: string, from: string, to: string) => {
  expect(text).toContain(from);
  return text.replace(from, to);
};

describe('pod template refusals', () => {
  it.each([
    ['hostNetwork', 'spec:\n', 'spec:\n  hostNetwork: true\n', 'must not set hostNetwork'],
    ['hostPID', 'spec:\n', 'spec:\n  hostPID: true\n', 'must not set hostPID'],
    ['hostIPC', 'spec:\n', 'spec:\n  hostIPC: true\n', 'must not set hostIPC'],
    [
      'a privileged container',
      '      securityContext:\n',
      '      securityContext:\n        privileged: true\n',
      'privileged',
    ],
    [
      'a privileged init container',
      '  containers:\n',
      '  initContainers:\n    - name: init\n      image: x\n      securityContext:\n        privileged: true\n  containers:\n',
      'privileged',
    ],
    ['a missing runtimeClassName', '  runtimeClassName: gvisor\n', '', 'must set runtimeClassName'],
    [
      'a missing sandbox container',
      '    - name: sandbox\n',
      '    - name: worker\n',
      'container named sandbox',
    ],
    [
      'a workspace volume that is not a claim',
      '      persistentVolumeClaim:\n        claimName: replaced\n',
      '      emptyDir: {}\n',
      'volume named workspace of type persistentVolumeClaim',
    ],
    [
      'a missing workspace volume',
      '    - name: workspace\n      persistentVolumeClaim:',
      '    - name: other\n      persistentVolumeClaim:',
      'volume named workspace',
    ],
    [
      'an ephemeral volume',
      '  volumes:\n',
      '  volumes:\n    - name: scratch\n      ephemeral:\n        volumeClaimTemplate: {}\n',
      'ephemeral',
    ],
    [
      'a missing sandbox label',
      '    support-agent/sandbox: "true"\n',
      '',
      'support-agent/sandbox: "true"',
    ],
    [
      'a boolean sandbox label',
      '    support-agent/sandbox: "true"\n',
      '    support-agent/sandbox: true\n',
      'support-agent/sandbox: "true"',
    ],
    [
      'automountServiceAccountToken: true',
      '  automountServiceAccountToken: false\n',
      '  automountServiceAccountToken: true\n',
      'automountServiceAccountToken',
    ],
    [
      'a non-boolean automountServiceAccountToken',
      '  automountServiceAccountToken: false\n',
      '  automountServiceAccountToken: "false"\n',
      'automountServiceAccountToken',
    ],
    [
      'a projected service account token',
      '  volumes:\n',
      '  volumes:\n    - name: api-token\n      projected:\n        sources:\n          - configMap:\n              name: ca\n          - serviceAccountToken:\n              path: token\n              expirationSeconds: 3600\n',
      'service account token',
    ],
    ['an opening templating marker', 'gvisor', '{{ .Values.runtime }}', 'templating marker'],
    ['a closing templating marker in a comment', '# Synthetic', '# }} Synthetic', 'templating'],
    ['another kind', 'kind: Pod', 'kind: Deployment', 'kind Pod'],
  ])('refuses %s', (_name, from, to, message) => {
    expect(() => parsePodTemplate(replace(POD_YAML, from, to))).toThrow(message);
  });

  it('refuses two documents, invalid YAML, aliases and a non-mapping', () => {
    expect(() => parsePodTemplate(`${POD_YAML}---\n${POD_YAML}`)).toThrow('exactly one document');
    expect(() => parsePodTemplate('apiVersion: v1\nkind: [Pod\n')).toThrow('not valid YAML');
    expect(() => parsePodTemplate('- a\n- b\n')).toThrow('mapping');
    expect(() =>
      parsePodTemplate(
        replace(POD_YAML, 'restartPolicy: Never', 'restartPolicy: &a Never\n  x: *a'),
      ),
    ).toThrow();
  });

  it('accepts the reference shape', () => {
    expect(parsePodTemplate(POD_YAML).kind).toBe('Pod');
  });

  it('accepts a projected volume without a service account token', () => {
    const projected = replace(
      POD_YAML,
      '  volumes:\n',
      '  volumes:\n    - name: bundle\n      projected:\n        sources:\n          - configMap:\n              name: ca\n',
    );
    expect(parsePodTemplate(projected).kind).toBe('Pod');
  });
});

describe('claim template refusals', () => {
  it.each([
    [
      'a missing storageClassName',
      '  storageClassName: standard-example\n',
      '',
      'storageClassName',
    ],
    ['a missing size', '      storage: 20Gi\n', '      cpu: "1"\n', 'storage size'],
    [
      'a missing sandbox label',
      '    support-agent/sandbox: "true"\n',
      '    other: "true"\n',
      'support-agent/sandbox',
    ],
    ['a templating marker', '20Gi', '{{ size }}', 'templating marker'],
    ['another kind', 'kind: PersistentVolumeClaim', 'kind: Pod', 'PersistentVolumeClaim'],
  ])('refuses %s', (_name, from, to, message) => {
    expect(() => parseClaimTemplate(replace(PVC_YAML, from, to))).toThrow(message);
  });
});

describe('rendering', () => {
  const templates = { pod: parsePodTemplate(POD_YAML), claim: parseClaimTemplate(PVC_YAML) };
  const identity = { owner: 'instance-a', workspace16: '0123456789abcdef' };
  const labels = {
    'support-agent/sandbox': 'true',
    'support-agent/sandbox-owner': 'instance-a',
    'support-agent/workspace': '0123456789abcdef',
  };

  it('uses the contract names for labels and the annotation', () => {
    expect([LABEL_SANDBOX, LABEL_OWNER, LABEL_WORKSPACE, ANNOTATION_LAST_USED]).toEqual([
      'support-agent/sandbox',
      'support-agent/sandbox-owner',
      'support-agent/workspace',
      'support-agent/last-used',
    ]);
  });

  it('sets the names, labels, claim, image and token on the pod, dropping generateName', () => {
    const pod = renderPod(templates, {
      namespace: 'sandboxes',
      identity,
      image: 'registry.example.com/sandbox@sha256:abc',
      token: 'fixture-token',
    }) as {
      metadata: Record<string, unknown>;
      spec: {
        containers: { name: string; image: string; env: { name: string; value: string }[] }[];
        volumes: { name: string; persistentVolumeClaim?: { claimName: string } }[];
      };
    };
    expect(pod.metadata).toMatchObject({
      name: 'sandbox-0123456789abcdef',
      namespace: 'sandboxes',
      labels: { ...labels, 'app.kubernetes.io/name': 'sandbox' },
    });
    expect(pod.metadata.generateName).toBeUndefined();
    const container = pod.spec.containers[0]!;
    expect(container.image).toBe('registry.example.com/sandbox@sha256:abc');
    expect(container.env.filter((e) => e.name === 'SANDBOX_TOKEN')).toEqual([
      { name: 'SANDBOX_TOKEN', value: 'fixture-token' },
    ]);
    expect(container.env.some((e) => e.name === 'HTTPS_PROXY')).toBe(true);
    expect(pod.spec.volumes[0]!.persistentVolumeClaim).toEqual({
      claimName: 'sandbox-ws-0123456789abcdef',
    });
    // The parsed template itself is untouched.
    expect(JSON.stringify(templates.pod)).not.toContain('fixture-token');
  });

  it('renders automountServiceAccountToken: false whether the template omits it or sets it false', () => {
    const render = (text: string) =>
      renderPod(
        { pod: parsePodTemplate(text), claim: templates.claim },
        { namespace: 'sandboxes', identity, image: 'registry.example.com/x', token: 't' },
      ) as { spec: Record<string, unknown> };
    const omitted = replace(POD_YAML, '  automountServiceAccountToken: false\n', '');
    expect(parsePodTemplate(omitted).spec).not.toHaveProperty('automountServiceAccountToken');
    expect(render(omitted).spec.automountServiceAccountToken).toBe(false);
    expect(parsePodTemplate(POD_YAML).spec).toMatchObject({ automountServiceAccountToken: false });
    expect(render(POD_YAML).spec.automountServiceAccountToken).toBe(false);
  });

  it('sets the name, labels and the last-used annotation on the claim', () => {
    const claim = renderClaim(templates, {
      namespace: 'sandboxes',
      identity,
      lastUsed: '2026-11-30T00:00:00.000Z',
    }) as { metadata: Record<string, unknown> };
    expect(claim.metadata).toMatchObject({
      name: 'sandbox-ws-0123456789abcdef',
      namespace: 'sandboxes',
      labels,
      annotations: { 'support-agent/last-used': '2026-11-30T00:00:00.000Z' },
    });
    expect(claim.metadata.generateName).toBeUndefined();
  });
});
