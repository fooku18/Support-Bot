/**
 * Synthetic secret-shaped values for the GitLab redaction tests. Every
 * value is obviously fake and assembled at run time from fragments, so no
 * token-shaped literal sits in the source.
 */

/** `prefix` + `body` padded with `fill` to `length` characters. */
const fake = (prefix: string, body: string, length: number, fill = 'X') =>
  prefix + body.padEnd(length, fill);

const dashes = '-'.repeat(5);

/** A PEM marker line, e.g. `pemLine('BEGIN', 'RSA ')`. */
export const pemLine = (edge: 'BEGIN' | 'END', kind = '') =>
  `${dashes}${edge} ${kind}PRIVATE KEY${dashes}`;

/** Fake key material: lines that look like base64 and say they are fake. */
export const FAKE_KEY_LINES = [
  'FAKEKEYMATERIALline1notarealkey',
  'FAKEKEYMATERIALline2notarealkey',
];

/** A whole fake private key block. */
export const fakePem = (kind = 'RSA ') =>
  [pemLine('BEGIN', kind), ...FAKE_KEY_LINES, pemLine('END', kind)].join('\n');

/**
 * One case per pattern: `text` holds the secret-shaped `secret`, which
 * must not survive redaction.
 */
export const SECRET_CASES: ReadonlyArray<{ label: string; text: string; secret: string }> = [
  // Kept from the runtime's redaction.
  { label: 'Basic', text: 'sent Basic ZmFrZTpmYWtlLXZhbHVl', secret: 'ZmFrZTpmYWtlLXZhbHVl' },
  { label: 'Bearer', text: 'sent Bearer fake.bearer.value', secret: 'fake.bearer.value' },
  ...[
    ['sk-', fake('sk-', 'fakefake', 24)],
    ['ATP', fake('ATP', 'FAKEFAKE', 20)],
    ['ddpat_', fake('ddpat_', 'fakefake', 20)],
    ['ddsat_', fake('ddsat_', 'fakefake', 20)],
    ['xoxb-', fake('xoxb-', '0000-fake', 20)],
    ['xoxa-', fake('xoxa-', '0000-fake', 20)],
    ['xoxp-', fake('xoxp-', '0000-fake', 20)],
    // GitLab, now shared with the failure excerpt and Git stderr.
    ['glpat-', fake('glpat-', 'fakefake', 20)],
    ['glpat- routable', `${fake('glpat-', 'fakefake', 20)}.01.fakesuffix`],
    ['gldt-', fake('gldt-', 'fakefake', 20)],
    ['glptt-', fake('glptt-', 'fakefake', 20)],
    ['glrt-', fake('glrt-', 'fakefake', 20)],
    ['gloas-', fake('gloas-', 'fakefake', 20)],
    ['glcbt-', fake('glcbt-', 'fakefake', 20)],
    ['glimt-', fake('glimt-', 'fakefake', 20)],
    // Cloud, GitHub, Vault and Slack shapes.
    ['AKIA', fake('AKIA', 'FAKE', 16, '0')],
    ['ASIA', fake('ASIA', 'FAKE', 16, '0')],
    ['ghp_', fake('ghp_', 'fake', 36, '0')],
    ['gho_', fake('gho_', 'fake', 36, '0')],
    ['ghu_', fake('ghu_', 'fake', 36, '0')],
    ['ghs_', fake('ghs_', 'fake', 36, '0')],
    ['ghr_', fake('ghr_', 'fake', 36, '0')],
    ['github_pat_', fake('github_pat_', 'fake', 60, '0')],
    ['AIza', fake('AIza', 'Fake', 35, '0')],
    ['hvs.', fake('hvs.', 'fake', 40, '0')],
    ['xapp-', fake('xapp-', '1-FAKE', 30, '0')],
    ['xoxe-', fake('xoxe-', '1-fake', 30, '0')],
    ['xoxr-', fake('xoxr-', 'fake', 30, '0')],
  ].map(([label, secret]) => ({ label: label!, text: `value ${secret!} here`, secret: secret! })),
  // Before only in a job trace.
  {
    label: 'authorization header',
    text: 'Authorization: Token fake-header-value',
    secret: 'fake-header-value',
  },
  {
    label: 'proxy-authorization header',
    text: 'proxy-authorization: Digest fake-digest',
    secret: 'fake-digest',
  },
  { label: 'private-token', text: 'PRIVATE-TOKEN: fake-private-1', secret: 'fake-private-1' },
  { label: 'job-token', text: 'JOB-TOKEN: fake-job-1', secret: 'fake-job-1' },
  { label: 'deploy-token', text: 'deploy-token=fake-deploy-1', secret: 'fake-deploy-1' },
  ...['access_token', 'private_token', 'auth_token', 'refresh_token', 'job_token', 'token'].map(
    (name) => ({
      label: `${name}=`,
      text: `GET https://gitlab.example.test/api?${name}=fake-query-${name}&page=2`,
      secret: `fake-query-${name}`,
    }),
  ),
  {
    label: 'URL credentials',
    text: 'clone https://ci-user:fake-url-password@gitlab.example.test/g/p.git',
    secret: 'fake-url-password',
  },
  // Private keys.
  { label: 'PEM block', text: `key:\n${fakePem()}\nafter`, secret: FAKE_KEY_LINES[0]! },
  {
    label: 'OpenSSH PEM block',
    text: `key:\n${fakePem('OPENSSH ')}\nafter`,
    secret: FAKE_KEY_LINES[1]!,
  },
  {
    label: 'lone PEM header',
    text: `${pemLine('BEGIN', 'EC ')}\n`,
    secret: pemLine('BEGIN', 'EC '),
  },
  // Assignments.
  ...[
    ['bare', 'DB_PASSWORD=fake-assign-1', 'fake-assign-1'],
    ['export, double quotes', 'export API_TOKEN="fake assign 2"', 'fake assign 2'],
    ['spaces, single quotes', "APP_SECRET = 'fake-assign-3'", 'fake-assign-3'],
    ['lower case', 'db_password=fake-assign-4', 'fake-assign-4'],
    ['shell list', 'DEPLOY_TOKEN=fake-assign-5; make deploy', 'fake-assign-5'],
    ['make', 'SIGNING_SECRET := fake-assign-6', 'fake-assign-6'],
    ['YAML, quoted', '  REGISTRY_PASSWORD: "fake-assign-7"', 'fake-assign-7'],
    ['JSON in text', '{"SERVICE_TOKEN": "fake-assign-8"}', 'fake-assign-8'],
    ['escaped quotes', 'env: "CACHE_TOKEN=\\"fake-assign-9\\""', 'fake-assign-9'],
    ['quoted with an escape', 'X_SECRET="fake\\"assign-10"', 'assign-10'],
  ].map(([label, text, secret]) => ({
    label: `assignment, ${label!}`,
    text: text!,
    secret: secret!,
  })),
];

/** Text the redaction must leave as it is. */
export const BENIGN_CASES: readonly string[] = [
  'tokenizer=fast and token_count=3',
  'https://gitlab.example.test/g/p and ssh://git@gitlab.example.test/g/p.git',
  'AKIA is a prefix; AKIA123 is too short',
  'ghp_short and gh_pages and github_pat_short',
  'hvs.short and xapp-short',
  'DB_PASSWORD=',
  'DB_PASSWORD=""',
  "DB_PASSWORD=''",
  'API_TOKEN=${API_TOKEN}',
  'API_TOKEN=$API_TOKEN and API_TOKEN="$(cat /run/token-file)"',
  'CI_JOB_TOKEN=[MASKED]',
  'if [ "$DEPLOY_TOKEN" == "" ]; then exit 1; fi',
  'Set DEPLOY_TOKEN in the CI settings.',
  `${dashes}BEGIN PUBLIC KEY${dashes}\nFAKEPUBLICKEY\n${dashes}END PUBLIC KEY${dashes}`,
  'Use the token from the vault; never paste it.',
];
