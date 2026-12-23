package legacy

import (
	"context"
	"crypto/cipher"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
	"lumi/internal/redact"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
)

type Import struct {
	DB     *db.DB
	Box    *secretbox.Box
	Kinds  []settings.Kind
	Offers func(model string) bool
	Now    func() time.Time
	From   Source
	DryRun bool
}

type mover struct {
	Import
	tx          pgx.Tx
	old         *sql.Tx
	key         cipher.AEAD
	tables      []string
	forMembers  bool
	report      Report
	workspaces  map[string]string
	channels    map[string]string
	connections map[string]string
	users       map[string][]string
	perKind     map[string]int
	missing     map[string][]string
}

var records = []struct {
	name string
	take func(*mover, context.Context) error
}{
	{"the workspaces", (*mover).takeWorkspaces},
	{"the trusted bots", (*mover).takeTrustedBots},
	{"the channels", (*mover).takeChannels},
	{"the notes", (*mover).takeNotes},
	{"the skills", (*mover).takeSkills},
	{"the budgets", (*mover).takeBudgets},
	{"the connections", (*mover).takeConnections},
	{"the tools of the channels", (*mover).takeTools},
	{"the daily limits", (*mover).takeLimits},
	{"the webhooks", (*mover).takeWebhooks},
	{"the schedules", (*mover).takeSchedules},
	{"the accounts", (*mover).takeAccounts},
	{"the API tokens", (*mover).takeTokens},
	{"the feedback", (*mover).takeFeedback},
	{"the model requests", (*mover).takeRequests},
	{"the record of changes", (*mover).takeChanges},
}

const (
	actor  = "lumi import"
	action = "settings.import"

	ofChannels = " a join channels c on c.team_id = a.team_id and c.channel_id = a.channel_id join installations i on i.team_id = a.team_id"
)

var errUndo = errors.New("leave the database as it is")

func (i Import) Run(ctx context.Context) (Report, error) {
	m := &mover{Import: i, workspaces: map[string]string{}, channels: map[string]string{}, connections: map[string]string{}, missing: map[string][]string{}}
	err := i.DB.Tx(ctx, func(tx pgx.Tx) error {
		m.tx = tx
		if err := m.vacant(ctx); err != nil {
			return err
		}
		return m.read(ctx)
	})
	if err != nil && !errors.Is(err, errUndo) {
		return Report{}, err
	}
	return m.report, nil
}

func (m *mover) vacant(ctx context.Context) error {
	free, err := db.Unused(ctx, m.tx)
	if err != nil {
		return err
	}
	var before *time.Time
	if err := m.tx.QueryRow(ctx, "select min(at) from audit where actor = $1 and action = $2", actor, action).Scan(&before); err != nil {
		return err
	}
	if before != nil {
		m.report.Ended = "The settings were imported on " + before.UTC().Format("2 January 2006 at 15:04") + " UTC. Nothing was changed."
		return errUndo
	}
	if !free {
		return errors.New("another process works with the database (DATABASE_URL). Stop `lumi serve` there, or wait for the other import")
	}
	rows, err := m.tx.Query(ctx, `select table_name::text from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE'
		and table_name not in ('schema_migrations', 'installation') order by table_name`)
	if err != nil {
		return err
	}
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	var filled []string
	for _, table := range tables {
		var some bool
		if err := m.tx.QueryRow(ctx, "select exists (select 1 from "+quoted(table)+")").Scan(&some); err != nil {
			return err
		}
		if some {
			filled = append(filled, table)
		}
	}
	if len(filled) > 0 {
		return fmt.Errorf("the database (DATABASE_URL) is not empty: there are rows in %s. Create a new one, run `lumi migrate` and then `lumi import` before anything else", strings.Join(filled, ", "))
	}
	return nil
}

func (m *mover) read(ctx context.Context) (err error) {
	if m.key, err = m.From.key(); err != nil {
		return err
	}
	store, err := m.From.open()
	if err != nil {
		return err
	}
	defer store.Close()
	m.report.From = line("%s", store.name)
	if m.old, err = store.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}); err != nil {
		return fmt.Errorf("the old store (%s) cannot be opened: %w", store.name, err)
	}
	defer m.old.Rollback()
	if err := m.each(ctx, store.tables, func(scan scanner) error {
		var table string
		err := scan(&table)
		m.tables = append(m.tables, table)
		return err
	}); err != nil {
		return fmt.Errorf("the old store (%s) cannot be read: %w", store.name, err)
	}
	if err := m.version(ctx); err != nil {
		return err
	}
	if err := m.fits(ctx); err != nil {
		return err
	}
	for _, r := range records {
		if err := r.take(m, ctx); err != nil {
			return fmt.Errorf("nothing was imported, %s cannot be taken over: %w", r.name, err)
		}
	}
	if err := m.leave(ctx); err != nil {
		return fmt.Errorf("nothing was imported, the rest of the old store cannot be counted: %w", err)
	}
	if err := store.still(); err != nil {
		return err
	}
	return m.finish(ctx)
}

func (m *mover) finish(ctx context.Context) error {
	if err := settings.Record(ctx, m.tx, actor, action, "settings", map[string]any{"from": m.report.From, "comes": m.report.Comes, "stays": m.report.Stays}); err != nil {
		return err
	}
	m.then("Stop the TypeScript version before you start `lumi serve`: Slack gives each event to only one of two connected bots. Threads go on when somebody mentions the bot in them; it then reads them from Slack.")
	if m.DryRun {
		m.report.Ended = "This was a dry run: nothing was changed. `lumi import` without --dry-run imports."
		return errUndo
	}
	m.report.Ended = "The import is complete."
	return nil
}

func (m *mover) fits(ctx context.Context) error {
	stored, opened := 0, 0
	err := m.each(ctx, `select team_id, bot_token_enc from installations where bot_token_enc is not null
		union all select id, credential_enc from tool_instances where credential_enc is not null
		union all select `+ownerOfServer+`, k.bearer_enc from mcp_server_credentials k join mcp_servers a on a.id = k.server_id`, func(scan scanner) error {
		var owner, sealed string
		if err := scan(&owner, &sealed); err != nil {
			return err
		}
		stored++
		if plain, ok := unseal(m.key, sealed, owner); ok {
			opened++
			redact.Hold(plain)
		}
		return nil
	})
	if err == nil && stored > 0 && opened == 0 {
		return errors.New("ADMIN_STORE_KEY opens none of the stored credentials: it is not the key the TypeScript version ran with")
	}
	return err
}

type scanner func(into ...any) error

func (m *mover) each(ctx context.Context, query string, row func(scan scanner) error) error {
	rows, err := m.old.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := row(rows.Scan); err != nil {
			return err
		}
	}
	return rows.Err()
}

func (m *mover) number(ctx context.Context, from string) (n int, err error) {
	err = m.old.QueryRowContext(ctx, "select count(*) from "+from).Scan(&n)
	return n, err
}

func (m *mover) put(ctx context.Context, query string, args ...any) error {
	if _, err := m.tx.Exec(ctx, query, storable(args)...); err != nil {
		return fmt.Errorf("the record of %v: %w", args[0], err)
	}
	return nil
}

func (m *mover) copy(ctx context.Context, table string, columns []string, query string, row func(scan scanner) ([]any, error)) (int64, error) {
	rows, err := m.old.QueryContext(ctx, query)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	return m.tx.CopyFrom(ctx, pgx.Identifier{table}, columns, pgx.CopyFromFunc(func() ([]any, error) {
		for rows.Next() {
			if values, err := row(rows.Scan); values != nil || err != nil {
				return storable(values), err
			}
		}
		return nil, rows.Err()
	}))
}

func storable(values []any) []any {
	for i, value := range values {
		if text, ok := value.(string); ok {
			values[i] = strings.ToValidUTF8(strings.ReplaceAll(text, "\x00", ""), "\uFFFD")
		}
	}
	return values
}

func quoted(table string) string { return pgx.Identifier{table}.Sanitize() }

func moment(ms int64) time.Time { return time.UnixMilli(ms).UTC() }

func (m *mover) channel(team, channel string) string {
	name := m.channels[team+"/"+channel]
	if name == "" {
		name = channel
	} else {
		name = "#" + name
	}
	if len(m.workspaces) > 1 {
		name += " (" + m.workspaces[team] + ")"
	}
	return name
}
