/**
 * The GitLab redaction rules and sensitive-path filtering on their own:
 * every pattern, benign lookalikes, JSON-safe redaction of escaped text,
 * and private key blocks in a streamed trace across chunk and retention
 * boundaries. All secret-shaped values are synthetic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  redactGitlabText,
  redactRuntimeOutput,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import {
  isExpectedGitlabValue,
  isSensitiveGitlabPath,
  PRIVATE_KEY_WITHHELD,
  redactGitlabTokens,
  redactJsonStrings,
  withholdPrivateKeys,
  withholdSensitiveFiles,
} from '../../src/integrations/gitlab/gitlab-redaction.js';
import {
  createTextRetainer,
  failureDetail,
} from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { redactGitStderr } from '../../src/domain/publication/publisher.js';
import {
  BOT_END,
  BOT_START,
  isBotSection,
  publicationFooter,
  publicationMarker,
} from '../../src/integrations/gitlab/mr-bot-section.js';
import {
  BENIGN_CASES,
  FAKE_KEY_LINES,
  fakePem,
  pemLine,
  SECRET_CASES,
} from './helpers/secret-fixtures.js';

afterEach(() => setInstanceRegistry(null));

describe('GitLab text redaction', () => {
  it.each(SECRET_CASES)('redacts $label', ({ text, secret, expected }) => {
    const redacted = redactGitlabText(text);
    expect(redacted).toBe(expected);
    expect(redacted).not.toContain(secret);
  });

  it.each(BENIGN_CASES)('leaves benign text as it is: %s', (text) => {
    expect(redactGitlabText(text)).toBe(text);
  });

  it('keeps the name, separator and quotes of an assignment', () => {
    expect(redactGitlabText('export API_TOKEN="fake value"')).toBe('export API_TOKEN="[redacted]"');
    expect(redactGitlabText("APP_SECRET = 'fake'")).toBe("APP_SECRET = '[redacted]'");
    expect(redactGitlabText('DB_PASSWORD=fake-1 next')).toBe('DB_PASSWORD=[redacted] next');
    expect(redactGitlabText('REGISTRY_PASSWORD: "fake"')).toBe('REGISTRY_PASSWORD: "[redacted]"');
    // Redacted once: an already redacted value is not redacted again.
    expect(redactGitlabText('GET /api?access_token=fake-1&page=2')).toBe(
      'GET /api?access_token=[redacted]&page=2',
    );
  });

  it('stays linear on long runs of brackets, escapes and quotes', () => {
    const started = Date.now();
    expect(redactGitlabText(`A_TOKEN=${'['.repeat(100_000)}`)).toBe('A_TOKEN=[redacted]');
    expect(redactGitlabText(`A_TOKEN=${'[a'.repeat(100_000)}"`)).toBe('A_TOKEN=[redacted]"');
    const unclosed = `A_TOKEN="${'\\x'.repeat(100_000)}`;
    expect(redactGitlabText(unclosed)).toBe(unclosed);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('withholds a private key block, a lone header and an unterminated block', () => {
    expect(withholdPrivateKeys(`a\n${fakePem()}\nb\n${fakePem('OPENSSH ')}\nc`)).toBe(
      `a\n${PRIVATE_KEY_WITHHELD}\nb\n${PRIVATE_KEY_WITHHELD}\nc`,
    );
    // Without an END line, everything after the header is withheld.
    expect(withholdPrivateKeys(`a\n${pemLine('BEGIN')}\n${FAKE_KEY_LINES[0]}\nmore`)).toBe(
      `a\n${PRIVATE_KEY_WITHHELD}`,
    );
  });

  it("ends a block at the agent's section markers, so its task ownership and footer stay", () => {
    const id = '00000000-0000-4000-8000-0000000000b1';
    const task = 'f'.repeat(32);
    const section = [
      BOT_START,
      'Summary.',
      '',
      publicationMarker(id),
      `[task:${task}]`,
      BOT_END,
    ].join('\n');
    const key = [pemLine('BEGIN', 'RSA '), ...FAKE_KEY_LINES].join('\n');
    // A person's lone header above the section: withheld up to it.
    const above = withholdPrivateKeys(`Notes.\n${key}\n\n${section}\nBelow.`);
    expect(above).toBe(`Notes.\n${PRIVATE_KEY_WITHHELD}\n${section}\nBelow.`);
    expect(publicationFooter(above)).toBe(`${task}:${id}`);
    for (const line of FAKE_KEY_LINES) expect(above).not.toContain(line);
    // Also when an END line comes only after the section (a block below it).
    const later = withholdPrivateKeys(`${key}\n${section}\n${fakePem()}`);
    expect(later).toBe(`${PRIVATE_KEY_WITHHELD}\n${section}\n${PRIVATE_KEY_WITHHELD}`);
    // A header inside the section stops before the footer; a task-only footer keeps its line.
    const inside = withholdPrivateKeys(section.replace('Summary.', key));
    expect(inside).toBe(section.replace('Summary.', PRIVATE_KEY_WITHHELD).replace('\n\n', '\n'));
    expect(publicationFooter(inside)).toBe(`${task}:${id}`);
    const taskOnly = [BOT_START, key, `[task:${task}]`, BOT_END].join('\n');
    expect(withholdPrivateKeys(taskOnly)).toBe(
      [BOT_START, PRIVATE_KEY_WITHHELD, `[task:${task}]`, BOT_END].join('\n'),
    );
    expect(isBotSection(withholdPrivateKeys(taskOnly))).toBe(true);
    // Text that only looks like a marker (the agent neutralizes model text) ends nothing.
    expect(withholdPrivateKeys(`${key}\n<!-- support-agent :end -->`)).toBe(PRIVATE_KEY_WITHHELD);
  });

  it('matches an identity field the runtime redacted against the value the app expects', () => {
    // Valid names that look like secrets: a token-prefixed branch and project path.
    const branch = ['release/xapp', 'integration-v2'].join('-');
    const path = ['group/glrt', 'deploy-tools'].join('-');
    const url = `https://gitlab.example.com/${path}/-/merge_requests/7`;
    for (const value of [branch, url]) {
      const answered = redactGitlabText(value);
      expect(answered).not.toBe(value);
      expect(answered).toContain('[redacted]');
      expect(isExpectedGitlabValue(answered, value)).toBe(true);
      expect(isExpectedGitlabValue(value, value)).toBe(true);
    }
    // Another name, a non-string and a redacted value of another shape don't match.
    expect(isExpectedGitlabValue('main', branch)).toBe(false);
    expect(isExpectedGitlabValue(redactGitlabText(branch), 'main')).toBe(false);
    expect(isExpectedGitlabValue(redactGitlabText(branch), 'release/other')).toBe(false);
    expect(isExpectedGitlabValue(undefined, branch)).toBe(false);
    expect(isExpectedGitlabValue('[redacted]', branch)).toBe(false);
  });

  it('shares the GitLab token prefixes with the failure excerpt and Git stderr', () => {
    for (const prefix of ['glpat', 'gldt', 'glptt', 'glrt', 'gloas', 'glcbt', 'glimt']) {
      for (const token of [`${prefix}-fakefakefake0000`, `${prefix}-fakefakefake0000.01.fakesfx`]) {
        expect(redactGitlabTokens(`x ${token} y`)).toBe('x [redacted] y');
        expect(failureDetail('HTTP 401', `bad ${token}`)).not.toContain(token);
        expect(redactGitStderr(`fatal: ${token}`)).not.toContain(token);
      }
    }
  });

  it('redacts a routable GitLab token whole in every runtime answer, not only GitLab', () => {
    // The runtime's own redaction (every service) runs the shared GitLab
    // matcher, so a routable token's dotted suffix never stays behind.
    const routable = `${['glpat', 'fakefakefake0000'].join('-')}.01.fakesfx`;
    expect(redactRuntimeOutput(`a ${routable} b`)).toBe('a [redacted] b');
    expect(redactRuntimeOutput(`a Bearer ${routable} b`)).toBe('a Bearer [redacted] b');
    expect(redactGitlabText(`url?private_token=${routable}&x=1`)).toBe(
      'url?private_token=[redacted]&x=1',
    );
  });
});

describe('JSON-safe redaction', () => {
  it('redacts decoded string values, so escapes hide nothing, and keeps the structure', () => {
    const answer = {
      id: 7,
      draft: false,
      labels: ['a', null],
      description: `Steps\nAuthorization: Bearer fake-in-json\n${fakePem()}\nDB_PASSWORD="fake-pw"`,
      nested: { notes: [{ body: 'deploy with "DEPLOY_TOKEN=fake-nested"' }] },
    };
    const raw = JSON.stringify(answer);
    // The raw text holds the key with escaped newlines: a text rule would miss its lines.
    expect(raw).toContain('\\n');
    const redacted = redactJsonStrings(JSON.parse(raw), redactGitlabText) as typeof answer;
    expect(redacted).toEqual({
      id: 7,
      draft: false,
      labels: ['a', null],
      description: `Steps\nAuthorization: [redacted]\n${PRIVATE_KEY_WITHHELD}\nDB_PASSWORD="[redacted]"`,
      nested: { notes: [{ body: 'deploy with "DEPLOY_TOKEN=[redacted]"' }] },
    });
    expect(JSON.parse(JSON.stringify(redacted))).toEqual(redacted);
  });
});

describe('sensitive paths', () => {
  it.each([
    '.env',
    'config/.env',
    'deep/nested/dir/.ENV',
    '.env.production',
    'app/.env.local',
    'certs/server.pem',
    'tls/Server.KEY',
    'store.p12',
    'home/.ssh/id_rsa',
    'id_rsa.pub',
    '.netrc',
    'ci/.npmrc',
  ])('names %s sensitive', (path) => expect(isSensitiveGitlabPath(path)).toBe(true));

  it.each([
    '.env.example',
    'config/.env.sample',
    '.ENV.TEMPLATE',
    'README.md',
    'environment.ts',
    'src/.envrc.md',
    'keys/key.txt',
    'pem/notes.md',
    'docs/id_rsa-howto/README.md',
    'keyboard.ts',
  ])('reads %s', (path) => expect(isSensitiveGitlabPath(path)).toBe(false));

  it('keeps a withheld blob search row in place with its path and no content', () => {
    const rows = [
      { project_id: 1, path: 'src/app.ts', filename: 'src/app.ts', ref: 'main', data: 'ok' },
      { project_id: 1, path: 'deploy/.env', filename: 'deploy/.env', ref: 'main', data: 'X=1' },
      { project_id: 1, path: 'a/b.txt', filename: 'certs/tls.key', ref: 'main', data: 'k' },
    ];
    const { value, withheld } = withholdSensitiveFiles('search', 'blobs', rows);
    expect(withheld).toBe(2);
    expect(value).toEqual([
      rows[0],
      {
        project_id: 1,
        path: 'deploy/.env',
        filename: 'deploy/.env',
        ref: 'main',
        withheld: expect.stringMatching(/sensitive file/),
      },
      {
        project_id: 1,
        path: 'a/b.txt',
        filename: 'certs/tls.key',
        ref: 'main',
        withheld: expect.stringMatching(/sensitive file/),
      },
    ]);
    expect(JSON.stringify(value)).not.toContain('X=1');
    // Other scopes and operations pass unchanged.
    expect(withholdSensitiveFiles('search', 'commits', rows).withheld).toBe(0);
    expect(withholdSensitiveFiles('list_repository_tree', undefined, rows).value).toBe(rows);
  });

  it('withholds the diff of a sensitive file under its old or its new path', () => {
    const rows = [
      { old_path: 'a.ts', new_path: 'a.ts', diff: '+ok', renamed_file: false },
      { old_path: '.env', new_path: 'config.txt', diff: '-X=1', renamed_file: true },
      { old_path: 'k.txt', new_path: 'k/server.pem', diff: '+key', renamed_file: true },
    ];
    const { value, withheld } = withholdSensitiveFiles('get_merge_request_diffs', undefined, rows);
    expect(withheld).toBe(2);
    expect(value).toEqual([
      rows[0],
      { ...rows[1], diff: null, diff_withheld: expect.stringMatching(/sensitive file/) },
      { ...rows[2], diff: null, diff_withheld: expect.stringMatching(/sensitive file/) },
    ]);
  });
});

describe('private key blocks in a streamed trace', () => {
  const filler = (count: number, tag: string) =>
    Array.from({ length: count }, (_, i) => `${tag} line ${String(i).padStart(4, '0')}`);
  const stream = (body: string, part: 'head' | 'tail', bytes: number, chunk: number) => {
    const raw = Buffer.from(body);
    const retainer = createTextRetainer({ bytes, part });
    for (let at = 0; at < raw.length; at += chunk) retainer.push(raw.subarray(at, at + chunk));
    return retainer.finish();
  };
  const leaks = (text: string) =>
    FAKE_KEY_LINES.some((line) => text.includes(line)) || text.includes('PRIVATE KEY');

  it('withholds a retained tail that starts inside a block', () => {
    // The tail window starts after the BEGIN line, in the key material.
    const body = [
      ...filler(200, 'before'),
      pemLine('BEGIN', 'RSA '),
      ...Array.from({ length: 40 }, () => FAKE_KEY_LINES[0]),
      pemLine('END', 'RSA '),
      ...filler(10, 'after'),
      '',
    ].join('\n');
    for (const chunk of [1, 7, 64, 4096]) {
      const { text, meta } = stream(body, 'tail', 900, chunk);
      expect(leaks(text), `chunk ${chunk}`).toBe(false);
      expect(text.startsWith(PRIVATE_KEY_WITHHELD)).toBe(true);
      expect(text).toContain('after line 0009');
      // Byte counts stay those of the raw stream.
      expect(meta.totalBytes).toBe(Buffer.byteLength(body));
      expect(meta.returnedBytes).toBeLessThanOrEqual(900);
    }
  });

  it('withholds a retained head that ends inside a block', () => {
    const body = [
      ...filler(5, 'before'),
      pemLine('BEGIN', 'EC '),
      ...Array.from({ length: 200 }, () => FAKE_KEY_LINES[1]),
      pemLine('END', 'EC '),
      ...filler(5, 'after'),
      '',
    ].join('\n');
    for (const chunk of [1, 13, 4096]) {
      const { text, meta } = stream(body, 'head', 600, chunk);
      expect(leaks(text), `chunk ${chunk}`).toBe(false);
      expect(text).toBe(`${filler(5, 'before').join('\n')}\n${PRIVATE_KEY_WITHHELD}`);
      expect(meta).toMatchObject({ part: 'head', totalBytes: Buffer.byteLength(body) });
    }
  });

  it('withholds a block that never ends, and keeps text between blocks', () => {
    const body = [
      'start',
      fakePem('OPENSSH '),
      'between the blocks',
      pemLine('BEGIN'),
      FAKE_KEY_LINES[0],
      'the job died here',
      '',
    ].join('\n');
    const { text } = stream(body, 'tail', 10_000, 5);
    expect(text).toBe(
      `start\n${PRIVATE_KEY_WITHHELD}\nbetween the blocks\n${PRIVATE_KEY_WITHHELD}`,
    );
  });

  it('withholds a block whose markers were split across chunks', () => {
    const body = `x\n${fakePem()}\ny\n`;
    for (let chunk = 1; chunk <= body.length; chunk += 3) {
      const { text } = stream(body, 'tail', 10_000, chunk);
      expect(text, `chunk ${chunk}`).toBe(`x\n${PRIVATE_KEY_WITHHELD}\ny\n`);
    }
  });
});
