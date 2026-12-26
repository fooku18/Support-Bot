package app

import (
	"log/slog"
	"strings"
	"testing"

	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
)

func TestNoImportIntoAnOlderSchema(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-20")
	address := dbtest.URL(t)
	d, err := db.Open(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if _, err := d.Exec(t.Context(), "delete from schema_migrations where name = (select max(name) from schema_migrations)"); err != nil {
		t.Fatal(err)
	}
	report, err := Import(t.Context(), Config{DatabaseURL: address, EncryptionKey: strings.Repeat("0c", 32)}, slog.New(slog.DiscardHandler), false)
	if err == nil || !strings.Contains(err.Error(), "run `lumi migrate` first") {
		t.Errorf("%v\n%s", err, report)
	}
}
