package db_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/patience"
	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
)

func TestAMigrationDoesNotWaitForABusyTable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-5")
	d := dbtest.New(t)
	const later = "0002_later"
	migrate := func(ctx context.Context) ([]string, error) {
		return d.MigrateTo(ctx, later, "alter table runs add column later int; alter table installation add column later int")
	}
	reader, err := d.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { reader.Rollback(context.Background()) })
	if _, err := reader.Exec(t.Context(), "select count(*) from installation"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	limited, cancel := context.WithTimeout(t.Context(), patience.For(18*time.Second))
	defer cancel()
	_, err = migrate(limited)
	if took := time.Since(start); err == nil || !strings.Contains(err.Error(), "nothing was changed, so run it again") || took < 9*time.Second {
		t.Fatalf("after %s: %v", took, err)
	}
	var changed bool
	if err := d.QueryRow(t.Context(), "select exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'runs' and column_name = 'later')").Scan(&changed); err != nil || changed {
		t.Fatalf("a migration that failed left a column behind (%v)", err)
	}
	if err := reader.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	var applied [2][]string
	var errs [2]error
	var both sync.WaitGroup
	for i := range applied {
		both.Go(func() { applied[i], errs[i] = migrate(t.Context()) })
	}
	both.Wait()
	if all := slices.Concat(applied[0], applied[1]); errors.Join(errs[:]...) != nil || strings.Join(all, ",") != later {
		t.Fatalf("two at the same moment applied %v: %v", applied, errs)
	}
	if again, err := migrate(t.Context()); err != nil || len(again) != 0 {
		t.Fatalf("once more: applied %v: %v", again, err)
	}
}

func TestTheMigrationsOfANewerVersionAreNamed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-3")
	d := dbtest.New(t)
	if _, err := d.Exec(t.Context(), "insert into schema_migrations (name) values ('9999_later')"); err != nil {
		t.Fatal(err)
	}
	if pending, err := d.Pending(t.Context()); err != nil || len(pending) != 0 {
		t.Fatalf("pending: %v (%v)", pending, err)
	}
	if newer, err := d.Newer(t.Context()); err != nil || strings.Join(newer, ",") != "9999_later" {
		t.Fatalf("newer: %v (%v)", newer, err)
	}
}
