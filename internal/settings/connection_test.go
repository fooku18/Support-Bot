package settings_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"lumi/internal/db"
	"lumi/internal/redact"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestAConnectionIsCheckedAgainstItsKind(t *testing.T) {
	spec.Covers(t, "SET-14", "SET-16")
	b := newBench(t)
	label := "Forge"
	picky := forge
	picky.Check = func(s map[string]any, c settings.Credential) error {
		if s["host"] == "old.example.com" && c["second"] == "" {
			return errors.New("Old hosts need a second token.")
		}
		return nil
	}
	good := settings.Credential{"token": "synthetic-token"}
	for _, c := range []struct {
		settings   map[string]any
		credential settings.Credential
		words      string
	}{
		{nil, good, "Host must be a host name such as forge.example.com."},
		{map[string]any{"host": "https://forge.example.com"}, good, "Host must be"},
		{map[string]any{"host": 7}, good, "Host must be"},
		{map[string]any{"host": "forge.example.com", "projects": []any{"group/a", "b"}}, good, "Projects must be a list of projects"},
		{map[string]any{"host": "forge.example.com", "port": "1"}, good, `no setting "port"`},
		{map[string]any{"host": "forge.example.com", "token": "synthetic-token"}, good, `no setting "token"`},
		{map[string]any{"host": "forge.example.com"}, nil, "Access token is missing."},
		{map[string]any{"host": "forge.example.com"}, settings.Credential{"token": "two words"}, "Access token must be a token"},
		{map[string]any{"host": "forge.example.com"}, settings.Credential{"token": "synthetic-token", "x": "y"}, `no credential "x"`},
		{map[string]any{"host": "forge.example.com"}, settings.Credential{"token": "synthetic-token", "second": "something-else"}, "Second token must be a token that starts with synthetic-."},
		{map[string]any{"host": "old.example.com"}, good, "Old hosts need a second token."},
	} {
		_, err := b.SaveConnection(t.Context(), admin, team, "", picky, settings.Edit{Label: &label, Settings: c.settings, Credential: c.credential})
		b.refused(err, c.words)
		if err != nil && strings.Contains(err.Error(), "two words") {
			t.Errorf("the message repeats the credential: %v", err)
		}
	}
	c, err := b.SaveConnection(t.Context(), admin, team, "", picky, settings.Edit{Label: &label, Settings: map[string]any{"host": " Forge.Example.com ", "projects": "group/b, group/a\ngroup/b"}, Credential: good})
	b.must(err)
	b.equal("settings", string(c.Settings), `{"host": "forge.example.com", "projects": ["group/a", "group/b"]}`)

	note := "Only  for\nreading"
	c, err = b.SaveConnection(t.Context(), admin, team, c.ID, picky, settings.Edit{Note: &note, Settings: map[string]any{"host": "new.example.com"}, Credential: settings.Credential{"token": "", "second": "synthetic-second"}})
	b.must(err)
	b.equal("settings after a partial save", string(c.Settings), `{"host": "new.example.com", "projects": ["group/a", "group/b"]}`)
	b.equal("texts", []string{c.Label, c.Note}, []string{"Forge", "Only for reading"})
	credential, err := b.Open(c)
	b.must(err)
	b.equal("credential", credential, settings.Credential{"token": "synthetic-token", "second": "synthetic-second"})
	c, err = b.SaveConnection(t.Context(), admin, team, c.ID, picky, settings.Edit{Settings: map[string]any{"projects": ""}})
	b.must(err)
	b.equal("settings with a cleared list", string(c.Settings), `{"host": "new.example.com"}`)
}

func TestACredentialIsStoredForOneConnection(t *testing.T) {
	spec.Covers(t, "SET-15")
	b := newBench(t)
	c := b.connect(forge, "Forge")
	other := b.connect(forge, "Other")
	list, err := b.Connections(t.Context(), team)
	b.must(err)
	raw, _ := json.Marshal(list)
	for _, text := range []string{string(raw), fmt.Sprintf("%+v", list)} {
		if strings.Contains(text, "synthetic") {
			t.Errorf("a list holds the credential: %s", text)
		}
	}
	var stored []byte
	b.must(b.db.QueryRow(t.Context(), "select credential from connections where id = $1", c.ID).Scan(&stored))
	if strings.Contains(string(stored), "synthetic") {
		t.Error("the credential is stored as it is")
	}
	_, err = b.db.Exec(t.Context(), "update connections set credential = $2 where id = $1", other.ID, stored)
	b.must(err)
	other, err = b.Connection(t.Context(), team, other.ID)
	b.must(err)
	if got, err := b.Open(other); err == nil {
		t.Errorf("a credential copied to another connection opens: %v", got)
	}
	if _, err := settings.New(b.db, box(t, "0b")).Open(c); err == nil {
		t.Error("the credential opens with another key")
	}
}

func TestAConnectionWithoutAUsableCredential(t *testing.T) {
	spec.Covers(t, "SET-26")
	for name, credential := range map[string]any{"damaged": []byte("damaged"), "lost": nil} {
		b := newBench(t)
		c := b.connect(forge, "Forge")
		_, err := b.db.Exec(t.Context(), "update connections set credential = $2 where id = $1", c.ID, credential)
		b.must(err)
		off, label := false, "Broken"
		c, err = b.SaveConnection(t.Context(), admin, team, c.ID, forge, settings.Edit{Enabled: &off, Label: &label})
		b.must(err)
		b.equal(name+": on", c.Enabled, false)
		b.equal(name+": label", c.Label, "Broken")
		_, err = b.SaveConnection(t.Context(), admin, team, c.ID, forge, settings.Edit{Settings: map[string]any{"host": "new.example.com"}})
		b.refused(err, "Access token is missing.")
		c, err = b.SaveConnection(t.Context(), admin, team, c.ID, forge, settings.Edit{Credential: settings.Credential{"token": "synthetic-again"}})
		b.must(err)
		opened, err := b.Open(c)
		b.must(err)
		b.equal(name+": credential", opened, settings.Credential{"token": "synthetic-again"})
	}
}

func TestStoredCredentialsAreHiddenBeforeTheirFirstUse(t *testing.T) {
	spec.Covers(t, "TOL-13")
	b := newBench(t)
	c := b.connect(forge, "Forge")
	_, err := b.db.Exec(t.Context(), "update connections set enabled = false, credential = $2 where id = $1", c.ID, box(t, "0a").Seal(`{"token":"stored before the start"}`, c.ID))
	b.must(err)
	_, err = b.db.Exec(t.Context(), "update workspaces set bot_token = $2 where team_id = $1", team, box(t, "0a").Seal("paired before the start", team))
	b.must(err)
	b.must(b.HoldCredentials(t.Context()))
	b.equal("result", redact.Text("stored before the start, paired before the start"), "[redacted], [redacted]")
}

func TestAChannelHasOneConnectionOfAKind(t *testing.T) {
	spec.Covers(t, "SET-17", "SET-18")
	b := newBench(t)
	first, second, off := b.connect(forge, "First"), b.connect(forge, "Second"), b.connect(forge, "Off")
	b.turnOn(channel)
	assign := func(kind, id string) error {
		_, err := b.Assign(t.Context(), admin, team, channel, map[string]string{kind: id})
		return err
	}
	b.must(assign("forge", second.ID))
	b.equal("tools", b.tools(channel), []string{"forge Second"})
	no := false
	_, err := b.SaveConnection(t.Context(), admin, team, off.ID, forge, settings.Edit{Enabled: &no})
	b.must(err)
	b.refused(assign("forge", off.ID), "Turn the connection on")
	b.refused(assign("plain", first.ID), "no plain connection")
	foreign := paired
	foreign.TeamID = "T0000000002"
	b.must(b.Pair(t.Context(), admin, foreign, "other-token"))
	label := "Foreign"
	theirs, err := b.SaveConnection(t.Context(), admin, foreign.TeamID, "", plain, settings.Edit{Label: &label})
	b.must(err)
	b.refused(assign("plain", theirs.ID), "no plain connection")
	if _, err := b.SaveConnection(t.Context(), admin, team, theirs.ID, plain, settings.Edit{Label: &label}); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a connection of another workspace was changed: %v", err)
	}
	b.equal("tools after what was refused", b.tools(channel), []string{"forge Second"})

	err = b.DeleteConnection(t.Context(), admin, team, second.ID)
	b.refused(err, "#alerts still uses")
	b.must(b.DeleteConnection(t.Context(), admin, team, first.ID))
	b.must(assign("forge", ""))
	b.must(b.DeleteConnection(t.Context(), admin, team, second.ID))
}

func TestAConnectionShowsWhetherItWorks(t *testing.T) {
	spec.Covers(t, "SET-19")
	b := newBench(t)
	old := b.connect(forge, "Forge")
	if old.CheckedAt != nil {
		t.Fatal("checked before the first check")
	}
	current := func() settings.Connection {
		c, err := b.Connection(t.Context(), team, old.ID)
		b.must(err)
		return c
	}
	b.must(b.RecordCheck(t.Context(), old, "The token  expired. DB_PASSWORD=synthetic "+strings.Repeat("x", 300)))
	c := current()
	if c.CheckedAt == nil || !strings.HasPrefix(c.Problem, "The token expired. DB_PASSWORD=[redacted] xx") || len([]rune(c.Problem)) != 200 {
		t.Fatalf("got %q at %v", c.Problem, c.CheckedAt)
	}
	b.must(b.RecordCheck(t.Context(), c, ""))
	b.equal("problem after it worked", current().Problem, "")
	b.must(b.RecordCheck(t.Context(), c, "refused"))
	label := "Renamed"
	_, err := b.SaveConnection(t.Context(), admin, team, c.ID, forge, settings.Edit{Label: &label})
	b.must(err)
	b.equal("problem after a new label", current().Problem, "refused")
	_, err = b.SaveConnection(t.Context(), admin, team, c.ID, forge, settings.Edit{Credential: settings.Credential{"token": "synthetic-renewed"}})
	b.must(err)
	c = current()
	if c.Problem != "" || c.CheckedAt != nil {
		t.Errorf("after a new credential it still shows %q", c.Problem)
	}
	b.must(b.RecordCheck(t.Context(), old, "refused"))
	b.equal("problem after a late check of the old credential", current().Problem, "")

	uses := b.connect(plain, "Plain")
	b.must(b.RecordCheck(t.Context(), uses, "refused"))
	b.must(b.Pair(t.Context(), admin, paired, "second-token"))
	b.must(b.RecordCheck(t.Context(), uses, "refused"))
	uses, err = b.Connection(t.Context(), team, uses.ID)
	b.must(err)
	b.equal("problem after pairing again and a late check of the old token", uses.Problem, "")
}

func TestTheLastUseOfAConnection(t *testing.T) {
	spec.Covers(t, "SET-28", "SET-29")
	b := newBench(t)
	now := time.Date(2026, 1, 2, 10, 0, 50, 0, time.UTC)
	b.Now = func() time.Time { return now }
	c := b.connect(forge, "Forge")
	b.must(b.RecordCheck(t.Context(), c, ""))
	unused, err := b.Connection(t.Context(), team, c.ID)
	b.must(err)
	if unused.UsedAt != nil {
		t.Fatalf("a check counts as a use at %v", unused.UsedAt)
	}
	use := func(where string) string {
		b.NoteUse(t.Context(), slog.Default(), c.ID, where)
		restarted := settings.New(b.db, box(t, "0a"))
		c, err := restarted.Connection(t.Context(), team, c.ID)
		b.must(err)
		return c.UsedAt.UTC().Format(time.TimeOnly) + " " + c.UsedIn
	}
	written := func() (row string) {
		b.must(b.db.QueryRow(t.Context(), "select xmin::text from connections where id = $1", c.ID).Scan(&row))
		return row
	}
	const other = "C0123456780"
	b.equal("the first use", use(channel), "10:00:00 "+channel)
	first := written()
	now = now.Add(9 * time.Second)
	b.equal("a use in the same minute", use(channel), "10:00:00 "+channel)
	b.equal("the row after it", written(), first)
	b.equal("a use in another channel", use(other), "10:00:00 "+other)
	now = now.Add(time.Second)
	b.equal("a use in the next minute", use(other), "10:01:00 "+other)
}

func TestAnotherKeyIsNoticed(t *testing.T) {
	spec.Covers(t, "OPS-4")
	b := newBench(t)
	b.connect(forge, "Forge")
	b.must(b.HoldCredentials(t.Context()))
	if err := settings.New(b.db, box(t, "0b")).HoldCredentials(t.Context()); err == nil || !strings.Contains(err.Error(), "ENCRYPTION_KEY opens none of the stored credentials") {
		t.Errorf("another key: %v", err)
	}
	other := b.connect(forge, "Other")
	_, err := b.db.Exec(t.Context(), "update connections set credential = 'damaged' where id = $1", other.ID)
	b.must(err)
	b.must(b.HoldCredentials(t.Context()))
	_, err = b.db.Exec(t.Context(), "update connections set credential = null; update workspaces set bot_token = ''")
	b.must(err)
	b.must(settings.New(b.db, box(t, "0b")).HoldCredentials(t.Context()))
}
