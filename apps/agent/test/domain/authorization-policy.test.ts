import { describe, expect, it } from 'vitest';
import {
  AuthorizationPolicyError,
  evaluateAuthorization,
  parseAuthorizationPolicy,
} from '../../src/domain/authorization/policy.js';

const policy = (tool = 'atlassian'): string =>
  JSON.stringify({
    version: 2,
    policyId: `policy-${tool}`,
    defaults: { decision: 'deny' },
    roles: {
      collaborator: {
        grants: [
          { actions: ['task.start', 'task.steer', 'task.cancel'] },
          { actions: ['tool.use'], resourceType: 'tool', resources: [tool] },
        ],
      },
    },
    bindings: [
      {
        workspace: 'T0WORKSPACE1',
        channels: ['C0ALLOWED1', 'G0PRIVATE1'],
        roles: ['collaborator'],
      },
    ],
  });

describe('authorization policy', () => {
  it('requires an allowed channel in the bound workspace', () => {
    const parsed = parseAuthorizationPolicy(policy());

    expect(
      evaluateAuthorization(parsed, {
        workspace: 'T0WORKSPACE1',
        channel: 'C0ALLOWED1',
        action: 'task.start',
      }).allowed,
    ).toBe(true);
    expect(
      evaluateAuthorization(parsed, {
        workspace: 'T0WORKSPACE1',
        channel: 'C0DENIED01',
        action: 'task.start',
      }).allowed,
    ).toBe(false);
    expect(
      evaluateAuthorization(parsed, {
        workspace: 'T0OTHER1',
        channel: 'C0ALLOWED1',
        action: 'task.start',
      }).allowed,
    ).toBe(false);
  });

  it('lets environments grant different tools without code changes', () => {
    const e2e = parseAuthorizationPolicy(policy('webFetch'));
    const production = parseAuthorizationPolicy(policy('atlassian'));
    const request = {
      workspace: 'T0WORKSPACE1',
      channel: 'C0ALLOWED1',
      action: 'tool.use' as const,
      resourceType: 'tool' as const,
    };

    expect(evaluateAuthorization(e2e, { ...request, resourceId: 'webFetch' }).allowed).toBe(true);
    expect(evaluateAuthorization(e2e, { ...request, resourceId: 'atlassian' }).allowed).toBe(false);
    expect(evaluateAuthorization(production, { ...request, resourceId: 'atlassian' }).allowed).toBe(
      true,
    );
  });

  it('rejects unknown fields, allow-by-default policies, and mismatched resource grants', () => {
    expect(() =>
      parseAuthorizationPolicy(
        JSON.stringify({
          version: 2,
          policyId: 'unsafe',
          defaults: { decision: 'allow' },
          roles: {},
          bindings: [],
        }),
      ),
    ).toThrow(AuthorizationPolicyError);

    expect(() =>
      parseAuthorizationPolicy(
        JSON.stringify({
          version: 2,
          policyId: 'bad-resource',
          defaults: { decision: 'deny' },
          roles: {
            bad: {
              grants: [
                {
                  actions: ['skill.use'],
                  resourceType: 'tool',
                  resources: ['gitlab'],
                },
              ],
            },
          },
          bindings: [],
        }),
      ),
    ).toThrow(/resourceType/);

    const raw = JSON.parse(policy()) as Record<string, unknown>;
    raw.unexpected = true;
    expect(() => parseAuthorizationPolicy(JSON.stringify(raw))).toThrow(/unknown field/);
  });
});

it('rejects unknown actions and resource types, old schemas, blocked lists and user bindings', () => {
  const source = JSON.parse(policy());
  const role = (grant: object) => ({ roles: { ...source.roles, old: { grants: [grant] } } });
  for (const change of [
    role({ actions: ['task.approveInternet'] }),
    role({ actions: ['task.approveGitlabWrites'] }),
    ...['repository.read', 'workspace.edit', 'gitlab.publish'].map((action) =>
      role({ actions: [action], resourceType: 'repository', resources: ['*'] }),
    ),
    role({ actions: ['tool.use'], resourceType: 'repository', resources: ['*'] }),
    { version: 1 },
    { blocked: [] },
    { blocked: [{ workspace: 'T1', channel: 'C1', user: 'U1' }] },
    { bindings: source.bindings.map((b: object) => ({ ...b, users: ['*'] })) },
  ]) {
    expect(() => parseAuthorizationPolicy(JSON.stringify({ ...source, ...change }))).toThrow(
      AuthorizationPolicyError,
    );
  }
});
