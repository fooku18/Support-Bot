import { describe, expect, it } from 'vitest';
import { atlassianCredentialFingerprint } from '../../src/integrations/atlassian/atlassian-rest-provider.js';
import { cloudflareCredentialFingerprint } from '../../src/integrations/cloudflare/cloudflare-api-adapter.js';
import { datadogCredentialFingerprint } from '../../src/integrations/datadog/datadog-mcp-provider.js';
import { opsgenieCredentialFingerprint } from '../../src/integrations/opsgenie/opsgenie-provider.js';
import { optimizelyCredentialFingerprint } from '../../src/integrations/optimizely/optimizely-provider.js';
import { slackCredentialFingerprint } from '../../src/integrations/slack/slack-api-adapter.js';

describe('credential fingerprints', () => {
  it('stay byte-identical to the values bindings already hold', () => {
    const token = 'synthetic-token';
    expect({
      jira: atlassianCredentialFingerprint('jira', token),
      confluence: atlassianCredentialFingerprint('confluence', token),
      cloudflare: cloudflareCredentialFingerprint(token),
      datadog: datadogCredentialFingerprint(token),
      opsgenie: opsgenieCredentialFingerprint(token),
      optimizely: optimizelyCredentialFingerprint(token),
      slack: slackCredentialFingerprint(token),
    }).toEqual({
      jira: '38cb64d66bb7ae43',
      confluence: '9965e92351d0128c',
      cloudflare: '2c4467c6b8eac320',
      datadog: '9f84af62e162a351',
      opsgenie: 'f2c20104a9824114',
      optimizely: 'bbf852891e0e0bfc',
      slack: 'cc8b0619a5cffefd',
    });
  });
});
