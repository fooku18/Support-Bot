import { verifyReviewedInventoryUpgrade } from './helpers/mcp-upgrade.js';
import { verifyMcpLimits } from './helpers/mcp-limits.js';
import { verifyMcpRelations } from './helpers/mcp-relations.js';
import pg from 'pg';
import { expect, it } from 'vitest';
import { loadAnalytics } from '../src/analytics.js';
import { ChannelCommands } from '../src/channel-commands.js';
import { provisionSettingsDatabase, SettingsDatabase } from '../src/database.js';
import { baselineSchema, SETTINGS_MIGRATIONS } from '../src/migrations.js';
import { AdminStore } from '../src/store.js';
import {
  analyticsFilter,
  expectedAnalytics,
  seedAnalytics,
  TEAM,
  TESTING,
} from './helpers/analytics-fixture.js';

const ownerUrl = process.env.ADMIN_TEST_POSTGRES_OWNER_URL;
const runtimeUrl = process.env.ADMIN_TEST_POSTGRES_RUNTIME_URL;
const key = Buffer.alloc(32, 7);
const migrationIds = SETTINGS_MIGRATIONS.map((migration) => migration.name);
const runtimeGrants = `
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO settings_test_runtime;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO settings_test_runtime;
`;
const shapeQuery = `
  SELECT table_name, column_name, data_type, is_nullable, column_default, is_identity
  FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`;
const indexQuery =
  "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1";
let freshShape: unknown;

function fixtureUrl(value: string | undefined): string {
  if (!value || !/^\/support_agent_settings_test$/.test(new URL(value).pathname)) {
    throw new Error(
      'Both PostgreSQL fixture URLs must name the disposable support_agent_settings_test database',
    );
  }
  return value;
}

it.skipIf(ownerUrl === undefined && runtimeUrl === undefined)(
  'provisions once, commits settings and receipts atomically and reopens encrypted state',
  async () => {
    const owner = new pg.Client({ connectionString: fixtureUrl(ownerUrl) });
    const runtime = new pg.Client({ connectionString: fixtureUrl(runtimeUrl) });
    const config = { connectionString: fixtureUrl(runtimeUrl) };
    const stores: AdminStore[] = [];
    const open = async (options: { schemaWaitMs?: number } = {}) => {
      const store = await AdminStore.open(config, key, options);
      stores.push(store);
      return store;
    };
    try {
      await owner.connect();
      await runtime.connect();
      expect(
        (await owner.query("SELECT to_regclass('config_versions') AS existing")).rows[0]?.existing,
      ).toBeNull();
      await expect(open({ schemaWaitMs: 0 })).rejects.toThrow(
        'Run provision-postgres and grant the settings runtime access',
      );
      expect(await provisionSettingsDatabase(fixtureUrl(ownerUrl))).toEqual(migrationIds);
      expect(await provisionSettingsDatabase(fixtureUrl(ownerUrl))).toEqual([]);
      await owner.query(runtimeGrants);
      freshShape = [(await owner.query(shapeQuery)).rows, (await owner.query(indexQuery)).rows];
      await expect(runtime.query('CREATE TABLE must_be_denied (id int)')).rejects.toMatchObject({
        code: '42501',
      });
      const [store, peer] = await Promise.all([open(), open()]);
      expect((await store.listAudit(10)).map((row) => row.action)).toEqual(['config.initialize']);

      const actor = 'fixture';
      const teamId = 'T1';
      const channelId = 'C1';
      const installation = {
        teamId,
        teamName: 'Test workspace',
        botUserId: 'UBOT',
        botId: 'B1',
        botToken: 'xoxb-settings-fixture',
        scopes: '',
      };
      await Promise.all([
        store.saveInstallation(actor, installation),
        peer.saveInstallation(actor, installation),
      ]);
      expect(
        (
          await owner.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'installations' AND column_name IN ('status', 'last_seen_at')",
          )
        ).rows,
      ).toEqual([]);
      await store.setChannel(actor, {
        teamId,
        channelId,
        name: 'test',
        isPrivate: false,
        botMember: true,
        enabled: true,
      });
      const initial = (await store.currentDocument())!;
      const versions = await Promise.all([
        store.setWorkspaceModel(actor, teamId, 'opus', ['opus']),
        peer.setWorkspacePrompt(actor, teamId, 'A retained workspace setting'),
      ]);
      expect(versions.map(({ version }) => version).sort()).toEqual([
        initial.version + 1,
        initial.version + 2,
      ]);

      const configure = new ChannelCommands(store, () => ['opus']);
      const command = {
        teamId,
        channelId,
        userId: 'U1',
        messageTs: (Date.now() / 1000).toFixed(6),
        eventId: 'Ev1',
        text: '<@UBOT> !memory remember retained memory',
      };
      const before = await store.currentDocument();
      const audit = await store.listAudit(100);
      const notices: string[][] = [];
      store.onCommitted = (topics) => notices.push(topics);
      await expect(
        store.transaction(async () => {
          await store.setWorkspacePrompt(actor, teamId, 'rolled back');
          await configure.execute(command);
          throw new Error('forced rollback');
        }),
      ).rejects.toThrow('forced rollback');
      expect(await peer.currentDocument()).toEqual(before);
      expect(await peer.listAudit(100)).toEqual(audit);
      expect(notices).toEqual([]);
      expect((await configure.snapshot(teamId, channelId)).entries).toEqual([]);
      const replay = new ChannelCommands(peer, () => ['opus']);
      const [receipt, duplicate] = await Promise.all([
        configure.execute(command),
        replay.execute(command),
      ]);
      expect(duplicate).toEqual(receipt);
      expect((await replay.snapshot(teamId, channelId)).entries).toMatchObject([
        { id: 1, text: 'retained memory' },
      ]);
      const list = {
        ...command,
        messageTs: (Number(command.messageTs) + 1).toFixed(6),
        eventId: 'Ev2',
        text: '<@UBOT> !memory list',
      };
      await expect(
        store.transaction(async () => {
          await configure.execute(list);
          throw new Error('roll back receipt table');
        }),
      ).rejects.toThrow('roll back receipt table');
      const person = { table_json: JSON.stringify({ actor: 'U1' }) };
      expect(await peer.all('SELECT table_json FROM channel_command_receipt_tables')).toEqual([
        person,
      ]);
      const listing = await configure.execute(list);
      const presentation = await peer.get(
        'SELECT table_json FROM channel_command_receipt_tables WHERE receipt_id = ?',
        `${listing.id}:0`,
      );
      expect(JSON.parse(String(presentation?.table_json))).toMatchObject({
        rows: [['#1', 'retained memory', expect.any(String), 'U1']],
      });
      // Written feedback: two processes submitting the same form store one report.
      const feedback = await configure.execute({
        ...command,
        messageTs: (Number(command.messageTs) + 2).toFixed(6),
        threadTs: command.messageTs,
        eventId: 'Ev3',
        text: '<@UBOT> !feedback slow answers',
      });
      expect(feedback.kind).toBe('feedback');
      expect(await replay.feedbackOpen(feedback.grant!, teamId, channelId, 'U1')).toEqual({
        grant: feedback.grant,
        draft: 'slow answers',
      });
      const submits = await Promise.allSettled(
        [configure, replay].map((commands) =>
          commands.feedbackReport(
            feedback.grant!,
            teamId,
            'U1',
            'once\r\nmore',
            Date.now() + 60_000,
          ),
        ),
      );
      expect(submits.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const reports = await peer.feedbackReports();
      expect(reports.map((r) => [r.text, r.threadTs, r.channelName])).toEqual([
        ['once\nmore', command.messageTs, 'test'],
      ]);
      await expect(
        peer.run(
          "INSERT INTO feedback_reports(id,team_id,channel_id,user_id,body,created_at) VALUES ('x',?,?,'U1','',1)",
          teamId,
          channelId,
        ),
      ).rejects.toThrow();
      expect(await peer.deleteFeedbackReport(actor, reports[0]!.id)).toBe(true);
      expect(await store.feedbackReports()).toEqual([]);
      const [rememberReceipt, listReceipt] = await Promise.all([
        configure.claimReceipt(),
        replay.claimReceipt(),
      ]);
      expect(new Set([rememberReceipt?.id, listReceipt?.id])).toEqual(
        new Set([`${receipt.id}:0`, `${listing.id}:0`]),
      );
      const listingReceipt = [rememberReceipt, listReceipt].find(
        (claimed) => claimed?.id === `${listing.id}:0`,
      );
      expect(listingReceipt?.table?.rows[0]?.slice(0, 2)).toEqual(['#1', 'retained memory']);
      expect(listingReceipt).toBeDefined();
      await configure.reportReceipt(
        listingReceipt!.id,
        listingReceipt!.lease,
        'delivered',
        '1716234567.111111',
      );
      expect(await store.all('SELECT table_json FROM channel_command_receipt_tables')).toEqual([
        person,
      ]);
      const remembered = [rememberReceipt, listReceipt].find(
        (claimed) => claimed?.id === `${receipt.id}:0`,
      )!;
      expect(remembered).toMatchObject({
        actor: 'U1',
        body: 'saved note #1 (revision 1).\nretained memory',
      });
      await configure.reportReceipt(
        remembered.id,
        remembered.lease,
        'delivered',
        '1716234567.111112',
      );
      expect(await store.all('SELECT table_json FROM channel_command_receipt_tables')).toEqual([]);

      const { instance } = await store.createToolInstance(actor, teamId, {
        kind: 'gitlab',
        label: 'Fixture GitLab',
        host: 'gitlab.example.test',
        credential: 'glpat-fixture-original',
      });
      await store.assignTool(actor, teamId, channelId, instance.kind, instance.id);
      await peer.recordToolStatus('fixture-runtime', [
        { instanceId: instance.id, state: 'ready', credentialVersion: 1 },
      ]);
      await store.updateToolInstance(actor, instance.id, { credential: 'glpat-fixture-rotated' });
      await peer.recordToolStatus('fixture-runtime', [
        { instanceId: instance.id, state: 'ready', credentialVersion: 1 },
      ]);
      expect(await store.toolStatus(instance.id)).toBeNull();
      await peer.recordToolStatus('fixture-runtime', [
        { instanceId: instance.id, state: 'ready', credentialVersion: 2 },
      ]);
      expect((await store.toolStatus(instance.id))?.state).toBe('ready');
      expect(
        (
          await runtime.query('SELECT credential_enc FROM tool_instances WHERE id = $1', [
            instance.id,
          ])
        ).rows[0]?.credential_enc,
      ).toMatch(/^v1:/);

      const { skill } = await store.skills.create(actor, teamId, {
        slug: 'pg-triage',
        description: 'PostgreSQL triage checklist',
        instructions: 'Check metrics before replying.',
      });
      const skillView = await peer.skills.assignmentView(teamId, channelId);
      const assignedSkills = await store.skills.assign(
        actor,
        teamId,
        channelId,
        [skill.id],
        skillView.fingerprint,
      );
      expect(assignedSkills.changed).toBe(true);
      expect(assignedSkills.document.skills.map((s) => s.slug)).toEqual(['pg-triage']);
      const updatedSkill = await peer.skills.update(actor, teamId, skill.id, {
        instructions: 'Check metrics and logs before replying.',
        expectedRevision: skill.revision,
      });
      expect(updatedSkill.skill.revision).toBe(2);
      await store.skills.remove(actor, teamId, skill.id, updatedSkill.skill.revision);
      expect((await peer.currentDocument())!.skills).toEqual([]);
      const { skill: owned } = await store.skills.create(actor, teamId, {
        slug: 'pg-channel-triage',
        description: 'Channel triage checklist',
        instructions: 'Check the channel runbook.',
        channelId,
      });
      expect(await peer.skills.listChannelMappings(teamId)).toEqual([
        { teamId, channelId, skillId: owned.id },
      ]);
      expect((await peer.currentDocument())!.skills.map((s) => s.slug)).toEqual([
        'pg-channel-triage',
      ]);
      await store.skills.remove(actor, teamId, owned.id, owned.revision);

      await store.createAdmin(actor, 'operator', 'synthetic-hash');
      const admin = (await store.adminByName('operator'))!;
      const [failed, concurrentFailure] = await Promise.all([
        store.recordLoginFailure(admin.name),
        peer.recordLoginFailure(admin.name),
      ]);
      expect(failed).not.toBe(concurrentFailure);
      await store.clearLoginFailure(failed);
      expect(await peer.recentLoginFailures(admin.name, Date.now() - 60_000)).toBe(1);
      await store.createSession('fixture-session', admin.id, 'csrf', Date.now() + 60_000);
      await peer.setAdminDisabled(actor, admin.id, true);
      expect(await store.session('fixture-session')).toBeNull();
      const [member, again] = await Promise.all([
        store.ssoAccount('member@example.com'),
        peer.ssoAccount('member@example.com'),
      ]);
      expect(again.id).toBe(member.id);
      await peer.setAdminRole(actor, member.id, true);
      expect((await store.adminById(member.id))!.admin).toBe(true);
      await store.saveOauthState('fixture-state', Date.now() + 60_000);
      const consumed = await Promise.all([
        store.consumeOauthState('fixture-state'),
        peer.consumeOauthState('fixture-state'),
      ]);
      expect(consumed.filter(Boolean)).toHaveLength(1);

      const completedAt = Date.UTC(2026, 9, 15);
      const batch = {
        requests: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            instance: 'fixture',
            completedAt,
            teamId,
            channelId,
            rootTs: command.messageTs,
            runId: 'fixture-run',
            runSeq: 1,
            attempt: 1,
            mode: 'answer' as const,
            requesterUserId: 'U1',
            model: 'opus',
            route: 'anthropic' as const,
            connection: 'anthropic',
            status: 200,
            durationMs: 300,
            outcome: 'completed' as const,
            inputTokens: 10,
            outputTokens: 5,
          },
        ],
        steps: [
          {
            id: '00000000-0000-4000-8000-000000000002',
            instance: 'fixture',
            completedAt,
            teamId,
            channelId,
            requesterUserId: 'U1',
            runId: 'fixture-run',
            mode: 'answer' as const,
            route: 'anthropic' as const,
            model: 'opus',
            connection: 'anthropic',
            estimateUsd: 0.012,
          },
        ],
      };
      expect(await store.recordCostRows(batch)).toEqual({ requests: 1 });
      expect(await peer.recordCostRows(batch)).toEqual({ requests: 0 });
      const range = { from: '2026-10-15', to: '2026-10-15' };
      expect(await peer.costSums(range, 'day')).toMatchObject([
        { requests: 1, completedRequests: 1, steps: 1, pricedSteps: 1, stepUsd: 0.012 },
      ]);
      expect(await peer.costSums(range, 'route')).toMatchObject([
        { key: { route: 'anthropic', connection: 'anthropic' }, requests: 1, steps: 1 },
      ]);

      await seedAnalytics(store);
      expect(await loadAnalytics(peer, analyticsFilter())).toEqual(expectedAnalytics());
      expect((await loadAnalytics(peer, analyticsFilter({ includeTests: true }))).totals).toEqual({
        runs: 7,
        threads: 5,
        runsInThreads: 6,
        requesters: 4,
        calls: 10,
        notCompleted: 2,
        outputTokens: 85,
        cost: { steps: 8, pricedSteps: 7, usd: 4.625 },
      });
      const testChannel = { teamId: TEAM, channelId: TESTING };
      expect(
        (await loadAnalytics(peer, analyticsFilter({ channel: testChannel }))).channels,
      ).toMatchObject([{ ...testChannel, isTest: true, runs: 1, cost: { usd: 2 } }]);

      // Budgets: PostgreSQL sums 0.1 + 0.19 to the same microdollars as SQLite.
      // Each case has a month to itself, so only its own steps count.
      const budgetStep = (index: number, completedAt: number, estimateUsd: number) => ({
        ...batch.steps[0]!,
        id: `00000000-0000-4000-8000-00000000010${index}`,
        completedAt,
        runId: `budget-run-${index}`,
        estimateUsd,
      });
      const exact = Date.UTC(2027, 2, 20);
      const below = Date.UTC(2027, 3, 20);
      await store.recordCostRows({
        requests: [],
        steps: [
          budgetStep(0, exact, 0.1),
          budgetStep(1, exact, 0.19),
          budgetStep(2, below, 1.149999),
        ],
      });
      const versionBefore = (await peer.currentDocument())?.version;
      await store.setBudget(actor, teamId, channelId, 29);
      await peer.setBudget(actor, teamId, null, 100_000);
      expect(await peer.budgetStatus(teamId, channelId, exact)).toMatchObject({
        month: '2027-03',
        channel: { limitCents: 29, spentMicros: 290_000, steps: 2, pricedSteps: 2 },
        workspace: { limitCents: 100_000, spentMicros: 290_000 },
        exhausted: 'channel',
      });
      expect(await peer.budgetRows(exact)).toMatchObject([
        { teamId, channelId: null, limitCents: 100_000, spentMicros: 290_000, exhausted: false },
        { teamId, channelId, limitCents: 29, spentMicros: 290_000, exhausted: true },
      ]);
      expect(await peer.budgetView(teamId, null, exact)).toMatchObject({
        limitCents: 100_000,
        spentMicros: 290_000,
        exhausted: false,
      });
      expect(await peer.budgetView(teamId, channelId, exact)).toMatchObject({
        limitCents: 29,
        spentMicros: 290_000,
        exhausted: true,
      });
      await peer.setBudget(actor, teamId, channelId, 115);
      expect(await store.budgetStatus(teamId, channelId, below)).toMatchObject({
        channel: { spentMicros: 1_149_999 },
        exhausted: null,
      });
      await peer.setBudget(actor, teamId, channelId, 30);
      expect((await store.budgetStatus(teamId, channelId, exact)).exhausted).toBeNull();
      expect((await peer.currentDocument())?.version).toBe(versionBefore);
      await store.setBudget(actor, teamId, channelId, null);
      await store.setBudget(actor, teamId, null, null);
      expect(await peer.budgetRows(exact)).toEqual([]);

      await verifyMcpRelations(store);
      await verifyMcpLimits(store, peer);
      const finalDocument = await store.currentDocument();
      expect(JSON.stringify(finalDocument)).not.toContain('glpat-fixture');
      const reopened = await open();
      expect(await reopened.currentDocument()).toEqual(finalDocument);
      expect(await reopened.botToken(teamId)).toBe(installation.botToken);
      expect(await reopened.toolSecret(instance.id)).toEqual({
        credential: 'glpat-fixture-rotated',
        credentialVersion: 2,
      });
    } finally {
      await Promise.all([...stores.map((store) => store.close()), owner.end(), runtime.end()]);
    }
  },
  20_000,
);

it.skipIf(ownerUrl === undefined && runtimeUrl === undefined)(
  'waits for the owner to migrate a store provisioned before migrations',
  async () => {
    expect(freshShape).toBeDefined();
    const owner = new pg.Client({ connectionString: fixtureUrl(ownerUrl) });
    let store: AdminStore | undefined;
    try {
      await owner.connect();
      await owner.query(
        'DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO settings_test_runtime',
      );
      await owner.query(baselineSchema('postgres'));
      await owner.query(`
        CREATE TABLE run_limits (id BIGINT PRIMARY KEY, limits_json TEXT NOT NULL, updated_at BIGINT NOT NULL);
        INSERT INTO tool_instances (id, team_id, kind, label, settings_json, status, created_at, updated_at)
          VALUES ('ti_files', 'T1', 'files', 'Task files', '{}', 'enabled', 1, 1);
        INSERT INTO installations (team_id, status, trusted_bot_sender_json, updated_at)
          VALUES ('T1', 'whitelisted', '{"botId":"BA","userId":"UA","channelId":"C1"}', 1);
        ${runtimeGrants}`);
      const waiting = AdminStore.open({ connectionString: fixtureUrl(runtimeUrl) }, key, {
        schemaWaitMs: 15_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(await provisionSettingsDatabase(fixtureUrl(ownerUrl))).toEqual(migrationIds);
      await owner.query(runtimeGrants);
      store = await waiting;
      expect(await store.listToolInstances('T1')).toEqual([]);
      expect((await store.listAudit(10)).map((row) => row.action)).toContain('tool.kind.remove');
      expect((await store.installation('T1'))?.trustedBotSenders).toEqual([
        { botId: 'BA', channelIds: ['C1'] },
      ]);
      expect([(await owner.query(shapeQuery)).rows, (await owner.query(indexQuery)).rows]).toEqual(
        freshShape,
      );
      const migrationDb = new SettingsDatabase({ connectionString: fixtureUrl(ownerUrl) });
      try {
        await verifyReviewedInventoryUpgrade(migrationDb);
      } finally {
        await migrationDb.close();
      }
    } finally {
      await store?.close();
      await owner.end();
    }
  },
  30_000,
);
