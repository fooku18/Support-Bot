package legacy_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"

	"lumi/internal/codemode"
	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/integrations/atlassian"
	"lumi/internal/integrations/cloudflare"
	"lumi/internal/integrations/datadog"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/integrations/opsgenie"
	"lumi/internal/integrations/optimizely"
	"lumi/internal/integrations/remotemcp"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/integrations/web"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/settings/legacy"
)

const (
	team   = "T0123456789"
	alerts = "C0123456789"
)

var (
	storeKey = strings.Repeat("a1", 32)
	present  = time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
)

type bench struct {
	*testing.T
	ctx  context.Context
	db   *db.DB
	box  *secretbox.Box
	old  *sql.DB
	from legacy.Source
}

func both(t *testing.T, test func(b *bench)) {
	t.Helper()
	for name, store := range map[string]func(*testing.T) (*sql.DB, legacy.Source){"PostgreSQL": postgres, "SQLite": sqlite} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			test(newBench(t, store))
		})
	}
}

func newBench(t *testing.T, store func(*testing.T) (*sql.DB, legacy.Source)) *bench {
	t.Helper()
	b := &bench{T: t, ctx: t.Context(), db: dbtest.New(t)}
	b.old, b.from = store(t)
	b.from.Key = storeKey
	box, err := secretbox.New(strings.Repeat("0c", 32))
	b.must(err)
	b.box = box
	return b
}

func postgres(t *testing.T) (*sql.DB, legacy.Source) {
	t.Helper()
	address := dbtest.URL(t)
	config, err := pgx.ParseConfig(address)
	if err != nil {
		t.Fatal(err)
	}
	dump, err := os.ReadFile("testdata/store.sql")
	if err != nil {
		t.Fatal(err)
	}
	conn, err := pgx.ConnectConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	for _, script := range []string{"drop schema public cascade; create schema public", string(dump)} {
		if _, err := conn.PgConn().Exec(t.Context(), script).ReadAll(); err != nil {
			t.Fatal(err)
		}
	}
	old := stdlib.OpenDB(*config)
	t.Cleanup(func() { old.Close() })
	return old, legacy.Source{DatabaseURL: address}
}

func sqlite(t *testing.T) (*sql.DB, legacy.Source) {
	t.Helper()
	file := filepath.Join(t.TempDir(), "admin store.db")
	if err := os.WriteFile(file, unpacked(t), 0o600); err != nil {
		t.Fatal(err)
	}
	old, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { old.Close() })
	return old, legacy.Source{File: file}
}

func unpacked(t *testing.T) []byte {
	t.Helper()
	packed, err := os.ReadFile("testdata/store.sqlite.gz")
	if err != nil {
		t.Fatal(err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func kinds() []settings.Kind {
	client := &http.Client{}
	return []settings.Kind{
		slacktool.Kind, gitlabtool.Kind, atlassian.Integration(client).Kind, datadog.Integration(client).Kind, cloudflare.Integration(client).Kind,
		opsgenie.Integration(client).Kind, optimizely.Integration(client).Kind, remotemcp.Integration(nil, client, nil).Kind, web.Reading(web.Pages{}).Kind, web.Searching(true).Kind, codemode.Integration(nil).Kind,
	}
}

func (b *bench) must(err error) {
	b.Helper()
	if err != nil {
		b.Fatal(err)
	}
}

func (b *bench) change(statements ...string) {
	b.Helper()
	for _, s := range statements {
		if _, err := b.old.Exec(s); err != nil {
			b.Fatalf("%s: %v", s, err)
		}
	}
}

func (b *bench) try(edit ...func(*legacy.Import)) (string, error) {
	b.Helper()
	i := legacy.Import{
		DB: b.db, Box: b.box, Kinds: kinds(), From: b.from, Now: func() time.Time { return present },
		Offers: func(model string) bool { return slices.Contains([]string{"opus", "sonnet", "haiku"}, model) },
	}
	for _, e := range edit {
		e(&i)
	}
	report, err := i.Run(b.ctx)
	return report.String(), err
}

func meanwhile(do func()) func(*legacy.Import) {
	return func(i *legacy.Import) {
		offers := i.Offers
		i.Offers = func(model string) bool {
			if do != nil {
				do()
				do = nil
			}
			return offers(model)
		}
	}
}

func dry(i *legacy.Import) { i.DryRun = true }

func (b *bench) run() string {
	b.Helper()
	report, err := b.try()
	b.must(err)
	return report
}

func (b *bench) refused(edit ...func(*legacy.Import)) string {
	b.Helper()
	before := b.contents()
	report, err := b.try(edit...)
	if err == nil {
		b.Fatalf("this was imported:\n%s", report)
	}
	if after := b.contents(); after != before {
		b.Errorf("a refused import changed the database:\n%s\n\nbefore:\n%s", after, before)
	}
	return err.Error()
}

func (b *bench) store() *settings.Store { return settings.New(b.db, b.box) }

func (b *bench) rows(query string, args ...any) string {
	b.Helper()
	rows, err := b.db.Query(b.Context(), query, args...)
	b.must(err)
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (string, error) {
		values, err := row.Values()
		cells := make([]string, len(values))
		for i, v := range values {
			if at, ok := v.(time.Time); ok {
				v = at.UTC().Format("2006-01-02 15:04:05")
			}
			cells[i] = fmt.Sprint(v)
		}
		return strings.Join(cells, "|"), err
	})
	b.must(err)
	return strings.Join(all, "\n")
}

func (b *bench) contents() string {
	b.Helper()
	var out strings.Builder
	for table := range strings.Lines(b.rows("select table_name::text from information_schema.tables where table_schema = 'public' order by table_name")) {
		table = strings.TrimSpace(table)
		if text := b.rows("select t::text from " + table + " t order by t::text"); text != "" {
			fmt.Fprintf(&out, "%s\n%s\n", table, text)
		}
	}
	return out.String()
}

func (b *bench) value(query string) string {
	b.Helper()
	var out string
	b.must(b.old.QueryRow(query).Scan(&out))
	return out
}

func (b *bench) same(what, got, want string) {
	b.Helper()
	if got != want {
		b.Errorf("%s:\n%s\n\nwant:\n%s", what, got, want)
	}
}

func (b *bench) says(text string, wants ...string) {
	b.Helper()
	for _, want := range wants {
		if !strings.Contains(text, want) {
			b.Errorf("this lacks %q:\n%s", want, text)
		}
	}
}

func (b *bench) hides(text string, secrets ...string) {
	b.Helper()
	for _, secret := range secrets {
		if strings.Contains(text, secret) {
			b.Errorf("this shows %q:\n%s", secret, text)
		}
	}
}
