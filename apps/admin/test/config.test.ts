import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { html, page } from '../src/views/html.js';

const settings: Record<string, string> = {
  ADMIN_PUBLIC_URL: 'https://admin.example.test',
  ADMIN_INTERNAL_TOKEN: 'i'.repeat(32),
  ADMIN_ADAPTER_TOKEN: 'a'.repeat(32),
  ADMIN_STORE_KEY: 'a'.repeat(64),
  ADMIN_SESSION_KEY: 'b'.repeat(64),
  SLACK_CLIENT_ID: 'synthetic-client',
  SLACK_CLIENT_SECRET: 'synthetic-secret',
};

describe('settings database configuration', () => {
  it('requires login unless explicitly disabled', () => {
    const load = (value?: string) =>
      loadConfig((name) => (name === 'ADMIN_UI_LOGIN_REQUIRED' ? value : settings[name]))
        .uiLoginRequired;
    expect(load()).toBe(true);
    expect(load('true')).toBe(true);
    expect(load('false')).toBe(false);
    expect(() => load('off')).toThrow(/ADMIN_UI_LOGIN_REQUIRED/);
  });
  it('takes single sign-on all or nothing and never with guest access', () => {
    const oidc = {
      ADMIN_OIDC_ISSUER: 'https://idp.example.test',
      ADMIN_OIDC_CLIENT_ID: 'synthetic-client',
      ADMIN_OIDC_CLIENT_SECRET: 'synthetic-secret',
      ADMIN_OIDC_EMAIL_DOMAINS: ' Example.com, example.org ',
    };
    const load = (overrides: Record<string, string>) => {
      const env: Record<string, string> = { ...settings, ...overrides };
      return loadConfig((name) => env[name]).oidc;
    };
    expect(load({})).toBeNull();
    expect(load(oidc)).toEqual({
      issuer: 'https://idp.example.test',
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      emailDomains: ['example.com', 'example.org'],
    });
    expect(() => load({ ADMIN_OIDC_ISSUER: oidc.ADMIN_OIDC_ISSUER })).toThrow(
      /ADMIN_OIDC_CLIENT_ID, ADMIN_OIDC_CLIENT_SECRET, ADMIN_OIDC_EMAIL_DOMAINS: required/,
    );
    expect(() => load({ ...oidc, ADMIN_UI_LOGIN_REQUIRED: 'false' })).toThrow(
      /ADMIN_UI_LOGIN_REQUIRED/,
    );
    expect(() => load({ ADMIN_PASSWORD_LOGIN: 'false' })).toThrow(/ADMIN_PASSWORD_LOGIN/);
    expect(() => load({ ...oidc, ADMIN_PASSWORD_LOGIN: 'no' })).toThrow(/ADMIN_PASSWORD_LOGIN/);
    expect(
      loadConfig((name) => ({ ...settings, ...oidc, ADMIN_PASSWORD_LOGIN: 'false' })[name])
        .passwordLogin,
    ).toBe(false);
    expect(() => load({ ...oidc, ADMIN_OIDC_ISSUER: 'http://idp.example.test' })).toThrow(
      /ADMIN_OIDC_ISSUER/,
    );
    for (const domains of ['*', 'example', '@example.com', ' , '])
      expect(() => load({ ...oidc, ADMIN_OIDC_EMAIL_DOMAINS: domains })).toThrow(
        /ADMIN_OIDC_EMAIL_DOMAINS/,
      );
  });
  it('selects PostgreSQL explicitly or keeps the existing SQLite path', () => {
    const connectionString = 'postgresql://settings@db.example.test/settings';
    const load = (overrides: Record<string, string>) => {
      const env = { ...settings, ...overrides };
      return loadConfig((name) => env[name]).database;
    };
    expect(load({ ADMIN_DATABASE_URL: connectionString })).toEqual({ connectionString });
    expect(load({ ADMIN_DB: '/test/settings.sqlite' })).toEqual({ path: '/test/settings.sqlite' });
    expect(load({})).toEqual({ path: '/var/lib/support-agent-admin/admin.sqlite' });
    expect(() => load({ ADMIN_DATABASE_URL: '' })).toThrow(/ADMIN_DATABASE_URL/);
    expect(() => load({ ADMIN_DATABASE_URL: 'https://example.test' })).toThrow(
      /ADMIN_DATABASE_URL/,
    );
    expect(() => load({ ADMIN_DATABASE_URL: connectionString, ADMIN_DB: '/test/db' })).toThrow(
      /ADMIN_DB/,
    );
  });
});

describe('secret read token', () => {
  it('is optional, at least 32 characters and differs from the internal token', () => {
    const load = (value: string | undefined) =>
      loadConfig((name) => (name === 'ADMIN_SECRET_TOKEN' ? value : settings[name])).secretToken;
    expect(load(undefined)).toBeNull();
    expect(load('  ')).toBeNull();
    expect(load(` ${'s'.repeat(32)} `)).toBe('s'.repeat(32));
    expect(() => load('short')).toThrow(/ADMIN_SECRET_TOKEN/);
    expect(() => load('placeholder')).toThrow(/ADMIN_SECRET_TOKEN/);
    expect(() => load('i'.repeat(32))).toThrow(/differ from ADMIN_INTERNAL_TOKEN/);
  });
});

describe('adapter credential', () => {
  it('requires a separate token for installation reads', () => {
    const load = (adapter: string | undefined) => {
      const env: Record<string, string | undefined> = {
        ...settings,
        ADMIN_ADAPTER_TOKEN: adapter,
        ADMIN_SECRET_TOKEN: 's'.repeat(32),
        ADMIN_CODING_SECRET_TOKEN: 'c'.repeat(32),
      };
      return loadConfig((name) => env[name]);
    };
    expect(load(` ${'a'.repeat(32)} `).adapterToken).toBe('a'.repeat(32));
    for (const invalid of [
      undefined,
      'short',
      'placeholder',
      ...['i', 's', 'c'].map((c) => c.repeat(32)),
    ])
      expect(() => load(invalid)).toThrow(/ADMIN_ADAPTER_TOKEN/);
  });
});

describe('coding secret read token', () => {
  it('is optional, at least 32 characters and differs from the other tokens', () => {
    const load = (value: string | undefined, secret?: string) =>
      loadConfig((name) =>
        name === 'ADMIN_CODING_SECRET_TOKEN'
          ? value
          : name === 'ADMIN_SECRET_TOKEN'
            ? secret
            : settings[name],
      ).codingSecretToken;
    expect(load(undefined)).toBeNull();
    expect(load('  ')).toBeNull();
    expect(load(` ${'c'.repeat(32)} `, 's'.repeat(32))).toBe('c'.repeat(32));
    expect(() => load('short')).toThrow(/ADMIN_CODING_SECRET_TOKEN/);
    expect(() => load('<operator: coding token, 32 characters or more>')).toThrow(
      /ADMIN_CODING_SECRET_TOKEN/,
    );
    expect(() => load('i'.repeat(32))).toThrow(/must differ/);
    expect(() => load('s'.repeat(32), 's'.repeat(32))).toThrow(/must differ/);
  });
});

describe('optional Mastra Studio navigation', () => {
  it('keeps empty/default configuration', () => {
    for (const value of [undefined, '', '  ']) {
      const config = loadConfig((name) => {
        return name === 'ADMIN_STUDIO_URL' ? value : settings[name];
      });
      expect(config.studioUrl).toBeNull();
      expect(config.costRetentionDays).toBe(400);
      expect(config.models).toBeNull();
      const body = page(
        'Settings',
        { adminName: 'operator', csrf: 'csrf', studioUrl: config.studioUrl },
        html``,
      );
      expect(body).not.toContain('Mastra Studio');
      expect(body).not.toContain('href="/threads"');
      for (const path of ['/workspaces', '/config', '/analytics', '/admins', '/tokens', '/audit']) {
        expect(body).toContain(`href="${path}"`);
      }
      expect(body).not.toContain('href="/costs"');
    }
  });

  it('normalizes a public HTTPS origin and renders an ordinary external link only when signed in', () => {
    const config = loadConfig((name) =>
      name === 'ADMIN_STUDIO_URL' ? ' https://studio.example.test:8443/ ' : settings[name],
    );
    expect(config.studioUrl).toBe('https://studio.example.test:8443');
    const body = page(
      'Settings',
      { adminName: 'operator', csrf: 'csrf', studioUrl: config.studioUrl },
      html``,
    );
    expect(body.replace(/\s+/g, ' ')).toContain(
      'href="https://studio.example.test:8443" target="_blank" rel="noopener noreferrer"',
    );
    expect(body).toContain('Mastra Studio');
    expect(
      page('Sign in', { adminName: null, csrf: null, studioUrl: config.studioUrl }, html``),
    ).not.toContain('Mastra Studio');
  });

  it('rejects non-origins without echoing supplied values', () => {
    for (const value of [
      'http://studio.example.test',
      'javascript:alert(1)',
      '/studio',
      'https://user:synthetic-password@studio.example.test',
      'https://studio.example.test/path',
      'https://studio.example.test?secret=synthetic',
      'https://studio.example.test#fragment',
      '<operator: studio URL>',
    ]) {
      try {
        loadConfig((name) => (name === 'ADMIN_STUDIO_URL' ? value : settings[name]));
        throw new Error('Expected invalid Studio URL to be refused');
      } catch (err) {
        expect((err as Error).message).toContain('ADMIN_STUDIO_URL');
        expect((err as Error).message).not.toContain(value);
      }
    }
  });
});
