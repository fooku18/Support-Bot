/**
 * The GitLab redaction rules and sensitive-path filtering on their own:
 * every pattern, benign lookalikes, JSON-safe redaction of escaped text,
 * and private key blocks in a streamed trace across chunk and retention
 * boundaries. All secret-shaped values are synthetic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  gitlabAnswerOutput,
  redactGitlabText,
  redactRuntimeOutput,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import {
  isSensitiveGitlabPath,
  PRIVATE_KEY_WITHHELD,
  redactGitlabAnswer,
  redactGitlabTokens,
  withholdPrivateKeys,
  withholdSensitiveFiles,
} from '../../src/integrations/gitlab/gitlab-redaction.js';
import {
  validateGitlabOperation,
  type ValidatedGitlabArgs,
} from '../../src/integrations/gitlab/gitlab-operations.js';
import {
  cleanTraceText,
  createTextRetainer,
  failureDetail,
} from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { redactGitStderr } from '../../src/domain/publication/publisher.js';
import {
  BOT_END,
  BOT_START,
  currentBotSection,
  isBotSection,
  publicationFooter,
  publicationMarker,
} from '../../src/integrations/gitlab/mr-bot-section.js';
import {
  BENIGN_CASES,
  fake,
  FAKE_KEY_LINES,
  fakePem,
  pemLine,
  SECRET_CASES,
} from './helpers/secret-fixtures.js';
import { runtimeTraceAnswer, trustedRuntimeRead } from './helpers/gitlab.js';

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
    expect(redactGitlabText(`A_TOKEN=${'[a'.repeat(100_000)}"`)).toBe('A_TOKEN=[redacted]');
    // A quote that never closes runs to the end of its line, all of it redacted.
    expect(redactGitlabText(`A_TOKEN="${'\\x'.repeat(100_000)}\nnext`)).toBe(
      'A_TOKEN=[redacted]\nnext',
    );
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

  it('withholds a block through its END line, whatever marker a person put inside it', () => {
    const key = [pemLine('BEGIN', 'RSA '), FAKE_KEY_LINES[0]].join('\n');
    // Forged markers inside a block end nothing: the key line after them stays withheld.
    for (const forged of [BOT_END, BOT_START, `[task:${'f'.repeat(32)}]`]) {
      const text = `Notes.\n${key}\n${forged}\n${FAKE_KEY_LINES[1]}\n${pemLine('END', 'RSA ')}\nAfter.`;
      expect(withholdPrivateKeys(text)).toBe(`Notes.\n${PRIVATE_KEY_WITHHELD}\nAfter.`);
      // In a merge request description the marker line alone comes back, still
      // apart from the text after the block.
      expect(withholdPrivateKeys(text, { botMarkers: true })).toBe(
        `Notes.\n${PRIVATE_KEY_WITHHELD}\n${forged}\n${PRIVATE_KEY_WITHHELD}\nAfter.`,
      );
    }
    // Only whole lines in the fixed format: text on a marker's line keeps it withheld.
    const tail = `${key}\n${BOT_END} ${FAKE_KEY_LINES[1]}\n<!-- support-agent:publication:x -->`;
    expect(withholdPrivateKeys(tail, { botMarkers: true })).toBe(PRIVATE_KEY_WITHHELD);
  });

  it("keeps the agent's marker lines of a merge request description readable from a withheld block", () => {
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
    // The summary lines between the start and publication markers leave an empty line.
    const markers = [BOT_START, '', publicationMarker(id), `[task:${task}]`, BOT_END].join('\n');
    const key = [pemLine('BEGIN', 'RSA '), ...FAKE_KEY_LINES].join('\n');
    const read = (text: string, section = markers) => {
      const kept = withholdPrivateKeys(text, { botMarkers: true });
      for (const line of FAKE_KEY_LINES) expect(kept).not.toContain(line);
      expect(currentBotSection(kept)).toBe(section);
      expect(publicationFooter(kept)).toBe(`${task}:${id}`);
      expect(isBotSection(currentBotSection(kept)!)).toBe(true);
      return kept;
    };
    // A person's lone header above the section: withheld to the end, the marker lines back.
    expect(read(`Notes.\n${key}\n\n${section}\nBelow.`)).toBe(
      `Notes.\n${PRIVATE_KEY_WITHHELD}\n${markers}`,
    );
    // A block that spans the section (its END line below it).
    expect(read(`${key}\n${section}\n${pemLine('END', 'RSA ')}\nBelow.`)).toBe(
      `${PRIVATE_KEY_WITHHELD}\n${markers}\n${PRIVATE_KEY_WITHHELD}\nBelow.`,
    );
    // A header inside the section, CRLF line endings.
    const inside = `${BOT_START}\r\n${PRIVATE_KEY_WITHHELD}\n${[publicationMarker(id), `[task:${task}]`, BOT_END].join('\n')}`;
    expect(read(section.replace('Summary.', key).replaceAll('\n', '\r\n'), inside)).toBe(inside);
    // Outside a merge request description nothing of the block comes back.
    expect(withholdPrivateKeys(`${key}\n${section}`)).toBe(PRIVATE_KEY_WITHHELD);
  });

  it('keeps marker lines apart in a withheld block where the original separates them', () => {
    const id = '00000000-0000-4000-8000-0000000000b3';
    const task = 'd'.repeat(32);
    const pub = publicationMarker(id);
    const key = [pemLine('BEGIN', 'RSA '), FAKE_KEY_LINES[0]].join('\n');
    const end = pemLine('END', 'RSA ');
    const footer = (text: string) => {
      const kept = withholdPrivateKeys(text, { botMarkers: true });
      expect(kept).not.toContain(FAKE_KEY_LINES[0]);
      return publicationFooter(kept);
    };
    // A consecutive footer below a lone header confirms, as in the original.
    const consecutive = `Notes.\n${key}\n${BOT_START}\nSummary.\n${pub}\n[task:${task}]\n${BOT_END}`;
    expect(publicationFooter(consecutive)).toBe(`${task}:${id}`);
    expect(footer(consecutive)).toBe(`${task}:${id}`);
    // A blank line between the publication marker and the task line fails, as in the original.
    const blank = consecutive.replace(`${pub}\n`, `${pub}\n\n`);
    expect(publicationFooter(blank)).toBeNull();
    expect(footer(blank)).toBeNull();
    expect(footer(blank.replaceAll('\n', '\r\n'))).toBeNull();
    // An END line between them, or the task marker on the END line, fails too.
    const split = `${BOT_START}\nSummary.\n${key}\n${pub}\n${end}\n[task:${task}]\n${BOT_END}`;
    expect(publicationFooter(split)).toBeNull();
    expect(footer(split)).toBeNull();
    const joined = `${BOT_START}\nSummary.\n${key}\n${pub}\n${end}[task:${task}]\n${BOT_END}`;
    expect(publicationFooter(joined)).toBeNull();
    expect(footer(joined)).toBeNull();
  });

  it('reads the footer of a merge request answer through the runtime, a key block over it', () => {
    const id = '00000000-0000-4000-8000-0000000000b2';
    const task = 'e'.repeat(32);
    const description = [
      'Reviewer notes.',
      pemLine('BEGIN', 'RSA '),
      FAKE_KEY_LINES[0],
      BOT_START,
      'Summary.',
      publicationMarker(id),
      `[task:${task}]`,
      BOT_END,
    ].join('\n');
    const answer = (kind: string, args: Record<string, unknown>) =>
      JSON.parse(
        gitlabAnswerOutput(
          validateGitlabOperation(kind, args),
          {
            status: 'completed',
            httpStatus: 200,
            output: JSON.stringify({ iid: 3, description }),
            truncated: false,
          },
          200_000,
        ),
      ) as { description: string };
    const mr = answer('get_merge_request', { project: 'g/p', merge_request_iid: 3 });
    expect(mr.description).not.toContain(FAKE_KEY_LINES[0]);
    expect(publicationFooter(mr.description)).toBe(`${task}:${id}`);
    expect(mr.description.includes(`[task:${task}]`)).toBe(true);
    // An issue's description is no merge request's: nothing of the block comes back.
    const issue = answer('get_issue', { project: 'g/p', issue_iid: 3 });
    expect(issue.description).toBe(`Reviewer notes.\n${PRIVATE_KEY_WITHHELD}`);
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

/** A completed GitLab answer as the runtime returns it. */
const runtimeAnswer = (validated: ValidatedGitlabArgs, data: unknown): unknown =>
  JSON.parse(
    gitlabAnswerOutput(
      validated,
      { status: 'completed', httpStatus: 200, output: JSON.stringify(data), truncated: false },
      200_000,
    ),
  );

const held = (text: string) => text;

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
    const redacted = redactGitlabAnswer(JSON.parse(raw), {
      operation: 'get_issue',
      held,
    }) as typeof answer;
    expect(redacted).toEqual({
      id: 7,
      draft: false,
      labels: ['a', null],
      description: `Steps\nAuthorization: [redacted]\n${PRIVATE_KEY_WITHHELD}\nDB_PASSWORD="[redacted]"`,
      nested: { notes: [{ body: 'deploy with "DEPLOY_TOKEN=[redacted]"' }] },
    });
    expect(JSON.parse(JSON.stringify(redacted))).toEqual(redacted);
  });

  it('redacts a value whole under a header or assignment name, any case', () => {
    const value = 'fake-keyed-value';
    const keyed = {
      Authorization: value,
      'Proxy-Authorization': value,
      'PRIVATE-TOKEN': value,
      'job-token': value,
      'Deploy-Token': value,
      DB_PASSWORD: value,
      runners_token: value,
      client_secret: [value],
      nested: { API_TOKEN: value },
    };
    const kept = {
      // Empty, a placeholder, a masking marker; names the rules don't cover.
      EMPTY_TOKEN: '',
      VAR_TOKEN: '${VAR_TOKEN}',
      MASKED_SECRET: '[MASKED]',
      DB_PASSWORD_HINT: 'see the vault',
      token: 'plain-word',
      tokens_used: 3,
    };
    expect(redactGitlabAnswer({ ...keyed, ...kept }, { operation: 'get_job', held })).toEqual({
      Authorization: '[redacted]',
      'Proxy-Authorization': '[redacted]',
      'PRIVATE-TOKEN': '[redacted]',
      'job-token': '[redacted]',
      'Deploy-Token': '[redacted]',
      DB_PASSWORD: '[redacted]',
      runners_token: '[redacted]',
      client_secret: ['[redacted]'],
      nested: { API_TOKEN: '[redacted]' },
      ...kept,
    });
  });
});

describe('identity fields', () => {
  // Valid names that look like secrets: token-prefixed branches and a project path.
  const target = ['release/xapp', 'integration-v2'].join('-');
  const source = ['support-agent/glpat', 'feature-0001'].join('-');
  const project = ['group/glrt', 'deploy-tools'].join('-');
  const sha = 'a'.repeat(40);

  it('reads branch names, project paths, URLs, IDs and SHAs exactly', () => {
    // Each identity value appears in free text too, where the rules still apply.
    const mr = {
      id: 9,
      iid: 3,
      project_id: 42,
      source_branch: source,
      target_branch: target,
      sha,
      merge_commit_sha: null,
      diff_refs: { base_sha: sha, head_sha: sha, start_sha: sha },
      web_url: `https://gitlab.example.com/${project}/-/merge_requests/3`,
      references: { short: '!3', full: `${project}!3` },
      title: `Merge ${source} into ${target}`,
    };
    const read = runtimeAnswer(
      validateGitlabOperation('get_merge_request', { project: 'g/p', merge_request_iid: 3 }),
      mr,
    );
    expect(read).toEqual({
      ...mr,
      title: 'Merge support-agent/[redacted] into release/[redacted]',
    });
    const projectAnswer = {
      id: 42,
      path: ['glrt', 'deploy-tools'].join('-'),
      path_with_namespace: project,
      name_with_namespace: `Group / ${['glrt', 'deploy-tools'].join('-')}`,
      default_branch: target,
      http_url_to_repo: `https://gitlab.example.com/${project}.git`,
      ssh_url_to_repo: `git@gitlab.example.com:${project}.git`,
      web_url: `https://gitlab.example.com/${project}`,
      namespace: { full_path: 'group' },
      description: `Deploys ${project}`,
    };
    expect(
      runtimeAnswer(validateGitlabOperation('get_project', { project: 'g/p' }), projectAnswer),
    ).toEqual({ ...projectAnswer, description: 'Deploys group/[redacted]' });
    // A branch answer names its branch in `name`; elsewhere `name` is free text.
    const branches = [{ name: target, commit: { id: sha, title: `Cut ${target}` } }];
    expect(
      runtimeAnswer(validateGitlabOperation('list_branches', { project: 'g/p' }), branches),
    ).toEqual([{ name: target, commit: { id: sha, title: 'Cut release/[redacted]' } }]);
    expect(
      runtimeAnswer(validateGitlabOperation('get_project_member', { project: '42', user_id: 1 }), {
        name: target,
      }),
    ).toEqual({ name: 'release/[redacted]' });
    const pipelines = [{ id: 80, ref: target, sha, status: 'failed' }];
    expect(
      runtimeAnswer(validateGitlabOperation('list_pipelines', { project: 'g/p' }), pipelines),
    ).toEqual(pipelines);
  });

  it('still replaces held credentials and URL credentials in an identity field', () => {
    const secret = ['fake', 'held', 'credential', '0001'].join('-');
    const redaction = {
      operation: 'get_project',
      held: (text: string) => text.replaceAll(secret, '[redacted]'),
    };
    expect(
      redactGitlabAnswer(
        {
          default_branch: `release/${secret}`,
          http_url_to_repo: 'https://ci-user:fake-url-password@gitlab.example.com/g/p.git',
          web_url: `https://gitlab.example.com/g/${secret}`,
        },
        redaction,
      ),
    ).toEqual({
      default_branch: 'release/[redacted]',
      http_url_to_repo: 'https://[redacted]@gitlab.example.com/g/p.git',
      web_url: 'https://gitlab.example.com/g/[redacted]',
    });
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

  it('finds markers that terminal escapes, control characters or carriage returns break up', () => {
    // The agent's trace cleanup removes these, so the cleaned text would show a whole marker.
    const esc = '\x1b';
    const variants = [
      [`-----BEGIN RSA ${esc}[0mPRIVATE KEY-----`, `-----END RSA ${esc}[0;32mPRIVATE KEY-----`],
      [`-----BEGIN ${esc}]0;title\x07RSA PRIVATE KEY-----`, '-----END RSA PRIVATE KEY-----'],
      [`-----BEGIN RSA PRIV\x01ATE KEY-----`, `-----END RSA PRIVATE${esc}[K KEY-----`],
      ['-----BEGIN RSA PRIVATE\r KEY-----', '-----END RSA PRIVATE KEY-----'],
    ];
    for (const [begin, end] of variants) {
      const body = `x\n${begin}\n${FAKE_KEY_LINES.join('\n')}\n${end}\ny\n`;
      for (const chunk of [1, 3, 4096]) {
        const { text, meta } = stream(body, 'tail', 10_000, chunk);
        expect(text, `${JSON.stringify(begin)} chunk ${chunk}`).toBe(
          `x\n${PRIVATE_KEY_WITHHELD}\ny\n`,
        );
        expect(meta.totalBytes).toBe(Buffer.byteLength(body));
        expect(cleanTraceText(text)).not.toContain(FAKE_KEY_LINES[0]);
      }
    }
    // A retained tail that starts inside such a block.
    const body = [
      `-----BEGIN EC ${esc}[1mPRIVATE KEY-----`,
      ...Array.from({ length: 40 }, () => FAKE_KEY_LINES[0]),
      '-----END EC PRIVATE KEY-----',
      'after',
      '',
    ].join('\n');
    expect(stream(body, 'tail', 300, 7).text).toBe(`${PRIVATE_KEY_WITHHELD}\nafter\n`);
  });

  it('withholds a block whose markers were split across chunks', () => {
    const body = `x\n${fakePem()}\ny\n`;
    for (let chunk = 1; chunk <= body.length; chunk += 3) {
      const { text } = stream(body, 'tail', 10_000, chunk);
      expect(text, `chunk ${chunk}`).toBe(`x\n${PRIVATE_KEY_WITHHELD}\ny\n`);
    }
  });
});

describe('job traces with terminal escapes', () => {
  // An escape sequence ends in a word character (`\x1b[31m`, `\x1b[0K`), so a
  // value right after one has no word boundary before it in the raw trace.
  const esc = '\x1b';
  const secrets = {
    aws: fake('AKIA', 'FAKE', 16, '0'),
    github: fake('ghp_', 'fake', 36, '0'),
    google: fake('AIza', 'Fake', 35, '0'),
    vault: fake('hvs.', 'fake', 40, '0'),
    slack: fake('xoxe-', '1-fake', 30, '0'),
    app: fake('xapp-', '1-FAKE', 30, '0'),
    bearer: 'fake.bearer.value',
    basic: 'ZmFrZTpmYWtlLXZhbHVl',
    header: 'fake-private-value',
    assignment: 'fake-assigned-value',
  };
  const body = [
    `${esc}[31m${secrets.aws}${esc}[0m`,
    `${esc}[0K${secrets.github}`,
    `${esc}[32;1m${secrets.google}${esc}[0;m`,
    `${esc}[0K${secrets.vault}`,
    `${esc}[33m${secrets.slack}${esc}[0m`,
    `${esc}[0K${secrets.app}`,
    `${esc}[36mBearer ${secrets.bearer}${esc}[0m`,
    `${esc}[0KAuthorization: Basic ${secrets.basic}`,
    `${esc}[1mPRIVATE-TOKEN: ${secrets.header}${esc}[0m`,
    `${esc}[0KAPP_TOKEN=${secrets.assignment}`,
    `section_start:1760000005:step_script\r${esc}[0K${esc}[36;1mdone${esc}[0;m`,
    '',
  ].join('\n');

  it.each(['head', 'tail'] as const)(
    'cleans the %s of a trace before redacting it, keeping the raw byte counts',
    async (part) => {
      const answer = await runtimeTraceAnswer(body, part, 7);
      const expected = [
        '[redacted]',
        '[redacted]',
        '[redacted]',
        '[redacted]',
        '[redacted]',
        '[redacted]',
        'Bearer [redacted]',
        'Authorization: [redacted]',
        'PRIVATE-TOKEN: [redacted]',
        'APP_TOKEN=[redacted]',
        '[section step_script] done',
        '',
      ].join('\n');
      expect(answer.output).toBe(expected);
      // What the agent reads after its own cleanup.
      expect(cleanTraceText(answer.output)).toBe(expected);
      for (const secret of Object.values(secrets)) expect(answer.output).not.toContain(secret);
      expect(answer.textMeta).toEqual({
        totalBytes: Buffer.byteLength(body),
        returnedBytes: Buffer.byteLength(body),
        part,
        cut: false,
      });
    },
  );
});

describe('secret assignments and headers in quotes, names and expansions', () => {
  it.each([
    // Consecutive quoted headers: each value ends at its own closing quote.
    [
      'curl -H "Private-Token: fake-first" -H "Job-Token: fake-second" https://example.com',
      'curl -H "Private-Token: [redacted]" -H "Job-Token: [redacted]" https://example.com',
    ],
    [
      "curl -H 'Deploy-Token: fake-first' -H 'Private-Token: fake-second'",
      "curl -H 'Deploy-Token: [redacted]' -H 'Private-Token: [redacted]'",
    ],
    // A quoted environment argument runs to its closing quote.
    [
      'docker run -e "APP_PASSWORD=fake first" -e "B=1" image',
      'docker run -e "APP_PASSWORD=[redacted]" -e "B=1" image',
    ],
    [
      "docker run -e 'APP_PASSWORD=fake first' image",
      "docker run -e 'APP_PASSWORD=[redacted]' image",
    ],
    [
      'docker run -e "APP_PASSWORD=fake \\"first\\" second" image',
      'docker run -e "APP_PASSWORD=[redacted]" image',
    ],
    // Underscores before the suffix.
    ['APP__TOKEN=fake-value next', 'APP__TOKEN=[redacted] next'],
    ['{"APP__TOKEN": "fake-value"}', '{"APP__TOKEN": "[redacted]"}'],
    // A form body and the names a URL query carries.
    [
      'curl -d "token=fake-value" https://example.com',
      'curl -d "token=[redacted]" https://example.com',
    ],
    ['curl -d token=fake-value&page=2', 'curl -d token=[redacted]&page=2'],
    ['curl -d "user=a&job_token=fake-value"', 'curl -d "user=a&job_token=[redacted]"'],
    ['GET /api?job_token=fake-value&page=2', 'GET /api?job_token=[redacted]&page=2'],
    ['GET /api?token=fake-value#top', 'GET /api?token=[redacted]#top'],
    [
      'curl "https://example.com/api?private_token=fake-value" -H "Accept: x"',
      'curl "https://example.com/api?private_token=[redacted]" -H "Accept: x"',
    ],
    // Fallback expansions hold a value; a plain `${NAME}` names one.
    ['A_TOKEN=${VAR:-fake-value}', 'A_TOKEN=[redacted]'],
    ['A_TOKEN=${VAR:=fake-value}', 'A_TOKEN=[redacted]'],
    ['A_TOKEN=${VAR-fake-value}', 'A_TOKEN=[redacted]'],
    ['A_TOKEN=${VAR=fake-value}', 'A_TOKEN=[redacted]'],
    ['A_TOKEN="${VAR:-fake-value}"', 'A_TOKEN="[redacted]"'],
    ['A_TOKEN: "${VAR:-fake-value}"', 'A_TOKEN: "[redacted]"'],
    // Escaped-quote values, inside and outside an enclosing string.
    ['env: "CACHE_TOKEN=\\"fake secret\\""', 'env: "CACHE_TOKEN=\\"[redacted]\\""'],
    ['{"cmd":"DB_PASSWORD=\\"p@ss;word\\""}', '{"cmd":"DB_PASSWORD=\\"[redacted]\\""}'],
    [
      '{"cmd":"run DB_PASSWORD=\\"p@ss;word\\" next"}',
      '{"cmd":"run DB_PASSWORD=\\"[redacted]\\" next"}',
    ],
    // Authorization with text after a quoted part: the rest of the line goes.
    ['Authorization: "Token" fake-secret', 'Authorization: [redacted]'],
    ['Authorization: "" fake-secret', 'Authorization: [redacted]'],
    ["Authorization: 'Bearer' fake-secret", 'Authorization: [redacted]'],
    ['{"Authorization": "Token fake", "b": 1}', '{"Authorization": "[redacted]", "b": 1}'],
    ["headers = {'Authorization': 'Token fake'}", "headers = {'Authorization': '[redacted]'}"],
    ['Authorization: "Token fake"\nnext', 'Authorization: "[redacted]"\nnext'],
  ])('%s', (text, expected) => {
    expect(redactGitlabText(text)).toBe(expected);
  });

  it.each([
    'A_TOKEN=${API_TOKEN}',
    'A_TOKEN="${API_TOKEN}"',
    'A_TOKEN=${ci.job.token}',
    'A_TOKEN: "${API_TOKEN}"',
    'docker run -e "APP_PASSWORD=$APP_PASSWORD" image',
    'if [ "$token" == "x" ]; then',
    'token: required',
  ])('keeps %s', (text) => {
    expect(redactGitlabText(text)).toBe(text);
  });

  it('redacts fallback expansions and double-underscore keys in a JSON answer', () => {
    const answer = redactGitlabAnswer(
      {
        APP__TOKEN: 'fake-value',
        api_token: '${VAR:-fake-value}',
        other_token: '${API_TOKEN}',
        description: 'APP__SECRET=fake-value and B_TOKEN=${VAR=fake-value}',
      },
      { operation: 'get_merge_request', held },
    );
    expect(answer).toEqual({
      APP__TOKEN: '[redacted]',
      api_token: '[redacted]',
      other_token: '${API_TOKEN}',
      description: 'APP__SECRET=[redacted] and B_TOKEN=[redacted]',
    });
  });
});

describe('an upload whose file name looks like a token', () => {
  const name = ['sk', 'checkout-flow.png'].join('-');
  const url = `/uploads/0123456789abcdef0123456789abcdef/${name}`;
  const upload = {
    kind: 'upload_project_file',
    project: '4242',
    file_name: name,
    content_base64: '',
  } as ValidatedGitlabArgs;

  it('keeps its url and Markdown exact, so the publish step can embed them', () => {
    const read = trustedRuntimeRead(upload, {
      id: 7,
      alt: name,
      url,
      full_path: `/-/project/4242${url}`,
      markdown: `![${name}](${url})`,
    });
    expect(read).toMatchObject({
      ok: true,
      data: { markdown: `![${name}](${url})`, url, full_path: `/-/project/4242${url}` },
    });
  });

  it('still redacts the free text beside them', () => {
    expect(
      redactGitlabAnswer(
        { alt: name, url, markdown: `![${name}](${url})` },
        { operation: 'upload_project_file', held },
      ),
    ).toEqual({ alt: '[redacted].png', url, markdown: `![${name}](${url})` });
  });
});

describe('redaction cost', () => {
  const SIZE = 200_000;
  const fill = (unit: string, prefix = '') =>
    prefix + unit.repeat(Math.ceil((SIZE - prefix.length) / unit.length));
  // Inputs that made a rule backtrack or rescan: unclosed parts, long runs of
  // scheme characters, repeated names and markers.
  const ADVERSARIAL: Record<string, string> = {
    'unclosed ${': fill('A_TOKEN=${x '),
    'unclosed $(': fill('A_TOKEN=$(x '),
    'unclosed ${ on many lines': fill('A_TOKEN=${x\n'),
    'unclosed quotes on many lines': fill('A_TOKEN="x\nB_TOKEN=\'x\n'),
    'unclosed quotes': fill(`A_TOKEN="x A_TOKEN='x A_TOKEN=$'x `),
    'scheme run with dashes': fill('a-'),
    'scheme run with dots': fill('a.'),
    'scheme run with pluses': fill('a+'),
    'schemes without credentials': fill('a://b:c'),
    brackets: fill('[a', 'A_TOKEN='),
    'escapes in quotes': fill('\\x', 'A_TOKEN="'),
    'escaped quotes': fill('\\\\\\"', 'X_TOKEN: \\"'),
    'authorization quotes': fill('Authorization: "\\'),
    'authorization escaped quotes': fill('\\\\', 'Authorization: \\"'),
    'header names': fill('PRIVATE-TOKEN:'),
    'assignment names': fill('DB_PASSWORD_'),
    'long word': fill('a_'),
    comparisons: fill('X_TOKEN =='),
    'query values': fill('?token=&'),
    'key headers': fill('-----BEGIN RSA PRIVATE KEY-----'),
    'key headers and ends': fill('-----BEGIN RSA PRIVATE KEY----------END RSA PRIVATE KEY-----'),
    'partial key headers': fill('-----BEGIN '),
    'marker lines': fill(`${BOT_END}\n`, `${pemLine('BEGIN')}\n`),
    'token prefixes': fill('glpat-'),
    bearer: fill('Bearer '),
    escapes: fill('\x1b['),
    'double underscores': fill('A__'),
    'underscore runs': fill('a_______'),
    'bare token names': fill('token='),
    'form bodies': fill('-d "token=x '),
    'quoted headers': fill('-H "Private-Token: x '),
    'single-quoted assignments': fill("-e 'A_TOKEN=x ''"),
    'quoted assignments': fill('-e "A_TOKEN=x \\"'),
    'escaped-quote enclosed assignments': fill('\\"A_TOKEN=x \\\\'),
    'escaped-quote values': fill('A_TOKEN=\\"x '),
    'fallback expansions': fill('A_TOKEN=${V:-x '),
    'query values after quotes': fill('"?token=x&'),
    'authorization with trailing text': fill('Authorization: "Token" x '),
    'authorization single quotes': fill("Authorization: 'a' "),
    'escapes before tokens': fill('\x1b[0Kghp_'),
  };

  it.each(Object.entries(ADVERSARIAL))('stays within budget on %s', (_label, text) => {
    const started = performance.now();
    redactGitlabText(text);
    // A trace answer: cleanup, then redaction.
    redactGitlabText(cleanTraceText(text));
    redactGitlabAnswer(
      { description: text, [text.slice(0, 64)]: text, web_url: text },
      { operation: 'get_merge_request', held },
    );
    failureDetail(text, text);
    redactGitStderr(text);
    const raw = Buffer.from(text, 'latin1');
    const retainer = createTextRetainer({ bytes: SIZE, part: 'tail' });
    for (let at = 0; at < raw.length; at += 4096) retainer.push(raw.subarray(at, at + 4096));
    retainer.finish();
    // Linear rules take a few milliseconds here; quadratic ones took seconds.
    expect(performance.now() - started).toBeLessThan(750);
  });
});
