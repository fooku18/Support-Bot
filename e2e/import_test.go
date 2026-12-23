package e2e

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lumi/e2e/world"
	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
)

func oldFile(t *testing.T) string {
	t.Helper()
	packed, err := os.Open("../internal/settings/legacy/testdata/store.sqlite.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer packed.Close()
	raw, err := gzip.NewReader(packed)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "admin.db")
	to, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	defer to.Close()
	if _, err := io.Copy(to, raw); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestTheServerGoesOnWithTheImportedSettings(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-1", "IMP-2", "IMP-5", "IMP-10", "IMP-11")
	w := world.New(t)
	address := dbtest.URL(t)
	fresh, err := db.Open(t.Context(), address)
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	w.Env["DATABASE_URL"], w.Env["ADMIN_PUBLIC_URL"] = address, publicURL
	w.Env["ADMIN_DB"], w.Env["ADMIN_STORE_KEY"] = oldFile(t), strings.Repeat("a1", 32)

	for i, step := range []struct {
		args       []string
		says, last string
	}{
		{[]string{"import", "--dry-run"}, "3 workspaces", "This was a dry run: nothing was changed. `lumi import` without --dry-run imports."},
		{[]string{"import"}, "11 connections", "The import is complete."},
		{[]string{"import"}, "The settings were imported on ", "Nothing was changed."},
	} {
		report := w.Command(step.args...)
		if !strings.Contains(report, step.says) || !strings.HasSuffix(report, step.last) {
			t.Errorf("step %d:\n%s", i, report)
		}
	}

	var hook string
	if err := fresh.QueryRow(t.Context(), "select id from triggers where name = 'Build'").Scan(&hook); err != nil {
		t.Fatal(err)
	}
	p := w.Launch()
	p.Until("the pages", func() bool {
		code, err := p.Get("/healthz")
		return err == nil && code == http.StatusOK
	})
	r := &reader{t: t, p: p}
	if res, body := r.ask(http.MethodGet, "/api/installations", nil, "Authorization", "Bearer cat_synthetic-deploy"); res.StatusCode != http.StatusOK || !strings.Contains(body, "Second") {
		t.Errorf("the old API token: %s %s", res.Status, body)
	}
	if res, body := r.ask(http.MethodPost, "/login", url.Values{"name": {"casey"}, "password": {"correct horse battery"}}); res.StatusCode != http.StatusSeeOther {
		t.Errorf("the old password: %s %s", res.Status, body)
	}
	for path, want := range map[string]string{"/": "Third", "/audit": "lumi import", "/workspaces/T0000000003/channels": "Third"} {
		if res, body := r.ask(http.MethodGet, path, nil); res.StatusCode != http.StatusOK || !strings.Contains(body, want) {
			t.Errorf("%s with a workspace that came over without its token: %s %s", path, res.Status, body)
		}
	}
	res, body := r.ask(http.MethodPost, "/hooks/channel/"+hook+".synthetic-secret-of-build-0123456789-abcdef", nil, "Content-Type", "application/json")
	if res.StatusCode != http.StatusAccepted {
		t.Errorf("the old address of a webhook: %s %s", res.Status, body)
	}
}
