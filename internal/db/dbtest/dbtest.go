package dbtest

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const local = "postgres://postgres:postgres@127.0.0.1:54330/postgres?sslmode=disable"

var template = sync.OnceValues(func() (string, error) {
	_, here, _, _ := runtime.Caller(0)
	code := os.DirFS(filepath.Dir(filepath.Dir(here)))
	all := sha256.New()
	for _, madeBy := range []struct {
		dir   fs.FS
		files string
	}{{code, "*.go"}, {db.Migrations, "migrations/*.sql"}} {
		files, err := fs.Glob(madeBy.dir, madeBy.files)
		if err != nil {
			return "", err
		}
		for _, f := range files {
			text, err := fs.ReadFile(madeBy.dir, f)
			if err != nil {
				return "", err
			}
			fmt.Fprintf(all, "%s\n%s\n", f, text)
		}
	}
	return "template_" + hex.EncodeToString(all.Sum(nil))[:16], nil
})

func New(t testing.TB) *db.DB {
	t.Helper()
	d, err := db.Open(context.Background(), URL(t))
	if err != nil {
		t.Fatalf("no test database: %v", err)
	}
	t.Cleanup(d.Close)
	return d
}

func URL(t testing.TB) string {
	t.Helper()
	return create(t, "")
}

func Copy(t testing.TB, of *db.DB) string {
	t.Helper()
	of.Reset()
	return create(t, of.Config().ConnConfig.Database)
}

func create(t testing.TB, from string) string {
	t.Helper()
	server := os.Getenv("LUMI_TEST_DATABASE_URL")
	if server == "" {
		server = local
	}
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, server)
	if err != nil {
		t.Fatalf("no test database; every test in the gate starts it, such as `go run ./cmd/check test ./internal/access`: %v", err)
	}
	defer admin.Close(ctx)
	if from == "" {
		if from, err = template(); err != nil {
			t.Fatalf("no test database: %v", err)
		}
		if err := prepare(ctx, admin, server, from); err != nil {
			t.Fatalf("no test database: %v", err)
		}
	}
	name := "test_" + strings.ToLower(rand.Text())
	if _, err := admin.Exec(ctx, fmt.Sprintf("create database %s template %s", name, from)); err != nil {
		t.Fatalf("no test database: %v", err)
	}
	t.Cleanup(func() {
		admin, err := pgx.Connect(ctx, server)
		if err != nil {
			return
		}
		defer admin.Close(ctx)
		admin.Exec(ctx, fmt.Sprintf("drop database if exists %s with (force)", name))
	})
	return named(server, name)
}

func named(server, name string) string {
	base, query, _ := strings.Cut(server, "?")
	return base[:strings.LastIndex(base, "/")+1] + name + "?" + query
}

func prepare(ctx context.Context, admin *pgx.Conn, server, name string) error {
	exists := func() (found bool, err error) {
		err = admin.QueryRow(ctx, "select exists (select 1 from pg_database where datname = $1)", name).Scan(&found)
		return found, err
	}
	if found, err := exists(); err != nil || found {
		return err
	}
	if _, err := admin.Exec(ctx, "select pg_advisory_lock(7)"); err != nil {
		return err
	}
	defer admin.Exec(ctx, "select pg_advisory_unlock(7)")
	if found, err := exists(); err != nil || found {
		return err
	}
	building := name + "_building"
	if _, err := admin.Exec(ctx, fmt.Sprintf("drop database if exists %s with (force)", building)); err != nil {
		return err
	}
	if _, err := admin.Exec(ctx, "create database "+building); err != nil {
		return err
	}
	d, err := db.Open(ctx, named(server, building))
	if err != nil {
		return err
	}
	_, err = d.Migrate(ctx)
	d.Close()
	if err != nil {
		return err
	}
	_, err = admin.Exec(ctx, fmt.Sprintf("alter database %s rename to %s", building, name))
	return err
}
