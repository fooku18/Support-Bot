package settings_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	team    = "T0123456789"
	channel = "C0123456789"
	admin   = "user:admin"
)

var forge = settings.Kind{
	Name: "forge", Title: "Forge",
	Fields: []settings.Field{
		{Name: "host", Label: "Host", Must: "a host name such as forge.example.com", Like: `^[a-z0-9.-]+\.[a-z]+$`, Lower: true},
		{Name: "projects", Label: "Projects", Must: "a list of projects such as group/project", Like: `^[^/]+/.+$`, List: true, Optional: true},
		{Name: "token", Label: "Access token", Secret: true},
		{Name: "second", Label: "Second token", Must: "a token that starts with synthetic-", Like: "^synthetic-", Secret: true, Optional: true},
	},
}

var (
	plain  = settings.Kind{Name: "plain", Title: "Plain"}
	paired = settings.Workspace{TeamID: team, Name: "Example", BotUserID: "U0123456789", BotID: "B0123456789"}
)

type bench struct {
	*testing.T
	*settings.Store
	db *db.DB
}

func newBench(t *testing.T) bench {
	t.Helper()
	b := bench{T: t, db: dbtest.New(t)}
	b.Store = settings.New(b.db, box(t, "0a"))
	b.must(b.Pair(t.Context(), admin, paired, "first-token"))
	return b
}

func (b bench) awaitLock() {
	b.Helper()
	for waiting := false; !waiting; {
		b.must(b.db.QueryRow(b.Context(), "select exists (select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock')").Scan(&waiting))
	}
}

func box(t *testing.T, digits string) *secretbox.Box {
	t.Helper()
	box, err := secretbox.New(strings.Repeat(digits, 32))
	if err != nil {
		t.Fatal(err)
	}
	return box
}

func (b bench) must(err error) {
	b.Helper()
	if err != nil {
		b.Fatal(err)
	}
}

func (b bench) equal(what string, got, want any) {
	b.Helper()
	if !reflect.DeepEqual(got, want) {
		b.Fatalf("%s: got %+v, want %+v", what, got, want)
	}
}

func (b bench) turnOn(id string) {
	b.Helper()
	b.must(b.TurnOn(b.Context(), admin, settings.Place{TeamID: team, ChannelID: id, Name: "alerts"}))
}

func (b bench) channel(id string) settings.Channel {
	b.Helper()
	c, err := b.Channel(b.Context(), team, id)
	b.must(err)
	return c
}

func (b bench) choose(id string, edit func(*settings.Choices)) error {
	b.Helper()
	was, err := b.Choices(b.Context(), team, id)
	b.must(err)
	_, err = b.SaveChoices(b.Context(), admin, team, id, was.Fingerprint(), edit)
	return err
}

func (b bench) connect(kind settings.Kind, label string) settings.Connection {
	b.Helper()
	e := settings.Edit{Label: &label}
	if kind.Name == forge.Name {
		e.Settings, e.Credential = map[string]any{"host": "forge.example.com"}, settings.Credential{"token": "synthetic-token"}
	}
	c, err := b.SaveConnection(b.Context(), admin, team, "", kind, e)
	b.must(err)
	return c
}

func (b bench) tools(id string) []string {
	b.Helper()
	list, err := b.Assigned(b.Context(), team, id)
	b.must(err)
	out := []string{}
	for _, c := range list {
		out = append(out, c.Kind+" "+c.Label)
	}
	return out
}

func (b bench) refused(err error, words string) {
	b.Helper()
	var bad *settings.Invalid
	var stale *settings.Conflict
	if !errors.As(err, &bad) && !errors.As(err, &stale) || !strings.Contains(err.Error(), words) {
		b.Fatalf("got the error %v, want one with %q", err, words)
	}
}

func TestPairingAgainKeepsTheSettings(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-1", "SET-2")
	b := newBench(t)
	_, err := b.SaveDefaults(t.Context(), admin, team, func(d *settings.Defaults) { d.Instructions = "Be brief." })
	b.must(err)
	b.connect(forge, "Forge")
	b.turnOn(channel)
	b.must(b.Pair(t.Context(), admin, paired, "second-token"))
	token, err := b.BotToken(t.Context(), team)
	b.must(err)
	b.equal("token", token, "second-token")
	w, err := b.Workspace(t.Context(), team)
	b.must(err)
	b.equal("instructions", w.Instructions, "Be brief.")
	b.equal("tools", b.tools(channel), []string{"forge Forge"})

	b.must(b.RemoveWorkspace(t.Context(), admin, team))
	if _, err := b.BotToken(t.Context(), team); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("the token is still there: %v", err)
	}
	for _, table := range []string{"workspaces", "channels", "connections", "channel_connections"} {
		var left int
		b.must(b.db.QueryRow(t.Context(), "select count(*) from "+table).Scan(&left))
		b.equal(table, left, 0)
	}
}

func TestAChannelInheritsWhatItDoesNotSet(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-3", "SET-12")
	b := newBench(t)
	b.turnOn(channel)
	_, err := b.SaveDefaults(t.Context(), admin, team, func(d *settings.Defaults) {
		*d = settings.Defaults{Instructions: "Be brief.", Model: "sonnet", PlanningModel: "opus", CodingModel: "opus", Effort: "low"}
	})
	b.must(err)
	c := b.channel(channel)
	b.equal("inherited", []string{c.WorkspaceInstructions, c.Instructions, c.Model, c.PlanningModel, c.CodingModel, c.Effort}, []string{"Be brief.", "", "sonnet", "opus", "opus", "low"})
	if !c.AutoReplies || c.NewThreads {
		t.Errorf("follow-ups are %v and new threads %v at first", c.AutoReplies, c.NewThreads)
	}
	b.must(b.choose(channel, func(c *settings.Choices) {
		c.Model, c.Instructions, c.AutoReplies, c.NewThreads = "haiku", "Answer in verse.", false, true
	}))
	c = b.channel(channel)
	b.equal("own", []string{c.WorkspaceInstructions, c.Instructions, c.Model, c.PlanningModel, c.Effort}, []string{"Be brief.", "Answer in verse.", "haiku", "opus", "low"})
	if c.AutoReplies || !c.NewThreads {
		t.Errorf("follow-ups are %v and new threads %v after the change", c.AutoReplies, c.NewThreads)
	}
	b.must(b.choose(channel, func(c *settings.Choices) { c.Model = "" }))
	b.equal("model", b.channel(channel).Model, "sonnet")
}

func TestTrustedBots(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-5", "SET-23")
	b := newBench(t)
	_, err := b.SaveTrustedBots(t.Context(), admin, team, []settings.TrustedBot{{BotID: "B0000000001", Channels: []string{channel}}, {BotID: "B0000000002", Everywhere: true}})
	b.must(err)
	for _, c := range []struct {
		channel, bot string
		trusted      bool
	}{{channel, "B0000000001", true}, {"C0000000002", "B0000000001", false}, {"C0000000002", "B0000000002", true}, {channel, "B0000000003", false}} {
		got, err := b.Trusts(t.Context(), team, c.channel, c.bot)
		b.must(err)
		b.equal(c.bot+" in "+c.channel, got, c.trusted)
	}
	var many []settings.TrustedBot
	for i := range 101 {
		many = append(many, settings.TrustedBot{BotID: fmt.Sprintf("B0000%05d", i), Everywhere: true})
	}
	for words, list := range map[string][]settings.TrustedBot{
		"at most 100 bots": many, "itself": {{BotID: paired.BotID, Everywhere: true}}, "no bot ID": {{BotID: "U0000000001", Everywhere: true}},
		"listed twice": {many[0], many[0]}, "either its channels or all": {{BotID: "B0000000001"}}, "no channel ID": {{BotID: "B0000000001", Channels: []string{"#alerts"}}},
	} {
		_, err := b.SaveTrustedBots(t.Context(), admin, team, list)
		b.refused(err, words)
	}
}

func TestCrossPosting(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-6")
	b := newBench(t)
	b.turnOn(channel)
	b.must(b.TurnOn(t.Context(), admin, settings.Place{TeamID: team, ChannelID: "G0123456789", Name: "closed", Private: true}))
	b.equal("at first", b.channel(channel).CrossPost, false)
	_, err := b.SetCrossPost(t.Context(), admin, team, true)
	b.must(err)
	b.equal("turned on", b.channel(channel).CrossPost, true)
	b.equal("private channel", b.channel("G0123456789").CrossPost, false)
}

func TestANewChannelStartsWithTheDefaultTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-8", "SET-9", "SET-13", "SET-27")
	b := newBench(t)
	off := false
	oldest := b.connect(forge, "Oldest")
	_, err := b.SaveConnection(t.Context(), admin, team, oldest.ID, forge, settings.Edit{Enabled: &off})
	b.must(err)
	b.connect(forge, "Old")
	b.connect(forge, "New")
	b.connect(plain, "Plain")
	b.turnOn(channel)
	b.equal("tools at first", b.tools(channel), []string{"forge Old", "plain Plain"})

	_, err = b.Assign(t.Context(), admin, team, channel, map[string]string{"plain": ""})
	b.must(err)
	b.must(b.choose(channel, func(c *settings.Choices) { c.Instructions = "Answer in verse." }))
	b.must(b.MarkTest(t.Context(), admin, team, channel, true))
	b.must(b.TurnOff(t.Context(), admin, team, channel))
	b.equal("enabled", b.channel(channel).Enabled, false)
	b.turnOn(channel)
	b.equal("test channel after off and on", b.channel(channel).Test, true)
	b.equal("tools after off and on", b.tools(channel), []string{"forge Old"})
	b.equal("instructions after off and on", b.channel(channel).Instructions, "Answer in verse.")

	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	b.equal("after the reset", b.channel(channel), settings.Channel{TeamID: team, ChannelID: channel})
	b.turnOn(channel)
	b.equal("tools after the reset", b.tools(channel), []string{"forge Old", "plain Plain"})
	b.equal("instructions after the reset", b.channel(channel).Instructions, "")
}

func TestAChannelIsNeverSeenOnWithoutItsTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-8")
	b := newBench(t)
	c := b.connect(forge, "Forge")
	tx, err := b.db.Begin(t.Context())
	b.must(err)
	defer tx.Rollback(t.Context())
	_, err = tx.Exec(t.Context(), "select from connections where id = $1 for update", c.ID)
	b.must(err)
	done := make(chan error)
	go func() {
		done <- b.TurnOn(t.Context(), admin, settings.Place{TeamID: team, ChannelID: channel, Name: "alerts"})
	}()
	b.awaitLock()
	b.equal("on while its tools are being added", b.channel(channel).Enabled, false)
	b.must(tx.Commit(t.Context()))
	b.must(<-done)
	b.equal("on", b.channel(channel).Enabled, true)
	b.equal("tools", b.tools(channel), []string{"forge Forge"})
}

func TestASharedChannelStartsWithoutTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-10")
	b := newBench(t)
	b.connect(forge, "Forge")
	b.must(b.TurnOn(t.Context(), admin, settings.Place{TeamID: team, ChannelID: channel, Name: "partners", Shared: true}))
	b.equal("enabled", b.channel(channel).Enabled, true)
	b.equal("tools", b.tools(channel), []string{})
}

func TestAStaleChangeIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-22")
	b := newBench(t)
	b.turnOn(channel)
	seen, err := b.Choices(t.Context(), team, channel)
	b.must(err)
	b.must(b.choose(channel, func(c *settings.Choices) { c.Effort = "high" }))
	_, err = b.SaveChoices(t.Context(), admin, team, channel, seen.Fingerprint(), func(c *settings.Choices) { c.Instructions = "Mine." })
	b.refused(err, "changed in the meantime")
	b.equal("instructions", b.channel(channel).Instructions, "")
}

func TestLimitsOfWhatIsEntered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-23", "SET-24")
	b := newBench(t)
	b.KnownModel = func(key string) bool { return key == "sonnet" }
	b.turnOn(channel)
	b.must(b.choose(channel, func(c *settings.Choices) {
		c.Instructions, c.Model, c.Effort = strings.Repeat("ä", 4000)+" \r\n", "sonnet", "max"
	}))
	b.equal("instructions", b.channel(channel).Instructions, strings.Repeat("ä", 4000))
	b.refused(b.choose(channel, func(c *settings.Choices) { c.Instructions = strings.Repeat("ä", 4001) }), "at most 4000")
	b.refused(b.choose(channel, func(c *settings.Choices) { c.Instructions = "a\x00b" }), "control character")
	b.refused(b.choose(channel, func(c *settings.Choices) { c.Model = "gone" }), `no model "gone"`)
	b.refused(b.choose(channel, func(c *settings.Choices) { c.PlanningModel = "gone" }), `no model "gone"`)
	b.refused(b.choose(channel, func(c *settings.Choices) { c.Effort = "extreme" }), "low, medium, high, xhigh, max")
	_, err := b.SaveDefaults(t.Context(), admin, team, func(d *settings.Defaults) { d.CodingModel = "gone" })
	b.refused(err, `no model "gone"`)
	b.KnownModel = func(string) bool { return false }
	b.must(b.choose(channel, func(c *settings.Choices) { c.Effort = "low" }))

	for _, c := range []struct{ label, note, words string }{{"", "", "1 to 80"}, {strings.Repeat("l", 81), "", "1 to 80"}, {"ok", strings.Repeat("n", 501), "at most 500"}} {
		_, err := b.SaveConnection(t.Context(), admin, team, "", plain, settings.Edit{Label: &c.label, Note: &c.note})
		b.refused(err, c.words)
	}
	label, note := strings.Repeat("l", 80), strings.Repeat("n", 500)
	_, err = b.SaveConnection(t.Context(), admin, team, "", plain, settings.Edit{Label: &label, Note: &note})
	b.must(err)
}

func TestEveryChangeIsRecordedWithoutCredentials(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-20", "SET-21")
	b := newBench(t)
	twice := func(do func() error) {
		t.Helper()
		b.must(do())
		before, err := b.Changes(t.Context(), 100)
		b.must(err)
		b.must(do())
		after, err := b.Changes(t.Context(), 100)
		b.must(err)
		if len(after) != len(before) {
			t.Fatalf("saving the same again recorded %s %s", after[0].Action, after[0].Detail)
		}
	}
	twice(func() error {
		_, err := b.SaveDefaults(t.Context(), admin, team, func(d *settings.Defaults) { d.Effort = "low" })
		return err
	})
	twice(func() error { _, err := b.SetCrossPost(t.Context(), admin, team, true); return err })
	twice(func() error {
		_, err := b.SaveTrustedBots(t.Context(), admin, team, []settings.TrustedBot{{BotID: "B0000000001", Everywhere: true}})
		return err
	})
	twice(func() error { return b.TurnOn(t.Context(), admin, settings.Place{TeamID: team, ChannelID: channel}) })
	twice(func() error { return b.MarkTest(t.Context(), admin, team, channel, true) })
	twice(func() error { return b.choose(channel, func(c *settings.Choices) { c.Instructions = "Mine." }) })
	c := b.connect(forge, "Forge")
	twice(func() error {
		note := "Ask first."
		_, err := b.SaveConnection(t.Context(), "user:other", team, c.ID, forge, settings.Edit{Note: &note, Settings: map[string]any{"projects": "group/b, group/a"}, Credential: settings.Credential{"token": "synthetic-renewed"}})
		return err
	})
	twice(func() error {
		_, err := b.Assign(t.Context(), admin, team, channel, map[string]string{"forge": c.ID})
		return err
	})
	b.must(b.choose(channel, func(c *settings.Choices) { c.Instructions = "Log in with DB_PASSWORD=typed-here." }))
	twice(func() error { return b.TurnOff(t.Context(), admin, team, channel) })
	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	b.must(b.DeleteConnection(t.Context(), admin, team, c.ID))
	b.must(b.RemoveWorkspace(t.Context(), admin, team))

	all, err := b.Changes(t.Context(), 100)
	b.must(err)
	slices.Reverse(all)
	var actions []string
	for _, e := range all {
		actions = append(actions, e.Action)
		if e.At.IsZero() || e.Actor == "" || e.Target == "" {
			t.Errorf("incomplete: %+v", e)
		}
	}
	b.equal("actions", actions, []string{"workspace.pair", "workspace.settings", "workspace.crossPost", "workspace.trustedBots", "channel.enable", "channel.test",
		"channel.settings", "tool.create", "tool.update", "tool.assignments", "channel.settings", "channel.disable", "channel.delete", "tool.delete", "workspace.remove"})
	b.equal("who", all[8].Actor, "user:other")
	b.equal("target", all[6].Target, team+"/"+channel)
	b.equal("change of the channel", string(all[6].Detail), `{"instructions": {"to": "Mine.", "from": ""}}`)
	var update struct {
		Changed  []string
		Settings json.RawMessage
	}
	b.must(json.Unmarshal(all[8].Detail, &update))
	b.equal("changed fields", update.Changed, []string{"note", "projects", "token"})
	b.equal("changed settings", string(update.Settings), `{"note": {"to": "Ask first.", "from": ""}, "projects": {"to": ["group/a", "group/b"], "from": null}}`)
	raw, _ := json.Marshal(all)
	if strings.Contains(string(raw), "synthetic-") || strings.Contains(string(raw), "first-token") || strings.Contains(string(raw), "typed") {
		t.Errorf("a credential is in the records: %s", raw)
	}
}

func TestScopesThatDoNotCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-41", "SET-42")
	b := newBench(t)
	stored := func(want string) {
		t.Helper()
		w, err := b.Workspace(t.Context(), team)
		if err != nil || w.Scopes != want {
			t.Errorf("the scopes are %q, %v, want %q", w.Scopes, err, want)
		}
	}
	was, err := b.Bot(t.Context(), team)
	b.must(err)
	b.must(b.Granted(t.Context(), was, "users:read, chat:write"))
	stored("chat:write,users:read")
	was, err = b.Bot(t.Context(), team)
	b.must(err)
	b.must(b.Granted(t.Context(), was, " ,"))
	stored("chat:write,users:read")
	b.must(b.Pair(t.Context(), admin, settings.Workspace{TeamID: team, Name: "Example", Scopes: "chat:write"}, "xoxb-new"))
	b.must(b.Granted(t.Context(), was, "chat:write,chat:write.public"))
	stored("chat:write")
}
