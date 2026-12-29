package legacy

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

type Source struct {
	DatabaseURL string
	File        string
	Key         string
}

type store struct {
	*sql.DB
	name   string
	tables string
	still  func() error
}

func (s Source) open() (*store, error) {
	switch {
	case s.DatabaseURL != "" && s.File != "":
		return nil, errors.New("ADMIN_DATABASE_URL and ADMIN_DB name two old stores; set only the one the TypeScript version used")
	case s.DatabaseURL != "":
		config, err := pgx.ParseConfig(s.DatabaseURL)
		if err != nil {
			return nil, errors.New("ADMIN_DATABASE_URL is not valid; expected postgres://user:password@host:5432/name")
		}
		return &store{stdlib.OpenDB(*config), "PostgreSQL, " + config.Host + "/" + config.Database,
			"select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = current_schema() and c.relkind in ('r', 'p') order by 1",
			func() error { return nil }}, nil
	case s.File != "":
		return openFile(s.File)
	}
	return nil, errors.New("set ADMIN_DATABASE_URL to the database of the old settings, or ADMIN_DB to the path of their SQLite file")
}

func openFile(file string) (*store, error) {
	path, err := filepath.EvalSymlinks(file)
	if err == nil {
		path, err = filepath.Abs(path)
	}
	about, unseen := os.Stat(path)
	if err != nil || unseen != nil || !about.Mode().IsRegular() {
		return nil, fmt.Errorf("ADMIN_DB: %s is no file this process can see", file)
	}
	address := url.URL{Scheme: "file", Path: "/" + strings.TrimPrefix(filepath.ToSlash(path), "/"), RawQuery: "mode=ro&_pragma=busy_timeout(5000)"}
	still := func() error { return nil }
	if !inUse(path) {
		address.RawQuery += "&immutable=1"
		still = func() error {
			now, err := os.Stat(path)
			if err != nil || inUse(path) || now.Size() != about.Size() || !now.ModTime().Equal(about.ModTime()) {
				return fmt.Errorf("%s was changed during the import; run it again", file)
			}
			return nil
		}
	}
	old, err := sql.Open("sqlite", address.String())
	return &store{old, "SQLite, " + file, "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name", still}, err
}

func inUse(path string) bool {
	_, err := os.Stat(path + "-wal")
	return err == nil
}

func (s Source) key() (cipher.AEAD, error) {
	raw, err := hex.DecodeString(strings.TrimSpace(s.Key))
	if err != nil || len(raw) != 32 {
		return nil, errors.New("ADMIN_STORE_KEY must be the key of the TypeScript version, 64 hex digits")
	}
	block, err := aes.NewCipher(raw)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func unseal(key cipher.AEAD, sealed, owner string) (string, bool) {
	parts := strings.Split(sealed, ":")
	if len(parts) != 4 || parts[0] != "v1" {
		return "", false
	}
	var raw [3][]byte
	for i, part := range parts[1:] {
		var err error
		if raw[i], err = base64.StdEncoding.DecodeString(part); err != nil {
			return "", false
		}
	}
	nonce, tag, text := raw[0], raw[1], raw[2]
	if len(nonce) != key.NonceSize() {
		return "", false
	}
	plain, err := key.Open(nil, nonce, append(text, tag...), []byte(owner))
	return string(plain), err == nil
}

var migrations = []string{
	"0001-baseline", "0002-drop-run-limits", "0003-remove-retired-tool-kinds", "0004-clear-optimizely-projects", "0005-retire-installation-status",
	"0006-effort-assignments", "0007-drop-retired-access-columns", "0008-trusted-bot-senders", "0009-mcp-servers", "0010-provider-request-spend",
	"0011-agent-step-estimates", "0012-mcp-reviewed-inventory", "0013-coding-model-assignments", "0014-planning-model-assignments", "0015-tool-instance-notes",
	"0016-channel-test-flag", "0017-channel-webhooks", "0018-account-roles", "0019-skills", "0020-answer-feedback-reasons", "0021-feedback-reports",
	"0022-cost-budgets", "0023-split-cost-budgets", "0024-channel-schedules", "0025-channel-owned-skills", "0026-channel-cross-posts",
	"0027-workspace-cross-posts", "0028-mcp-new-channels", "0029-mcp-client-credentials", "0030-mcp-daily-limits", "0031-mcp-when-to-use",
}

const (
	lastVersion      = "0.3.0, commit baecc6dc or later, see docs/cutover.md"
	membersCanAssign = "0032-mcp-members-can-assign"
)

func (m *mover) version(ctx context.Context) error {
	if !slices.Contains(m.tables, "installations") {
		return fmt.Errorf("the old store (%s) holds no settings of the TypeScript version. Set ADMIN_DATABASE_URL or ADMIN_DB as its settings service had it", m.report.From)
	}
	var applied []string
	if slices.Contains(m.tables, "schema_migrations") {
		if err := m.each(ctx, "select id from schema_migrations order by id", func(scan scanner) error {
			var id string
			err := scan(&id)
			applied = append(applied, id)
			return err
		}); err != nil {
			return err
		}
	}
	for _, id := range migrations {
		if !slices.Contains(applied, id) {
			return fmt.Errorf("the old store is from an older version, it lacks the migration %s. Start the last TypeScript version (%s) with it once: "+
				"its settings service brings a SQLite file up to date, `node apps/admin/dist/cli.js provision-postgres` a PostgreSQL database. Then import again", id, lastVersion)
		}
	}
	m.forMembers = slices.Contains(applied, membersCanAssign)
	later := slices.DeleteFunc(applied, func(id string) bool { return slices.Contains(migrations, id) || id == membersCanAssign })
	if len(later) > 0 {
		m.stays("What the later migrations %s added: this version was made before them.", strings.Join(later, ", "))
	}
	return nil
}
