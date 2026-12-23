package legacy_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/internal/db"
	"lumi/internal/settings/legacy"
	"lumi/internal/spec"
)

func TestTheOldStoreStaysAsItIs(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-1")
	b := newBench(t, sqlite)
	folder := filepath.Dir(b.from.File)
	before := unpacked(t)
	b.must(os.Chmod(folder, 0o555))
	b.says(b.run(), "13 connections")
	b.must(os.Chmod(folder, 0o755))
	after, err := os.ReadFile(b.from.File)
	b.must(err)
	if sha256.Sum256(after) != sha256.Sum256(before) {
		b.Error("the import changed the old file")
	}
	files, err := os.ReadDir(folder)
	b.must(err)
	if len(files) != 1 {
		b.Errorf("the import left files next to the old one, where another user could not write them: %v", files)
	}
}

func TestOneStateOfAStoreInUse(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-1")
	both(t, func(b *bench) {
		b.change("update tool_instances set label = 'Fresh' where label = 'Main GitLab'")
		report, err := b.try(meanwhile(func() {
			b.change("update tool_instances set label = 'Late' where label = 'Fresh'", "delete from admin_users")
		}))
		b.must(err)
		b.says(report, "4 accounts")
		b.same("the label", b.rows("select label from connections where kind = 'gitlab'"), "Fresh")
		b.same("the old label", b.value("select label from tool_instances where label in ('Fresh', 'Late')"), "Late")
	})
}

func TestAFileThatChangesUnderTheImport(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-1")
	b := newBench(t, sqlite)
	b.says(b.refused(meanwhile(func() { b.change("delete from admin_users") })), "was changed during the import; run it again")
	b.says(b.run(), "13 connections")
}

func TestAFileWithChangesNextToIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-1")
	b := newBench(t, sqlite)
	b.change("pragma journal_mode = wal", "pragma wal_autocheckpoint = 0", "update tool_instances set label = 'Fresh' where label = 'Main GitLab'")
	stopped, link := filepath.Join(t.TempDir(), "admin.db"), filepath.Join(t.TempDir(), "link.db")
	before := map[string][]byte{}
	for _, end := range []string{"", "-wal"} {
		raw, err := os.ReadFile(b.from.File + end)
		b.must(err)
		b.must(os.WriteFile(stopped+end, raw, 0o600))
		before[stopped+end] = raw
	}
	b.must(os.Symlink(stopped, link))
	report, err := b.try(func(i *legacy.Import) { i.From.File = link })
	b.must(err)
	b.says(report, "13 connections")
	b.same("the label", b.rows("select label from connections where kind = 'gitlab'"), "Fresh")
	for file, was := range before {
		now, err := os.ReadFile(file)
		b.must(err)
		if !bytes.Equal(now, was) {
			b.Errorf("the import changed %s", file)
		}
	}
}

func TestARoleThatOnlyReads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-26")
	b := newBench(t, postgres)
	role := "reader_" + strings.ToLower(rand.Text())
	b.change("create role "+role+" login password 'synthetic'", "grant usage on schema public to "+role, "grant select on all tables in schema public to "+role)
	defer b.change("drop owned by "+role, "drop role "+role)
	address, err := url.Parse(b.from.DatabaseURL)
	b.must(err)
	address.User = url.UserPassword(role, "synthetic")
	b.from.DatabaseURL = address.String()

	b.change("revoke select on cost_runs from " + role)
	b.says(b.refused(), "the rest of the old store cannot be counted", "permission denied for table cost_runs")
	b.change("grant select on cost_runs to " + role)
	b.says(b.run(), "13 connections", "4 skills")
}

func TestADryRun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-2")
	both(t, func(b *bench) {
		before := b.contents()
		tried, err := b.try(dry)
		b.must(err)
		b.same("the database after a dry run", b.contents(), before)
		b.says(tried, "This was a dry run: nothing was changed.")
		done := b.run()
		b.says(done, "The import is complete.")
		b.same("the report of the dry run", tried[:strings.LastIndex(tried, "\n")], done[:strings.LastIndex(done, "\n")])
		if b.contents() == before {
			b.Error("the import after it brought nothing")
		}
	})
}

func TestTheReport(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-3", "IMP-15", "IMP-19")
	want, err := os.ReadFile("testdata/report.txt")
	if err != nil {
		t.Fatal(err)
	}
	both(t, func(b *bench) {
		first, rest, _ := strings.Cut(b.run(), "\n")
		b.says(first, "Settings of the TypeScript version (")
		b.same("the report", strings.TrimSpace(rest), strings.TrimSpace(strings.ReplaceAll(string(want), "\r\n", "\n")))
	})
}

var secrets = []string{
	"synthetic-bot-token-of-example", "synthetic-bot-token-of-second", "synthetic-gitlab-token", "synthetic-jira-token", "synthetic-confluence-token",
	"synthetic-datadog-token", "synthetic-cloudflare-token", "synthetic-optimizely-token", "synthetic-old-gitlab-token", "synthetic-mcp-bearer", "synthetic-client-secret",
}

func TestNoSecretIsShown(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-3")
	both(t, func(b *bench) {
		b.change(
			"update tool_instances set label = 'synthetic-gitlab-token', kind = 'runbooks' where kind = 'webSearch'",
			"update tool_instances set label = 'synthetic-old-gitlab-token' where label = 'Old GitLab'",
			"update mcp_servers set label = 'synthetic-client-secret', endpoint = 'https://mcp.internal/docs' where slug = 'docs'",
			"update channel_schedules set name = 'synthetic-jira-token' where cron = '@daily'",
			"update channels set name = 'synthetic-datadog-token' where channel_id = '"+alerts+"'",
			"update coding_model_assignments set model_key = 'glpat-"+strings.Repeat("a1", 10)+"' where model_key = 'retired'",
			"update audit set detail_json = '{\"text\":\"synthetic-cloudflare-token\",\"password\":\"synthetic-words-of-somebody\"}' where action = 'workspace.prompt'",
		)
		report := b.run()
		b.hides(report, append(secrets, "glpat-", "scrypt$", b.value("select secret_hash from channel_webhooks where name = 'Build'"), b.value("select min(hash) from api_tokens"))...)
		b.says(report, "The connection \"")
		b.hides(b.rows("select actor || action || target || detail::text from audit"), append(secrets, "glpat-", "synthetic-words-of-somebody")...)
	})
}

func TestWholeOrNotAtAll(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-4")
	both(t, func(b *bench) {
		b.change("update agent_step_estimates set day = 'damaged' where day = '2026-12-02'")
		b.says(b.refused(), "nothing was imported, the model requests cannot be taken over: the cost of the run 00000000-0000-4000-8000-000000000002: ")
		b.change("update agent_step_estimates set day = '2026-12-02' where day = 'damaged'")

		ctx, cut := context.WithCancel(t.Context())
		b.ctx = ctx
		if refused := b.refused(meanwhile(cut)); !strings.Contains(refused, "cancel") {
			b.Errorf("the import that was cut off: %s", refused)
		}
		b.ctx = t.Context()
		b.says(b.run(), "The import is complete.")
	})
}

func TestASecondRun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-5")
	both(t, func(b *bench) {
		b.run()
		_, err := b.db.Exec(b.Context(), "update audit set at = '2026-12-20 09:30:00Z' where action = 'settings.import'")
		b.must(err)
		b.change("update installations set team_name = 'Renamed'")
		before := b.contents()
		leader, err := b.db.Lead(b.Context(), func() {})
		b.must(err)
		defer leader.Release()
		for what, edit := range map[string]func(*legacy.Import){
			"the same": func(*legacy.Import) {}, "a dry run": dry, "the old store is gone": func(i *legacy.Import) { i.From = legacy.Source{} },
		} {
			report, err := b.try(edit)
			b.must(err)
			b.same(what, report, "The settings were imported on 20 December 2026 at 09:30 UTC. Nothing was changed.")
		}
		b.same("the database after them", b.contents(), before)
	})
}

func TestADatabaseThatIsNotEmpty(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-20")
	b := newBench(t, sqlite)
	leader, err := b.db.Lead(b.Context(), func() {})
	b.must(err)
	b.says(b.refused(), "another process works with the database", "`lumi serve`")
	leader.Release()
	rig.Eventually(t, "the end of the other process", func() (free bool) {
		b.must(b.db.Tx(b.Context(), func(tx pgx.Tx) (err error) {
			free, err = db.Unused(b.Context(), tx)
			return err
		}))
		return free
	})

	_, err = b.db.Exec(b.Context(), "insert into accounts (name) values ('somebody'); insert into audit (actor, action, target) values ('terminal', 'admin.password', 'somebody')")
	b.must(err)
	b.says(b.refused(), "the database (DATABASE_URL) is not empty: there are rows in accounts, audit.", "`lumi migrate`")
	b.says(b.refused(dry), "not empty")
}

func TestVersionsOfTheOldStore(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-21")
	both(t, func(b *bench) {
		b.change("insert into schema_migrations (id, applied_at) values ('0032-something-later', 1), ('0033-more', 1)", "drop table cost_runs")
		report, err := b.try(dry)
		b.must(err)
		b.says(report, "What the later migrations 0032-something-later, 0033-more added: this version was made before them.")

		b.change("delete from schema_migrations where id = '0031-mcp-when-to-use'")
		b.says(b.refused(), "lacks the migration 0031-mcp-when-to-use", "Start the last TypeScript version (0.3.0, ", "Then import again")
		b.change("drop table schema_migrations")
		b.says(b.refused(), "lacks the migration 0001-baseline")
	})
}

func TestAWrongKey(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-22")
	both(t, func(b *bench) {
		b.from.Key = strings.Repeat("d4", 32)
		b.says(b.refused(), "ADMIN_STORE_KEY opens none of the stored credentials")
		b.change("update installations set bot_token_enc = null", "update tool_instances set credential_enc = null")
		b.says(b.refused(), "ADMIN_STORE_KEY opens none of the stored credentials")
		b.change("delete from mcp_server_credentials")
		b.says(b.run(), "The bot token of Example: the old store has none. Install the app there again.", "13 connections")
	})
}

func TestSources(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-23")
	b := newBench(t, sqlite)
	folder := t.TempDir()
	text := filepath.Join(folder, "text.db")
	b.must(os.WriteFile(text, []byte(strings.Repeat("no database ", 100)), 0o600))
	empty := filepath.Join(folder, "empty.db")
	b.must(os.WriteFile(empty, nil, 0o600))
	other := b.db.Config().ConnString()
	for want, from := range map[string]legacy.Source{
		"set ADMIN_DATABASE_URL to the database of the old settings, or ADMIN_DB": {Key: storeKey},
		"name two old stores": {Key: storeKey, File: text, DatabaseURL: other},
		"ADMIN_STORE_KEY must be the key of the TypeScript version, 64 hex digits": {File: b.from.File, Key: "a1a1"},
		"no file this process can see":                                             {Key: storeKey, File: filepath.Join(folder, "none.db")},
		"ADMIN_DB: " + folder + " is no file":                                      {Key: storeKey, File: folder},
		text + ") cannot be read":                                                  {Key: storeKey, File: text},
		empty + ") holds no settings":                                              {Key: storeKey, File: empty},
		"holds no settings of the TypeScript":                                      {Key: storeKey, DatabaseURL: other},
		"ADMIN_DATABASE_URL is not valid; expected":                                {Key: storeKey, DatabaseURL: "postgres://user:synthetic-password@host:port/name"},
	} {
		refused := b.refused(func(i *legacy.Import) { i.From = from })
		b.says(refused, want)
		b.hides(refused, "synthetic-password")
	}
}

func TestABusyDeployment(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-24")
	both(t, func(b *bench) {
		const count = "with recursive n(i) as (select 1 union all select i + 1 from n where i < "
		b.change(
			count+`20000) insert into provider_requests (id, instance, day, completed_at, received_at, team_id, channel_id, root_ts, run_id, run_seq, attempt, mode, requester_user_id, model, route, connection, status, duration_ms, outcome, input_tokens, output_tokens)
				select 'r' || i, 'synthetic', '2026-12-01', 1796083200000 + i, 1796083200000 + i, 'T0123456789', 'C0123456789', '1760000000.000200', '00000000-0000-4000-8000-' || cast(100000000000 + i / 4 as text), 0, 1, 'answer', 'U0123456789', 'claude-opus-5-6', 'anthropic', 'anthropic', 200, 1500, 'completed', 1000, 200 from n`,
			count+`20000) insert into agent_step_estimates (id, day, instance, team_id, channel_id, requester_user_id, run_id, mode, route, model, connection, estimate_usd)
				select 's' || i, '2026-12-01', 'synthetic', 'T0123456789', 'C0123456789', 'U0123456789', '00000000-0000-4000-8000-' || cast(100000000000 + i / 4 as text), 'answer', 'anthropic', 'claude-opus-5-6', 'anthropic', 0.25 from n`,
			count+`10000) insert into audit (at, actor, action, target, detail_json, updated_at)
				select 1796083200000 + i, 'casey', 'workspace.prompt', 'T0123456789', '{"chars":37,"text":"Answer in English.\nName your sources, and look at the dashboards of the service first. This is number ' || i || '."}', 1796083200000 + i from n`,
		)
		aTenthWithTheRaceDetector, stop := context.WithTimeout(t.Context(), patience.For(time.Minute))
		defer stop()
		b.ctx = aTenthWithTheRaceDetector
		report := b.run()
		b.says(report, "20004 model requests, together 5000.88 USD", "10073 entries")
		b.same("requests with a cost", b.rows("select count(*), sum(usd) from model_requests where at < '2026-12-02' and usd = 0.25"), "20001|5000.25")
	})
}

func TestADatabaseThatDoesNotAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-23")
	b := newBench(t, sqlite)
	refused := b.refused(func(i *legacy.Import) {
		i.From = legacy.Source{Key: storeKey, DatabaseURL: "postgres://user:synthetic-password@127.0.0.1:1/name"}
	})
	b.says(refused, "127.0.0.1/name) cannot be opened")
	b.hides(refused, "synthetic-password")
}
