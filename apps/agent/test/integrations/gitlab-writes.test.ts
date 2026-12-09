/**
 * Trusted writes stay outside the model catalog. They use strict arguments
 * and pinned requests without redirects. Their normalized answers let the
 * publication path can tell a definite refusal from an uncertain outcome.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  GITLAB_CONTROLLER_OPERATIONS,
  GITLAB_OPERATION_METADATA,
  GITLAB_READ_OPERATIONS,
  GITLAB_UPLOAD_MAX_BASE64,
  GITLAB_UPLOAD_MAX_BYTES,
  GITLAB_WRITE_OPERATIONS,
  isDraftTitle,
  isGitlabOperationName,
  isGitlabTransportOperationName,
  MAX_REPLY_BODY,
  MENTION_REFUSALS,
  mergeRequestTitle,
  validateGitlabOperation,
  validateTransportGitlabArgs,
  withoutDraftPrefix,
} from '../../src/integrations/gitlab/gitlab-operations.js';
import {
  buildGitlabRequest,
  normalizeGitlabOutput,
  sendGitlabRequest,
  type GitlabFetch,
} from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { BOT_END, BOT_START } from '../../src/integrations/gitlab/mr-bot-section.js';
import { createServiceToolDefinitions } from '../../src/integrations/tools/service-catalog.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import {
  gitlabViaRuntime,
  RuntimeAnswerError,
  RuntimeConnectionError,
} from '../../src/integrations/tools/runtime-client.js';
import { SANDBOX_MEDIA_MAX_BYTES, SANDBOX_VIDEO_MAX_BYTES } from '../../../sandbox/src/protocol.js';

/** The model-facing GitLab catalog: names, descriptions and input schemas. */
function modelCatalog() {
  const broker = new Proxy({}, { get: () => async () => ({ ok: true, output: '' }) });
  return createServiceToolDefinitions(broker as never, new Set(), { gitlab: true }).map(
    (definition) => ({
      name: definition.name,
      description: definition.description,
      schema: z.toJSONSchema(z.object(definition.inputSchema)),
    }),
  );
}

/** A PNG's signature and the start of its header chunk (34 bytes: base64 ends in `==`). */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000100000001008060000001ff3ff6100', 'hex'),
]);
/** An MP4's `ftyp` box (major brand `isom`, as ffmpeg writes it), then a box header. */
const mp4 = (brand = 'isom') =>
  Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from(`ftyp${brand}`, 'latin1'),
    Buffer.from([0, 0, 2, 0]),
    Buffer.from('isomiso2', 'latin1'),
    Buffer.from([0, 0, 0, 8]),
    Buffer.from('free', 'latin1'),
  ]);
const MP4 = mp4();
const b64 = (bytes: Buffer) => bytes.toString('base64');
const TASK = '0123456789abcdef'.repeat(2);
const SECTION = `${BOT_START}\nNew section.\n[task:${TASK}]\n${BOT_END}`;
const upload = (fields: Record<string, unknown> = {}) =>
  validateGitlabOperation('upload_project_file', {
    project: 'group/app',
    file_name: 'screenshot.png',
    content_base64: b64(PNG),
    ...fields,
  });

describe('the model-facing GitLab catalog', () => {
  it('lists the read operations with their schemas, and excludes writes', () => {
    const catalog = modelCatalog();
    expect(catalog.map((entry) => entry.name).sort()).toEqual([...GITLAB_READ_OPERATIONS].sort());
    for (const entry of catalog) {
      expect(entry.schema, entry.name).toMatchObject({ type: 'object' });
      expect(Object.keys(entry.schema.properties ?? {}).length, entry.name).toBeGreaterThan(0);
    }
    expect(GITLAB_OPERATION_METADATA.map((entry) => entry.name)).toEqual([
      ...GITLAB_READ_OPERATIONS,
    ]);
    const names = catalog.map((entry) => entry.name);
    for (const write of GITLAB_WRITE_OPERATIONS) {
      expect(names).not.toContain(write);
      expect(isGitlabOperationName(write)).toBe(false);
      expect(isGitlabTransportOperationName(write)).toBe(true);
    }
    const tools = createReadServiceTools({
      services: {} as never,
      enabled: new Set(),
      catalog: { gitlab: true },
      authorize: async () => {},
    });
    for (const write of GITLAB_WRITE_OPERATIONS) expect(tools).not.toHaveProperty(write);
  });

  it('bounds an upload by the larger of the sandbox screenshot and video bounds', () => {
    expect(GITLAB_UPLOAD_MAX_BYTES).toBe(
      Math.max(SANDBOX_MEDIA_MAX_BYTES, SANDBOX_VIDEO_MAX_BYTES),
    );
  });
});

describe('create_merge_request', () => {
  const create = (fields: Record<string, unknown> = {}) =>
    validateGitlabOperation('create_merge_request', {
      project: 'group/app',
      source_branch: 'support-agent/task-1',
      target_branch: 'main',
      title: 'support-agent: fix the filter',
      description: 'Body',
      ...fields,
    });

  it("accepts a description that is the agent's one section", () => {
    expect(create({ description: SECTION })).toMatchObject({ description: SECTION });
  });

  it('accepts the project, both branches, a title and an optional description', () => {
    expect(create()).toEqual({
      kind: 'create_merge_request',
      project: 'group/app',
      source_branch: 'support-agent/task-1',
      target_branch: 'main',
      title: 'support-agent: fix the filter',
      description: 'Body',
    });
    expect(create({ description: undefined, project: 42 })).toEqual({
      kind: 'create_merge_request',
      project: '42',
      source_branch: 'support-agent/task-1',
      target_branch: 'main',
      title: 'support-agent: fix the filter',
    });
  });

  it.each<[Record<string, unknown>, RegExp]>([
    [{ project: 'https://gitlab.example.com/group/app' }, /project must be a plain/],
    [{ project: 'app' }, /must include its group/],
    [{ project: '../group/app' }, /segment is not supported/],
    [{ source_branch: 'main' }, /source_branch and target_branch must differ/],
    [{ target_branch: 'support-agent/other' }, /support-agent\/ branches are never merge targets/],
    [{ target_branch: 'main branch' }, /target_branch contains unsupported characters/],
    [{ source_branch: undefined }, /source_branch is required/],
    [{ title: undefined }, /title is required/],
    [{ title: '  ' }, /title must be a non-empty string up to 255/],
    [{ title: 'x'.repeat(256) }, /title must be a non-empty string up to 255/],
    [{ title: 'Draft:', draft: true }, /title must have text besides a draft mark/],
    [{ title: ' Draft: ' }, /title must have text besides a draft mark/],
    [{ description: 'x'.repeat(60_001) }, /description must be a non-empty string up to 60000/],
    [{ description: 'a\0b' }, /description contains unsupported characters/],
    // The agent's markers only as its one section.
    [{ description: `Text ${BOT_END}` }, /must be one marked section/],
    [{ description: `${SECTION}\n${BOT_START}` }, /must be one marked section/],
    [{ labels: ['bug'] }, /unknown argument "labels"/],
    [{ remove_source_branch: true }, /unknown argument "remove_source_branch"/],
    [{ assignee_ids: [1] }, /unknown argument "assignee_ids"/],
    [{ draft: 'yes' }, /draft must be a boolean/],
  ])('refuses %j (%s)', (fields, message) => {
    expect(() => create(fields)).toThrow(message);
  });

  it('opens a draft on request', () => {
    expect(create({ draft: true })).toMatchObject({ draft: true });
    expect(create({ draft: false })).not.toHaveProperty('draft');
  });
});

describe('draft titles', () => {
  it("recognizes GitLab's draft marks and strips every one of them", () => {
    for (const title of [
      'Draft: Fix',
      'draft:Fix',
      'DRAFT:  Fix',
      '[Draft] Fix',
      '(draft)Fix',
      ' Draft: Fix',
    ])
      expect([isDraftTitle(title), withoutDraftPrefix(title)], title).toEqual([true, 'Fix']);
    expect(withoutDraftPrefix('Draft: [Draft] Fix')).toBe('Fix');
    for (const title of ['WIP: Fix', 'Draft - Fix', 'Draft : Fix', '[WIP] Fix', '\u00a0Draft: Fix'])
      expect([isDraftTitle(title), withoutDraftPrefix(title)], title).toEqual([false, title]);
    expect(isDraftTitle('Drafting the filter')).toBe(false);
    expect(withoutDraftPrefix('Fix the draft: handling')).toBe('Fix the draft: handling');
  });

  it('builds the draft and the ready title within 255 characters', () => {
    expect(mergeRequestTitle('[Draft] Fix', true)).toBe('Draft: Fix');
    expect(mergeRequestTitle('Draft: Fix', false)).toBe('Fix');
    expect(mergeRequestTitle('x'.repeat(255), true)).toHaveLength(255);
  });
});

describe('mark_merge_request_ready', () => {
  const SHA = 'a'.repeat(40);
  const ready = (fields: Record<string, unknown> = {}) =>
    validateGitlabOperation('mark_merge_request_ready', {
      project: 4242,
      merge_request_iid: 3,
      task: TASK,
      expected_target_branch: 'main',
      expected_sha: SHA,
      reviewers: ['codereviewer', 'jane.doe'],
      ...fields,
    });

  it('names the task MR, the commit whose pipeline passed and up to five reviewers', () => {
    expect(ready()).toEqual({
      kind: 'mark_merge_request_ready',
      project: '4242',
      merge_request_iid: 3,
      task: TASK,
      expected_target_branch: 'main',
      expected_sha: SHA,
      reviewers: ['codereviewer', 'jane.doe'],
    });
    expect(ready({ reviewers: undefined })).toMatchObject({ reviewers: [] });
    expect(ready({ expected_sha: 'b'.repeat(64) })).toMatchObject({ expected_sha: 'b'.repeat(64) });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a project path', { project: 'group/app' }, /must be the numeric project ID/],
    ['a short task', { task: 'abc' }, /task must be a workspace ID/],
    ['a short sha', { expected_sha: 'abc123' }, /expected_sha must be a full commit SHA/],
    ['an upper-case sha', { expected_sha: 'A'.repeat(40) }, /expected_sha/],
    [
      'no target branch',
      { expected_target_branch: undefined },
      /expected_target_branch is required/,
    ],
    ['six reviewers', { reviewers: ['a', 'b', 'c', 'd', 'e', 'f'] }, /up to 5 distinct/],
    ['an @ name', { reviewers: ['@jane'] }, /up to 5 distinct GitLab usernames/],
    ['a reviewer twice', { reviewers: ['Jane', 'jane'] }, /distinct/],
    ['user IDs', { reviewers: [7] }, /GitLab usernames/],
    ['reviewer_ids', { reviewer_ids: [7] }, /unknown argument "reviewer_ids"/],
    ['a title', { title: 'T' }, /unknown argument "title"/],
  ])('refuses %s', (_label, fields, pattern) => {
    expect(() => ready(fields)).toThrow(pattern);
  });

  it('is a write and never a model tool', () => {
    expect(GITLAB_WRITE_OPERATIONS).toContain('mark_merge_request_ready');
    expect(isGitlabOperationName('mark_merge_request_ready')).toBe(false);
  });
});

describe('update_merge_request', () => {
  const update = (fields: Record<string, unknown>) =>
    validateGitlabOperation('update_merge_request', {
      project: 'group/app',
      merge_request_iid: 7,
      ...fields,
    });

  it("changes the agent's section of the description, and the title only over the expected one", () => {
    expect(update({ bot_section: SECTION, expected_target_branch: 'main' })).toEqual({
      kind: 'update_merge_request',
      project: 'group/app',
      merge_request_iid: 7,
      bot_section: SECTION,
      expected_target_branch: 'main',
    });
    expect(
      update({
        title: 'T',
        expected_title: 'Old',
        bot_section: SECTION,
        expected_target_branch: 'main',
      }),
    ).toMatchObject({ title: 'T', expected_title: 'Old', bot_section: SECTION });
  });

  it.each<[Record<string, unknown>, RegExp]>([
    [{}, /bot_section is required/],
    [{ title: 'T' }, /title and expected_title go together/],
    [{ title: 'T', merge_request_iid: 0 }, /merge_request_iid must be a positive safe integer/],
    [{ title: 'T', merge_request_iid: '7' }, /merge_request_iid must be a positive safe integer/],
    [{ title: 'T', project: 'group/app.git' }, /segment is not supported/],
    [{ state_event: 'close' }, /unknown argument "state_event"/],
    [{ title: 'T', state_event: 'close' }, /unknown argument "state_event"/],
    [{ title: 'T', target_branch: 'main' }, /unknown argument "target_branch"/],
    [{ title: 'T', labels: ['x'] }, /unknown argument "labels"/],
    [{ title: 'T', reviewer_ids: [1] }, /unknown argument "reviewer_ids"/],
    // The whole description is never sent: only the agent's section.
    [{ description: 'D' }, /unknown argument "description"/],
    [{ bot_section: '' }, /bot_section must be a non-empty string/],
    [{ bot_section: 'D', expected_target_branch: 'main' }, /one marked section/],
    [{ bot_section: `${SECTION}\nafter`, expected_target_branch: 'main' }, /one marked section/],
    [
      { bot_section: `${BOT_START}\n${SECTION}`, expected_target_branch: 'main' },
      /one marked section/,
    ],
    [
      {
        bot_section: `${BOT_START}\n[task:${TASK}]\n${BOT_END}\n${BOT_END}`,
        expected_target_branch: 'main',
      },
      /one marked section/,
    ],
    // A section names its task on its last line; a marker above it is text.
    [
      { bot_section: `${BOT_START}\nNo task.\n${BOT_END}`, expected_target_branch: 'main' },
      /one marked section/,
    ],
    [
      {
        bot_section: `${BOT_START}\n[task:${TASK}]\nText.\n${BOT_END}`,
        expected_target_branch: 'main',
      },
      /one marked section/,
    ],
    [{ bot_section: SECTION }, /bot_section and expected_target_branch go together/],
    [{ title: 'T', expected_target_branch: 'main' }, /go together/],
    [{ expected_title: 'T' }, /title and expected_title go together/],
    [{ title: 'Draft:', expected_title: 'T' }, /title must have text besides a draft mark/],
    [
      { title: '[Draft] (Draft) ', expected_title: 'T' },
      /title must have text besides a draft mark/,
    ],
  ])('refuses %j (%s)', (fields, message) => {
    expect(() => update(fields)).toThrow(message);
  });
});

describe('set_merge_request_state', () => {
  const change = (fields: Record<string, unknown> = {}) =>
    validateGitlabOperation('set_merge_request_state', {
      project: 4242,
      merge_request_iid: 3,
      state_event: 'close',
      task: TASK,
      expected_target_branch: 'main',
      ...fields,
    });

  it('accepts a close or a reopen of one merge request of a numeric project for a task', () => {
    expect(change()).toEqual({
      kind: 'set_merge_request_state',
      project: '4242',
      merge_request_iid: 3,
      state_event: 'close',
      task: TASK,
      expected_target_branch: 'main',
    });
    expect(change({ state_event: 'reopen' })).toMatchObject({ state_event: 'reopen' });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a project path', { project: 'group/app' }, /must be the numeric project ID/],
    ['a merge', { state_event: 'merge' }, /state_event must be one of close, reopen/],
    ['no state event', { state_event: undefined }, /state_event must be one of/],
    ['no task', { task: undefined }, /task must be a workspace ID/],
    ['a short task', { task: 'abcdef12' }, /task must be a workspace ID/],
    [
      'no target branch',
      { expected_target_branch: undefined },
      /expected_target_branch is required/,
    ],
    ['a description', { description: 'x' }, /unknown argument "description"/],
    ['no IID', { merge_request_iid: undefined }, /merge_request_iid/],
  ])('refuses %s', (_label, fields, pattern) => {
    expect(() => change(fields)).toThrow(pattern);
  });
});

describe('upload_project_file', () => {
  it('accepts a PNG named .png and an MP4 named .mp4', () => {
    expect(upload()).toEqual({
      kind: 'upload_project_file',
      project: 'group/app',
      file_name: 'screenshot.png',
      content_base64: b64(PNG),
    });
    for (const brand of ['isom', 'iso2', 'mp42', 'avc1'])
      expect(
        upload({ file_name: 'video-20261201T120000Z-ab12.mp4', content_base64: b64(mp4(brand)) }),
      ).toMatchObject({ file_name: 'video-20261201T120000Z-ab12.mp4' });
  });

  it('checks the type by magic bytes, never by the name alone', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ content_base64: b64(Buffer.from('GIF89a......')) }, /neither a PNG nor an MP4/],
      [{ content_base64: b64(Buffer.from('<svg xmlns="x"/>')) }, /neither a PNG nor an MP4/],
      [{ content_base64: b64(PNG.subarray(0, 7)) }, /neither a PNG nor an MP4/],
      [{ content_base64: b64(MP4) }, /is a MP4, but its name ends in \.png/],
      [{ file_name: 'clip.mp4' }, /is a PNG, but its name ends in \.mp4/],
      // ISO base media files that are not MP4 video.
      [{ file_name: 'a.mp4', content_base64: b64(mp4('heic')) }, /neither a PNG nor an MP4/],
      [{ file_name: 'a.mp4', content_base64: b64(mp4('avif')) }, /neither a PNG nor an MP4/],
      [{ file_name: 'a.mp4', content_base64: b64(mp4('qt  ')) }, /neither a PNG nor an MP4/],
      // An `ftyp` box whose size runs past the file.
      [
        {
          file_name: 'a.mp4',
          content_base64: b64(Buffer.concat([Buffer.from([0, 0, 1, 0]), MP4.subarray(4, 16)])),
        },
        /neither a PNG nor an MP4/,
      ],
    ];
    for (const [fields, message] of cases) expect(() => upload(fields)).toThrow(message);
  });

  it('refuses an empty file, a file over the bound and non-canonical base64', () => {
    expect(() => upload({ content_base64: '' })).toThrow(/the file is empty/);
    expect(() => upload({ content_base64: 'A'.repeat(GITLAB_UPLOAD_MAX_BASE64 + 4) })).toThrow(
      /exceeds 33554432 bytes/,
    );
    const atBound = Buffer.alloc(GITLAB_UPLOAD_MAX_BYTES);
    PNG.copy(atBound);
    expect(upload({ content_base64: b64(atBound) })).toMatchObject({ file_name: 'screenshot.png' });
    // One byte more has the same base64 length; the decoded size decides.
    const over = Buffer.alloc(GITLAB_UPLOAD_MAX_BYTES + 1);
    PNG.copy(over);
    expect(b64(over).length).toBe(GITLAB_UPLOAD_MAX_BASE64);
    expect(() => upload({ content_base64: b64(over) })).toThrow(/exceeds 33554432 bytes/);
    for (const content of [
      `${b64(PNG)}\n`,
      b64(PNG).replace(/=+$/, ''),
      `${b64(PNG).slice(0, 8)} ${b64(PNG).slice(8)}`,
      `${b64(PNG).slice(0, -4)}-_==`,
      // Non-zero padding bits decode, but are not what the bytes encode to.
      `${b64(PNG).slice(0, -2)}B=`,
    ])
      expect(() => upload({ content_base64: content })).toThrow(/not canonical base64|empty/);
    expect(() => upload({ content_base64: 42 })).toThrow(/content_base64 must be a base64 string/);
  });

  it('accepts only a plain, safe file name with the extension of its type', () => {
    for (const name of [
      '../screenshot.png',
      'dir/screenshot.png',
      '/screenshot.png',
      '.png',
      '.hidden.png',
      '-screenshot.png',
      'screen shot.png',
      'screenshot.PNG',
      'screenshot.png\n',
      'screen\0shot.png',
      'screen‮shot.png',
      'screenshot.png.exe',
      'screenshot.gif',
      'screenshot',
      `${'s'.repeat(124)}.png`,
      42,
    ])
      expect(() => upload({ file_name: name }), JSON.stringify(name)).toThrow(/file_name must be/);
    expect(upload({ file_name: `${'s'.repeat(123)}.png` })).toMatchObject({
      file_name: `${'s'.repeat(123)}.png`,
    });
  });

  it('refuses unknown keys and a bad project', () => {
    expect(() => upload({ content_type: 'image/png' })).toThrow(/unknown argument "content_type"/);
    expect(() => upload({ path: '/workspace/.media/a.png' })).toThrow(/unknown argument "path"/);
    expect(() => upload({ project: 'gitlab.example.com:group/app' })).toThrow(/project must be/);
  });

  it('re-validates the transport shape with a matching kind at the runtime boundary', () => {
    const validated = upload();
    expect(validateTransportGitlabArgs('upload_project_file', validated)).toEqual(validated);
    expect(() => validateTransportGitlabArgs('create_merge_request', validated)).toThrow(
      /mismatch/,
    );
    expect(() =>
      validateTransportGitlabArgs('upload_project_file', { ...validated, file_name: 'a.mp4' }),
    ).toThrow(/is a PNG/);
  });
});

describe('REST requests of the writes', () => {
  it('builds exact methods, endpoints and bodies', () => {
    expect(
      buildGitlabRequest(
        validateGitlabOperation('create_merge_request', {
          project: 'group/sub/app',
          source_branch: 'support-agent/t1',
          target_branch: 'release/1.2',
          title: 'T',
          description: 'D',
        }),
      ),
    ).toMatchObject({
      operation: 'create_merge_request',
      method: 'POST',
      endpoint: 'projects/group%2Fsub%2Fapp/merge_requests',
      body: {
        kind: 'json',
        value: {
          source_branch: 'support-agent/t1',
          target_branch: 'release/1.2',
          title: 'T',
          remove_source_branch: false,
          description: 'D',
        },
      },
      responseKind: 'json',
    });
    const sectionUpdate = validateGitlabOperation('update_merge_request', {
      project: 'group/app',
      merge_request_iid: 9,
      title: 'New',
      expected_title: 'Old',
      bot_section: SECTION,
      expected_target_branch: 'main',
    });
    const read = (description: string, title = 'Old', draft = false) => ({
      description,
      title,
      draft,
      lockVersion: 5,
    });
    // The section replaces the agent's part of the description read; the rest stays.
    const current = `Basic setup by a reviewer.\n\n${BOT_START}\nold\n${BOT_END}\n\nMore notes.`;
    expect(buildGitlabRequest(sectionUpdate, read(current))).toMatchObject({
      method: 'PUT',
      endpoint: 'projects/group%2Fapp/merge_requests/9',
      body: {
        kind: 'json',
        value: {
          title: 'New',
          description: `Basic setup by a reviewer.\n\n${SECTION}\n\nMore notes.`,
          // GitLab refuses the write (409) if the MR changed since the read.
          lock_version: 5,
        },
      },
    });
    // A title a person changed stays theirs.
    expect(buildGitlabRequest(sectionUpdate, read(current, 'Theirs')).body).toEqual({
      kind: 'json',
      value: {
        description: `Basic setup by a reviewer.\n\n${SECTION}\n\nMore notes.`,
        lock_version: 5,
      },
    });
    // No section yet: it is appended; an empty description becomes the section.
    expect(buildGitlabRequest(sectionUpdate, read('Notes.')).body).toMatchObject({
      value: { description: `Notes.\n\n${SECTION}` },
    });
    expect(buildGitlabRequest(sectionUpdate, read('')).body).toMatchObject({
      value: { description: SECTION },
    });
    // A GitLab before 19.7 answers no version: none is sent.
    expect(buildGitlabRequest(sectionUpdate, { ...read(current), lockVersion: null }).body).toEqual(
      {
        kind: 'json',
        value: {
          title: 'New',
          description: `Basic setup by a reviewer.\n\n${SECTION}\n\nMore notes.`,
        },
      },
    );
    expect(buildGitlabRequest(sectionUpdate, read(current, 'Draft: Old', true)).body).toMatchObject(
      { value: { title: 'Draft: New' } },
    );
    expect(
      buildGitlabRequest(
        validateGitlabOperation('update_merge_request', {
          project: 'group/app',
          merge_request_iid: 9,
          title: 'New',
          expected_title: 'Draft: Old',
          bot_section: SECTION,
          expected_target_branch: 'main',
        }),
        read(current, 'Old'),
      ).body,
    ).toMatchObject({ value: { title: 'New' } });
    // A person renamed it with a mark GitLab does not know: their title stays.
    expect(buildGitlabRequest(sectionUpdate, read(current, 'WIP: Old')).body).not.toHaveProperty(
      'value.title',
    );
    // Ambiguous markers: nothing is built.
    expect(() =>
      buildGitlabRequest(sectionUpdate, read(`${BOT_START} quoted\n${current}`)),
    ).toThrow(/section markers are ambiguous/);
    expect(
      buildGitlabRequest(
        validateGitlabOperation('create_merge_request', {
          project: 42,
          source_branch: 'support-agent/t1',
          target_branch: 'main',
          title: 'Fix the filter',
          draft: true,
        }),
      ).body,
    ).toEqual({
      kind: 'json',
      value: {
        source_branch: 'support-agent/t1',
        target_branch: 'main',
        title: 'Draft: Fix the filter',
        remove_source_branch: false,
      },
    });
    const markReady = validateGitlabOperation('mark_merge_request_ready', {
      project: 4242,
      merge_request_iid: 9,
      task: TASK,
      expected_target_branch: 'main',
      expected_sha: 'a'.repeat(40),
      reviewers: ['rev'],
    });
    expect(
      buildGitlabRequest(markReady, {
        body: { title: 'Fix', reviewer_ids: [3, 7], lock_version: 2 },
      }),
    ).toMatchObject({
      operation: 'mark_merge_request_ready',
      method: 'PUT',
      endpoint: 'projects/4242/merge_requests/9',
      body: { kind: 'json', value: { title: 'Fix', reviewer_ids: [3, 7], lock_version: 2 } },
    });
    expect(() => buildGitlabRequest(markReady)).toThrow(/not checked/);
    // Without the read, nothing is built.
    expect(() => buildGitlabRequest(sectionUpdate)).toThrow(/merge request was not read/);
    const close = validateGitlabOperation('set_merge_request_state', {
      project: 4242,
      merge_request_iid: 9,
      state_event: 'close',
      task: TASK,
      expected_target_branch: 'main',
    });
    expect(buildGitlabRequest(close, { stateEvent: 'close', lockVersion: 4 })).toMatchObject({
      operation: 'set_merge_request_state',
      method: 'PUT',
      endpoint: 'projects/4242/merge_requests/9',
      body: { kind: 'json', value: { state_event: 'close', lock_version: 4 } },
    });
    expect(buildGitlabRequest(close, { stateEvent: 'close', lockVersion: null }).body).toEqual({
      kind: 'json',
      value: { state_event: 'close' },
    });
    expect(() => buildGitlabRequest(close)).toThrow(/merge request was not checked/);
    expect(() => buildGitlabRequest(close, { stateEvent: 'reopen', lockVersion: 4 })).toThrow(
      /not checked/,
    );
    expect(() =>
      buildGitlabRequest(close, { description: '', title: 'T', draft: false, lockVersion: 1 }),
    ).toThrow(/not checked/);
    const file = buildGitlabRequest(upload({ project: 4242 }));
    expect(file).toMatchObject({
      method: 'POST',
      endpoint: 'projects/4242/uploads',
      body: { kind: 'file', name: 'screenshot.png', contentType: 'image/png' },
    });
    expect((file.body as { bytes: Buffer }).bytes.equals(PNG)).toBe(true);
    expect(
      buildGitlabRequest(upload({ file_name: 'clip.mp4', content_base64: b64(MP4) })).body,
    ).toMatchObject({ contentType: 'video/mp4' });
    expect(
      buildGitlabRequest(validateGitlabOperation('get_project', { project: 'g/p' })),
    ).toMatchObject({ method: 'GET', body: null });
  });

  /** Records each request; answers with `respond`. */
  function recorder(respond: () => Response) {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: GitlabFetch = async (url, init) => {
      seen.push({ url: url.href, init });
      return respond();
    };
    return { seen, fetchImpl };
  }
  const send = (validated: Parameters<typeof buildGitlabRequest>[0], fetchImpl: GitlabFetch) =>
    sendGitlabRequest(
      // An update is built on the runtime's read.
      buildGitlabRequest(validated, { description: '', title: 'T', draft: false, lockVersion: 1 }),
      'gitlab.example.com',
      'held-token',
      { timeoutMs: 5_000, maxOutputBytes: 100_000, fetchImpl },
    );

  it("classifies GitLab's commit 404 only from a body it read whole", async () => {
    const commit = validateGitlabOperation('get_commit', { project: 42, sha: 'a'.repeat(40) });
    const message = '{"message":"404 Commit Not Found"}';
    const whole = await sendGitlabRequest(buildGitlabRequest(commit), 'gitlab.example.com', 't', {
      timeoutMs: 5_000,
      maxOutputBytes: 100_000,
      fetchImpl: async () => new Response(message, { status: 404 }),
    });
    expect(whole).toMatchObject({ status: 'failed', httpStatus: 404, output: message });
    let sent = false;
    const cut = await sendGitlabRequest(buildGitlabRequest(commit), 'gitlab.example.com', 't', {
      timeoutMs: 5_000,
      maxOutputBytes: 100_000,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(Buffer.from(message));
              } else controller.error(new Error('connection reset'));
            },
          }),
          { status: 404 },
        ),
    });
    expect(cut).toMatchObject({ status: 'failed', httpStatus: 404, output: '' });
    const normalized = (output: string) =>
      normalizeGitlabOutput({
        operation: 'get_commit',
        project: '42',
        status: 'failed',
        httpStatus: 404,
        output,
      });
    expect(normalized(whole.output)).toMatchObject({ notFound: 'commit' });
    expect(normalized(cut.output)).toMatchObject({ errorCategory: 'not_found' });
    expect(normalized(cut.output)).not.toHaveProperty('notFound');
  });

  it('sends nothing once its time has run out, and reports a timeout during the answer', async () => {
    const calls: string[] = [];
    const request = buildGitlabRequest({ kind: 'get_project', project: '42' });
    const expired = await sendGitlabRequest(request, 'gitlab.example.com', 'token', {
      timeoutMs: 1000,
      maxOutputBytes: 1000,
      signal: AbortSignal.abort(),
      fetchImpl: async (url) => {
        calls.push(url.pathname);
        return Response.json({});
      },
    });
    expect(expired).toMatchObject({ status: 'timed_out', unsent: true });
    expect(calls).toEqual([]);
    const during = await sendGitlabRequest(request, 'gitlab.example.com', 'token', {
      timeoutMs: 50,
      maxOutputBytes: 1000,
      fetchImpl: async (url, init) => {
        calls.push(url.pathname);
        return new Response(
          new ReadableStream({
            start(controller) {
              init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(during.status).toBe('timed_out');
    expect(during).not.toHaveProperty('unsent');
    expect(calls).toHaveLength(1);
  });

  it('sends JSON and multipart bodies with the token only in PRIVATE-TOKEN', async () => {
    const json = recorder(() => new Response('{"iid":3}', { status: 201 }));
    expect(
      await send(
        validateGitlabOperation('create_merge_request', {
          project: 'group/app',
          source_branch: 'support-agent/t1',
          target_branch: 'main',
          title: 'T',
        }),
        json.fetchImpl,
      ),
    ).toEqual({ status: 'completed', httpStatus: 201, output: '{"iid":3}', truncated: false });
    expect(json.seen).toHaveLength(1);
    expect(json.seen[0]!.url).toBe(
      'https://gitlab.example.com/api/v4/projects/group%2Fapp/merge_requests',
    );
    expect(json.seen[0]!.init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        'private-token': 'held-token',
        'content-type': 'application/json',
      },
    });
    expect(JSON.parse(json.seen[0]!.init.body as string)).toEqual({
      source_branch: 'support-agent/t1',
      target_branch: 'main',
      title: 'T',
      remove_source_branch: false,
    });

    const form = recorder(() => new Response('{}', { status: 201 }));
    await send(upload(), form.fetchImpl);
    const init = form.seen[0]!.init;
    expect(init.method).toBe('POST');
    // fetch writes the multipart content type with its boundary.
    expect(init.headers).toEqual({ accept: 'application/json', 'private-token': 'held-token' });
    const body = init.body as FormData;
    expect([...body.keys()]).toEqual(['file']);
    const part = body.get('file') as File;
    expect([part.name, part.type]).toEqual(['screenshot.png', 'image/png']);
    expect(Buffer.from(await part.arrayBuffer()).equals(PNG)).toBe(true);
    for (const { url, init } of [...json.seen, ...form.seen]) {
      expect(url).not.toContain('held-token');
      expect(JSON.stringify(init.headers)).not.toMatch(/authorization|bearer/i);
      expect(typeof init.body === 'string' ? init.body : '').not.toContain('held-token');
    }
  });

  it('never follows a redirect that answers a write', async () => {
    const writes = [
      validateGitlabOperation('create_merge_request', {
        project: 'group/old',
        source_branch: 'support-agent/t1',
        target_branch: 'main',
        title: 'T',
      }),
      validateGitlabOperation('update_merge_request', {
        project: 'group/old',
        merge_request_iid: 1,
        bot_section: SECTION,
        expected_target_branch: 'main',
      }),
      upload({ project: 'group/old' }),
    ];
    for (const status of [301, 302, 303, 307, 308])
      for (const validated of writes) {
        // A same-origin API target a read would follow.
        const gitlab = recorder(
          () => new Response(null, { status, headers: { location: '/api/v4/projects/77' } }),
        );
        const result = await send(validated, gitlab.fetchImpl);
        expect(result).toMatchObject({ status: 'failed', httpStatus: status });
        expect(result.error).toMatch(/redirect that is not followed/);
        expect(gitlab.seen).toHaveLength(1);
        const normalized = normalizeGitlabOutput({
          operation: validated.kind,
          project: 'group/old',
          ...result,
        });
        expect(normalized).toMatchObject({ ok: false, errorCategory: 'upstream' });
        // GitLab answered: a definite refusal, nothing written.
        expect(normalized.uncertain).toBeUndefined();
      }
  });
});

describe('normalized results of the writes', () => {
  const normalize = (
    operation: (typeof GITLAB_WRITE_OPERATIONS)[number],
    status: 'completed' | 'failed' | 'timed_out',
    httpStatus: number | null,
    output: unknown,
    truncated = false,
  ) =>
    normalizeGitlabOutput({
      operation,
      project: 'group/app',
      status,
      httpStatus,
      output: typeof output === 'string' ? output : JSON.stringify(output),
      truncated,
    });

  it('returns the merge request fields of a created or updated merge request', () => {
    const mr = {
      id: 1,
      iid: 3,
      project_id: 4242,
      title: 'T',
      description: 'D',
      state: 'opened',
      source_branch: 'support-agent/t1',
      target_branch: 'main',
      sha: 'abc',
      web_url: 'https://gitlab.example.com/group/app/-/merge_requests/3',
      author: { id: 9, username: 'bot', name: 'Bot', avatar_url: 'https://x' },
      squash: false,
    };
    for (const operation of ['create_merge_request', 'update_merge_request'] as const) {
      const result = normalize(operation, 'completed', 201, mr);
      expect(result).toMatchObject({ ok: true, operation, project: 'group/app' });
      expect(result.data).toEqual({
        ...mr,
        author: { id: 9, username: 'bot', name: 'Bot' },
        squash: undefined,
      });
      expect(result.uncertain).toBeUndefined();
    }
    expect(normalize('create_merge_request', 'completed', 201, [mr])).toMatchObject({
      ok: false,
      errorCategory: 'invalid_response',
      uncertain: true,
    });
  });

  it('returns the upload markdown, url and full path in the shapes GitLab answers', () => {
    const url = '/uploads/66dbcd21ec5d24ed6ea225176098d52b/screenshot.png';
    for (const fullPath of [
      `/-/project/4242${url}`,
      `/group/app${url}`,
      `/group/sub/my.app${url}`,
    ]) {
      const result = normalize('upload_project_file', 'completed', 201, {
        id: 5,
        alt: 'screenshot',
        url,
        full_path: fullPath,
        markdown: `![screenshot](${url})`,
      });
      expect(result).toMatchObject({ ok: true });
      expect(result.data).toEqual({ markdown: `![screenshot](${url})`, url, full_path: fullPath });
    }
    const video = '/uploads/0123456789abcdef0123456789abcdef/clip.mp4';
    expect(
      normalize('upload_project_file', 'completed', 201, {
        url: video,
        full_path: `/-/project/1${video}`,
        markdown: `[clip](${video})`,
      }).data,
    ).toMatchObject({ url: video });
  });

  it('refuses an upload answer in any other shape, as uncertain (GitLab may hold the file)', () => {
    const url = '/uploads/66dbcd21ec5d24ed6ea225176098d52b/screenshot.png';
    const good = { url, full_path: `/-/project/1${url}`, markdown: `![s](${url})` };
    for (const answer of [
      { ...good, url: `https://evil.example${url}` },
      { ...good, url: '/uploads/../../admin/a.png' },
      { ...good, url: '/uploads/XYZ/screenshot.png' },
      { ...good, url: undefined },
      { ...good, markdown: '![s](https://evil.example/a.png)' },
      { ...good, markdown: `![s](${url}) <script>` },
      { ...good, markdown: `![s\n](${url})` },
      { ...good, markdown: undefined },
      { ...good, full_path: url.replace('screenshot', 'other') },
      { ...good, full_path: `/group/../app${url}` },
      { ...good, full_path: `https://evil.example${url}` },
      { ...good, full_path: `//evil.example${url}` },
      { ...good, full_path: undefined },
    ]) {
      const result = normalize('upload_project_file', 'completed', 201, answer);
      expect(result, JSON.stringify(answer)).toMatchObject({
        ok: false,
        data: null,
        errorCategory: 'invalid_response',
        uncertain: true,
      });
    }
  });

  it('classifies refusals as definite and lost or failed answers as uncertain', () => {
    const definite: Array<[number, string, string]> = [
      [400, '{"message":"title is too long"}', 'invalid_input'],
      [401, '{"message":"401 Unauthorized"}', 'authentication'],
      [403, '{"message":"403 Forbidden"}', 'forbidden'],
      [404, '{"message":"404 Project Not Found"}', 'not_found'],
      [409, '{"message":["Another open merge request already exists"]}', 'conflict'],
      [
        422,
        '{"message":["Another open merge request already exists for this source branch: !3"]}',
        'conflict',
      ],
      [422, '{"message":"Branch does not exist"}', 'invalid_input'],
      [429, '{"message":"Retry later"}', 'rate_limit'],
    ];
    for (const [httpStatus, body, category] of definite) {
      const result = normalize('create_merge_request', 'failed', httpStatus, body);
      expect(result, String(httpStatus)).toMatchObject({ ok: false, errorCategory: category });
      expect(result.uncertain).toBeUndefined();
    }
    // Only an update's or a state change's 409 is a stale version; "already exists" on a 422 is not.
    for (const operation of ['update_merge_request', 'set_merge_request_state'] as const)
      expect(normalize(operation, 'failed', 409, '{"message":"409"}')).toMatchObject({
        ok: false,
        errorCategory: 'stale',
      });
    expect(
      normalize('update_merge_request', 'failed', 422, '{"message":["Title already exists"]}'),
    ).toMatchObject({ ok: false, errorCategory: 'conflict' });
    const uncertain: Array<
      ['completed' | 'failed' | 'timed_out', number | null, string, boolean, string]
    > = [
      ['timed_out', null, '', false, 'timeout'],
      ['failed', null, '', false, 'upstream'],
      ['failed', 500, '{"message":"500 Internal Server Error"}', false, 'upstream'],
      ['failed', 502, 'Bad Gateway', false, 'upstream'],
      ['failed', 201, '{"iid":', true, 'invalid_response'],
      ['completed', 201, '<html>', false, 'invalid_response'],
    ];
    for (const operation of GITLAB_WRITE_OPERATIONS)
      for (const [status, httpStatus, body, truncated, category] of uncertain) {
        const result = normalize(operation, status, httpStatus, body, truncated);
        expect(result, `${operation} ${status} ${httpStatus}`).toMatchObject({
          ok: false,
          errorCategory: category,
          uncertain: true,
        });
      }
    // A read never carries the mark.
    expect(
      normalizeGitlabOutput({
        operation: 'get_project',
        project: 'g/p',
        status: 'timed_out',
        httpStatus: null,
        output: '',
      }).uncertain,
    ).toBeUndefined();
  });
});

describe('the agent → tool runtime transport of a write', () => {
  it('resends a read once on a lost connection, never a write', async () => {
    let requests = 0;
    let drop = 0;
    const server = http.createServer((req, res) => {
      requests += 1;
      if (drop > 0) {
        drop -= 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ status: 'completed', httpStatus: 200, output: '{}', truncated: false }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const via = (validated: Parameters<typeof buildGitlabRequest>[0]) =>
      gitlabViaRuntime(
        {
          instanceId: 'ti_0000000000000001',
          teamId: 'T1',
          operation: validated.kind,
          operationArgs: validated,
          timeoutMs: 5_000,
          maxOutputBytes: 10_000,
        },
        url,
        'runtime-token',
        10_000,
      );
    try {
      drop = 1;
      expect(await via(validateGitlabOperation('get_project', { project: 'g/p' }))).toMatchObject({
        status: 'completed',
      });
      expect(requests).toBe(2);
      for (const validated of [
        validateGitlabOperation('update_merge_request', {
          project: 'g/p',
          merge_request_iid: 1,
          bot_section: SECTION,
          expected_target_branch: 'main',
        }),
        upload(),
        validateGitlabOperation('set_merge_request_state', {
          project: 4242,
          merge_request_iid: 1,
          state_event: 'close',
          task: TASK,
          expected_target_branch: 'main',
        }),
      ]) {
        const before = requests;
        drop = 1;
        await expect(via(validated)).rejects.toBeInstanceOf(RuntimeConnectionError);
        expect(requests - before).toBe(1);
      }
    } finally {
      server.close();
    }
  });

  it('takes a JSON null answer as an invalid result, not a failure before the call', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('null');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const validated = validateGitlabOperation('mark_merge_request_ready', {
        project: 4242,
        merge_request_iid: 1,
        task: TASK,
        expected_target_branch: 'main',
        expected_sha: 'a'.repeat(40),
        reviewers: [],
      });
      await expect(
        gitlabViaRuntime(
          {
            instanceId: 'ti_0000000000000001',
            teamId: 'T1',
            operation: validated.kind,
            operationArgs: validated,
            timeoutMs: 5_000,
            maxOutputBytes: 10_000,
          },
          url,
          'runtime-token',
          10_000,
        ),
      ).rejects.toThrow(RuntimeAnswerError);
    } finally {
      server.close();
    }
  });
});

describe('the operations of GitLab mentions (contract v13)', () => {
  const DISCUSSION = 'a1'.repeat(20);
  const reply = (fields: Record<string, unknown>) =>
    validateGitlabOperation('reply_to_merge_request_discussion', {
      project: 4242,
      merge_request_iid: 3,
      discussion_id: DISCUSSION,
      ...fields,
    });

  it('serves the To-Do, discussion and member reads to controller code only', () => {
    for (const name of [
      'list_todos',
      'get_merge_request_discussions',
      'get_project_member',
      'mark_todo_done',
    ])
      expect(isGitlabOperationName(name), name).toBe(false);
    expect(GITLAB_READ_OPERATIONS).not.toContain('get_merge_request_discussions');
    expect(GITLAB_CONTROLLER_OPERATIONS).toContain('get_merge_request_discussions');
    // No model tool: the catalog registers no GitLab discussions tool.
    const names = modelCatalog().map((tool) => tool.name);
    expect(names).toContain('get_merge_request_notes');
    expect(names.filter((name) => name.includes('discussions'))).toEqual([]);
    expect(GITLAB_WRITE_OPERATIONS).toEqual(
      expect.arrayContaining(['mark_todo_done', 'reply_to_merge_request_discussion']),
    );
    expect(isGitlabOperationName('reply_to_merge_request_discussion')).toBe(false);
  });

  it('builds the requests', () => {
    expect(
      buildGitlabRequest(validateGitlabOperation('list_todos', { action: 'mentioned' })),
    ).toMatchObject({
      method: 'GET',
      endpoint: 'todos?action=mentioned&type=MergeRequest&state=pending&page=1&per_page=20',
    });
    expect(
      buildGitlabRequest(
        validateGitlabOperation('list_todos', {
          action: 'directly_addressed',
          page: 2,
          per_page: 50,
        }),
      ).endpoint,
    ).toBe('todos?action=directly_addressed&type=MergeRequest&state=pending&page=2&per_page=50');
    expect(
      buildGitlabRequest(validateGitlabOperation('mark_todo_done', { todo_id: 17 })),
    ).toMatchObject({ method: 'POST', endpoint: 'todos/17/mark_as_done' });
    expect(
      buildGitlabRequest(
        validateGitlabOperation('get_project_member', { project: 4242, user_id: 9 }),
      ),
    ).toMatchObject({ method: 'GET', endpoint: 'projects/4242/members/all/9' });
    expect(
      buildGitlabRequest(
        validateGitlabOperation('get_merge_request_discussions', {
          project: 'group/app',
          merge_request_iid: 3,
          per_page: 100,
        }),
      ),
    ).toMatchObject({
      method: 'GET',
      endpoint: 'projects/group%2Fapp/merge_requests/3/discussions?page=1&per_page=100',
    });
    expect(buildGitlabRequest(reply({ refusal: 'scope' }))).toMatchObject({
      method: 'POST',
      endpoint: `projects/4242/merge_requests/3/discussions/${DISCUSSION}/notes`,
      body: { kind: 'json', value: { body: MENTION_REFUSALS.scope } },
    });
  });

  it("sends a run's reply only with the runtime's check of the merge request", () => {
    expect(() => buildGitlabRequest(reply({ body: 'Done.' }))).toThrow(/was not checked/);
    expect(buildGitlabRequest(reply({ body: 'Done.' }), { reply: true })).toMatchObject({
      body: { kind: 'json', value: { body: 'Done.' } },
    });
  });

  it('names no one at the write boundary, also in an argument built past validation', () => {
    const validated = reply({ body: 'x' });
    const forged = {
      ...validated,
      body: 'Done `@dev` for **x**@all &#64;lead',
    } as typeof validated;
    expect(buildGitlabRequest(forged, { reply: true })).toMatchObject({
      body: {
        kind: 'json',
        value: { body: 'Done `@\u2060dev` for **x**@\u2060all &#64;\u2060lead' },
      },
    });
  });

  it.each<[string, string, Record<string, unknown>, RegExp]>([
    ['another To-Do action', 'list_todos', { action: 'assigned' }, /action must be one of/],
    ['a To-Do type', 'list_todos', { action: 'mentioned', type: 'Issue' }, /unknown argument/],
    ['a project path', 'get_project_member', { project: 'group/app', user_id: 9 }, /numeric/],
    ['no user', 'get_project_member', { project: 4242 }, /user_id/],
    ['no To-Do', 'mark_todo_done', {}, /todo_id/],
  ])('refuses %s', (_label, operation, args, pattern) => {
    expect(() => validateGitlabOperation(operation, args)).toThrow(pattern);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a project path', { project: 'group/app', body: 'x' }, /numeric/],
    ['a short discussion ID', { discussion_id: 'abc', body: 'x' }, /discussion ID/],
    ['an empty body', { body: '  ' }, /non-empty/],
    ['a long body', { body: 'x'.repeat(MAX_REPLY_BODY + 1) }, /at most/],
    ['a quick action', { body: 'Done.\n  /merge' }, /starts with a slash/],
    ['a control character', { body: 'a\u0007b' }, /control characters/],
    ['an unknown refusal', { refusal: 'other' }, /refusal must be one of/],
    ['a refusal with a body', { refusal: 'scope', body: 'x' }, /unknown argument "refusal"/],
  ])('refuses a reply with %s', (_label, fields, pattern) => {
    expect(() => reply(fields)).toThrow(pattern);
  });

  it('normalizes the answers to the fields the mention pass reads', () => {
    const one = (
      operation: 'list_todos' | 'get_project_member' | 'get_merge_request_discussions',
      output: unknown,
    ) =>
      normalizeGitlabOutput({
        operation,
        project: '4242',
        status: 'completed',
        httpStatus: 200,
        output: JSON.stringify(output),
      });
    expect(
      one('list_todos', [
        {
          id: 17,
          action_name: 'mentioned',
          target_type: 'MergeRequest',
          target_url: 'https://gitlab.example.com/group/app/-/merge_requests/3#note_99',
          state: 'pending',
          body: 'hidden',
          author: { id: 9, username: 'dev', name: 'Dev', avatar_url: 'https://x' },
          project: { id: 4242, name: 'app' },
          target: { id: 1, iid: 3, project_id: 4242, title: 'T', description: 'D' },
        },
      ]).data,
    ).toEqual([
      {
        id: 17,
        action_name: 'mentioned',
        target_type: 'MergeRequest',
        target_url: 'https://gitlab.example.com/group/app/-/merge_requests/3#note_99',
        state: 'pending',
        author: { id: 9, username: 'dev' },
        project: { id: 4242 },
        target: { id: 1, iid: 3, project_id: 4242 },
      },
    ]);
    expect(
      one('get_project_member', { id: 9, username: 'dev', access_level: 30, email: 'x' }).data,
    ).toEqual({ id: 9, username: 'dev', access_level: 30 });
    // GitLab EE's membership state survives beside the account's state.
    expect(
      one('get_project_member', {
        id: 9,
        username: 'dev',
        access_level: 30,
        state: 'active',
        membership_state: 'awaiting',
      }).data,
    ).toEqual({
      id: 9,
      username: 'dev',
      access_level: 30,
      state: 'active',
      membership_state: 'awaiting',
    });
    const discussion = one('get_merge_request_discussions', [
      {
        id: DISCUSSION,
        individual_note: false,
        notes: [
          {
            id: 99,
            body: '@bot rename it',
            system: false,
            internal: true,
            confidential: true,
            resolvable: true,
            resolved: false,
            created_at: '2026-12-09T10:00:00.000Z',
            updated_at: '2026-12-09T10:05:00.000Z',
            author: { id: 9, username: 'dev' },
            position: { new_path: 'src/a.ts', new_line: 4, old_path: 'src/a.ts', old_line: null },
          },
        ],
      },
    ]).data as Array<{ id: string; notes: Array<Record<string, unknown>> }>;
    expect(discussion[0]!.id).toBe(DISCUSSION);
    // An untrusted read is bounded (no model reads discussions); the mention
    // pass's trusted read keeps every note and row, so a comment it misses is
    // really not there.
    const crowded = Array.from({ length: 100 }, (_, d) => ({
      id: d.toString(16).padStart(40, '0'),
      notes: Array.from({ length: d === 99 ? 150 : 1 }, (_, n) => ({
        id: d * 1000 + n + 1,
        body: 'y'.repeat(2000),
        system: false,
        author: { id: 9, username: 'dev' },
      })),
    }));
    const read = (trusted: boolean) =>
      normalizeGitlabOutput({
        operation: 'get_merge_request_discussions',
        project: '4242',
        status: 'completed',
        httpStatus: 200,
        output: JSON.stringify(crowded),
        page: 1,
        per_page: 100,
        ...(trusted ? { trusted: true } : {}),
      });
    const model = read(false);
    expect(model.truncated).toBe(true);
    expect((model.data as unknown[]).length).toBeLessThan(100);
    const trusted = read(true);
    expect(trusted.truncated).toBe(false);
    const rows = trusted.data as Array<{ notes: unknown[]; notes_truncated?: true }>;
    expect(rows).toHaveLength(100);
    expect(rows[99]!.notes).toHaveLength(150);
    expect(rows.some((row) => row.notes_truncated)).toBe(false);
    // A long note (a pasted CI log with a mention at its end) stays whole in
    // the trusted read; the model's read cuts it.
    const long = `${'log line\n'.repeat(3000)}@bot fix it`;
    const longNote = (trusted: boolean) =>
      (
        normalizeGitlabOutput({
          operation: 'get_merge_request_discussions',
          project: '4242',
          status: 'completed',
          httpStatus: 200,
          output: JSON.stringify([
            {
              id: DISCUSSION,
              notes: [{ id: 1, body: long, system: false, author: { id: 9, username: 'dev' } }],
            },
          ]),
          page: 1,
          per_page: 20,
          ...(trusted ? { trusted: true } : {}),
        }).data as Array<{ notes: Array<{ body: string; body_truncated?: true }> }>
      )[0]!.notes[0]!;
    expect(longNote(true)).toEqual(expect.objectContaining({ body: long }));
    expect(longNote(true).body_truncated).toBeUndefined();
    expect(longNote(false).body_truncated).toBe(true);
    expect(longNote(false).body).not.toContain('@bot fix it');
    expect(discussion[0]!.notes[0]).toMatchObject({
      id: 99,
      body: '@bot rename it',
      system: false,
      internal: true,
      confidential: true,
      resolvable: true,
      resolved: false,
      created_at: '2026-12-09T10:00:00.000Z',
      updated_at: '2026-12-09T10:05:00.000Z',
      author: { id: 9, username: 'dev' },
      position: { new_path: 'src/a.ts', new_line: 4 },
    });
  });
});
