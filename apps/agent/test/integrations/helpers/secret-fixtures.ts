/**
 * Synthetic secret-shaped values for the GitLab redaction tests. Every
 * value is obviously fake and assembled at run time from fragments, so no
 * token-shaped literal sits in the source.
 */

/** `prefix` + `body` padded with `fill` to `length` characters. */
export const fake = (prefix: string, body: string, length: number, fill = 'X') =>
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
 * must not survive redaction; `expected` is the whole redacted text.
 */
export const SECRET_CASES: ReadonlyArray<{
  label: string;
  text: string;
  secret: string;
  expected: string;
}> = [
  // Kept from the runtime's redaction.
  {
    label: 'Basic',
    text: 'sent Basic ZmFrZTpmYWtlLXZhbHVl',
    secret: 'ZmFrZTpmYWtlLXZhbHVl',
    expected: 'sent Basic [redacted]',
  },
  {
    label: 'Bearer',
    text: 'sent Bearer fake.bearer.value',
    secret: 'fake.bearer.value',
    expected: 'sent Bearer [redacted]',
  },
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
    // A routable token: its dotted suffix goes with it.
    ['glpat- routable', `${fake('glpat-', 'fakefake', 20)}.01.fakesuffix`],
    ['gldt-', fake('gldt-', 'fakefake', 20)],
    ['glptt-', fake('glptt-', 'fakefake', 20)],
    ['glrt-', fake('glrt-', 'fakefake', 20)],
    ['glrt- routable', `${fake('glrt-', 'fakefake', 20)}.01.fakesuffix`],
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
  ].map(([label, secret]) => ({
    label: label!,
    text: `value ${secret!} here`,
    secret: secret!,
    expected: 'value [redacted] here',
  })),
  // Before only in a job trace.
  ...[
    ['authorization header', 'Authorization: Token fake-header-value', 'Authorization: [redacted]'],
    [
      'authorization header, JSON',
      '{"Authorization": "Token fake-header-value", "next": 1}',
      '{"Authorization": "[redacted]", "next": 1}',
    ],
    [
      'proxy-authorization header',
      'proxy-authorization: Digest fake-header-value',
      'proxy-authorization: [redacted]',
    ],
    ['private-token', 'PRIVATE-TOKEN: fake-header-value', 'PRIVATE-TOKEN: [redacted]'],
    ['private-token, quoted', 'PRIVATE-TOKEN: "fake-header-value"', 'PRIVATE-TOKEN: "[redacted]"'],
    [
      'private-token, JSON',
      '{"PRIVATE-TOKEN": "fake-header-value"}',
      '{"PRIVATE-TOKEN": "[redacted]"}',
    ],
    [
      'private-token, escaped JSON',
      '{\\"PRIVATE-TOKEN\\": \\"fake-header-value\\"}',
      '{\\"PRIVATE-TOKEN\\": \\"[redacted]\\"}',
    ],
    ['job-token', 'JOB-TOKEN: fake-header-value', 'JOB-TOKEN: [redacted]'],
    ['job-token, single quotes', "job-token='fake-header-value'", "job-token='[redacted]'"],
    ['deploy-token', 'deploy-token=fake-header-value', 'deploy-token=[redacted]'],
    ['deploy-token, quoted', 'deploy-token="fake-header-value"', 'deploy-token="[redacted]"'],
  ].map(([label, text, expected]) => ({
    label: label!,
    text: text!,
    secret: 'fake-header-value',
    expected: expected!,
  })),
  ...['access_token', 'private_token', 'auth_token', 'refresh_token', 'job_token', 'token'].map(
    (name) => ({
      label: `${name}=`,
      text: `GET https://gitlab.example.test/api?${name}=fake-query-${name}&page=2`,
      secret: `fake-query-${name}`,
      expected: `GET https://gitlab.example.test/api?${name}=[redacted]&page=2`,
    }),
  ),
  {
    label: 'URL credentials',
    text: 'clone https://ci-user:fake-url-password@gitlab.example.test/g/p.git',
    secret: 'fake-url-password',
    expected: 'clone https://[redacted]@gitlab.example.test/g/p.git',
  },
  {
    label: 'URL credentials, empty user name',
    text: 'clone https://:fake-url-password@gitlab.example.test/g/p.git',
    secret: 'fake-url-password',
    expected: 'clone https://[redacted]@gitlab.example.test/g/p.git',
  },
  // Private keys.
  {
    label: 'PEM block',
    text: `key:\n${fakePem()}\nafter`,
    secret: FAKE_KEY_LINES[0]!,
    expected: 'key:\n[private key withheld]\nafter',
  },
  {
    label: 'OpenSSH PEM block',
    text: `key:\n${fakePem('OPENSSH ')}\nafter`,
    secret: FAKE_KEY_LINES[1]!,
    expected: 'key:\n[private key withheld]\nafter',
  },
  {
    label: 'lone PEM header',
    text: `${pemLine('BEGIN', 'EC ')}\n`,
    secret: pemLine('BEGIN', 'EC '),
    expected: '[private key withheld]',
  },
  // Assignments: the whole value goes, the name, separator and quotes stay.
  ...[
    ['bare', 'DB_PASSWORD=fake-assign', 'DB_PASSWORD=[redacted]'],
    ['export, double quotes', 'export API_TOKEN="fake assign"', 'export API_TOKEN="[redacted]"'],
    ['spaces, single quotes', "APP_SECRET = 'fake-assign'", "APP_SECRET = '[redacted]'"],
    ['lower case', 'db_password=fake-assign', 'db_password=[redacted]'],
    ['shell list', 'DEPLOY_TOKEN=fake-assign; make deploy', 'DEPLOY_TOKEN=[redacted]; make deploy'],
    ['make', 'SIGNING_SECRET := fake-assign', 'SIGNING_SECRET := [redacted]'],
    ['YAML, quoted', '  REGISTRY_PASSWORD: "fake-assign"', '  REGISTRY_PASSWORD: "[redacted]"'],
    ['JSON in text', '{"SERVICE_TOKEN": "fake-assign"}', '{"SERVICE_TOKEN": "[redacted]"}'],
    [
      'JSON in JSON text',
      '{\\"SERVICE_TOKEN\\": \\"fake-assign\\", \\"n\\": 1}',
      '{\\"SERVICE_TOKEN\\": \\"[redacted]\\", \\"n\\": 1}',
    ],
    [
      'escaped quotes',
      'env: "CACHE_TOKEN=\\"fake-assign\\""',
      'env: "CACHE_TOKEN=\\"[redacted]\\""',
    ],
    ['quoted with an escape', 'X_SECRET="fake\\"assign"', 'X_SECRET="[redacted]"'],
    ['ANSI-C quotes', "DB_PASSWORD=$'fake assign'", "DB_PASSWORD=$'[redacted]'"],
    [
      'ANSI-C quotes with an escape',
      "DB_PASSWORD=$'fake\\'assign' next",
      "DB_PASSWORD=$'[redacted]' next",
    ],
    ['escaped space', 'DB_PASSWORD=fake\\ assign next', 'DB_PASSWORD=[redacted] next'],
    ['quoted, starts with =', 'DB_PASSWORD="=fake-assign"', 'DB_PASSWORD="[redacted]"'],
    ['single quoted, starts with =', "DB_PASSWORD='=fake-assign'", "DB_PASSWORD='[redacted]'"],
    ['in brackets', 'DB_PASSWORD=[fake-assign]', 'DB_PASSWORD=[redacted]'],
    ['after a masked part', 'DB_PASSWORD=[MASKED]fake-assign', 'DB_PASSWORD=[redacted]'],
  ].map(([label, text, expected]) => ({
    label: `assignment, ${label!}`,
    text: text!,
    secret: 'assign',
    expected: expected!,
  })),
  // A shell word is the whole value: quoted and unquoted parts together, escapes kept in it.
  ...[
    ['ANSI-C quotes, job token', "JOB_TOKEN=$'fake assign'", "JOB_TOKEN=$'[redacted]'", 'assign'],
    ['escaped space, token', 'PRIVATE_TOKEN=one\\ two', 'PRIVATE_TOKEN=[redacted]', 'two'],
    ['escaped ampersand', 'JOB_TOKEN=fake\\&still-secret', 'JOB_TOKEN=[redacted]', 'still-secret'],
    ['leading comma', 'DB_PASSWORD=,fake', 'DB_PASSWORD=[redacted]', 'fake'],
    ['leading bracket', 'DB_PASSWORD=]fake', 'DB_PASSWORD=[redacted]', 'fake'],
    ['comma inside', 'DB_PASSWORD=foo,bar', 'DB_PASSWORD=[redacted]', 'bar'],
    [
      'empty single quotes, then text',
      "DB_PASSWORD=''fake-entire-value",
      'DB_PASSWORD=[redacted]',
      'fake-entire-value',
    ],
    [
      'empty double quotes, then text',
      'DB_PASSWORD=""fake-suffix',
      'DB_PASSWORD=[redacted]',
      'fake-suffix',
    ],
    ['adjacent parts', `DB_PASSWORD='fa'part"two"end`, 'DB_PASSWORD=[redacted]', 'part'],
    [
      'unclosed quote, to the end of the line',
      "DB_PASSWORD='fake unclosed\nnext line",
      'DB_PASSWORD=[redacted]\nnext line',
      'unclosed',
    ],
    [
      'query value',
      'GET /api?job_token=fake-q&page=2',
      'GET /api?job_token=[redacted]&page=2',
      'fake-q',
    ],
    [
      'double-encoded escaped quote',
      String.raw`{\"SERVICE_TOKEN\": \"fake\\\"assign\", \"n\": 1}`,
      String.raw`{\"SERVICE_TOKEN\": \"[redacted]\", \"n\": 1}`,
      'assign',
    ],
    [
      'authorization, double-encoded escaped quote',
      String.raw`{\"Authorization\": \"Token fake\\\"assign\", \"n\": 1}`,
      String.raw`{\"Authorization\": \"[redacted]\", \"n\": 1}`,
      'assign',
    ],
  ].map(([label, text, expected, secret]) => ({
    label: `shell word, ${label!}`,
    text: text!,
    secret: secret!,
    expected: expected!,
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
  'DB_PASSWORD=[redacted] and DB_PASSWORD="[MASKED]"',
  'if [ "$DEPLOY_TOKEN" == "" ]; then exit 1; fi',
  'if [[ $DEPLOY_TOKEN == "$EXPECTED" ]]; then exit 1; fi',
  'assert(DEPLOY_TOKEN === expected)',
  'Set DEPLOY_TOKEN in the CI settings.',
  `${dashes}BEGIN PUBLIC KEY${dashes}\nFAKEPUBLICKEY\n${dashes}END PUBLIC KEY${dashes}`,
  'Use the token from the vault; never paste it.',
  // A header without a value never takes the next line.
  'Authorization:\nnext-line-value',
  'PRIVATE-TOKEN:\nnext-line-value',
  'proxy-authorization: \t\nnext-line-value',
];
