package ui

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestThePageOfAChannelSaysWhatHappensThere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-19")
	s := open(t)
	b := s.signedIn(worker)
	says := func(what, sentence string) {
		t.Helper()
		for _, tab := range []string{"/settings", "/tools"} {
			has(t, what, b.shown(alerts+tab), sentence)
		}
	}
	says("a fresh channel", "The assistant answers mentions and follow-ups here. It uses no tools and Claude Sonnet.")
	_, err := s.Settings.SaveDefaults(t.Context(), "test", team, func(d *settings.Defaults) { d.Instructions, d.Model = "Be brief.", "opus" })
	s.Must(err)
	c := s.forge("Forge")
	_, err = s.Settings.Assign(t.Context(), "test", team, rig.Channel, map[string]string{"forge": c.ID})
	s.Must(err)
	says("with the defaults", "It uses 1 tool and Claude Opus, and follows the workspace instructions.")

	p := b.submit(b.open(alerts+"/settings"), "Save changes", "auto_replies", "", "new_threads", "true", "instructions", "Be kind.", "model", "sonnet", "effort", "low")
	has(t, "the page", p.text(), "Saved. New answers use it.")
	says("with its own settings", "The assistant answers mentions and new top-level messages here. It uses 1 tool and Claude Sonnet, and follows this channel's own instructions.")
	now, err := s.Settings.Choices(t.Context(), team, rig.Channel)
	s.Must(err)
	if want := (settings.Choices{Defaults: settings.Defaults{Instructions: "Be kind.", Model: "sonnet", Effort: "low"}, NewThreads: true}); now != want {
		t.Errorf("stored %+v", now)
	}
	if c := s.latest(); c.Actor != worker || c.Action != "channel.settings" {
		t.Errorf("recorded %+v", c)
	}
	has(t, "the page", b.submit(b.open(alerts+"/settings"), "Save changes").text(), "Nothing was changed.")

	s.Slack.SetMembers(rig.Channel, rig.Requester)
	b.submit(b.open(base+"/channels"), "Refresh the list")
	says("without the bot", "The assistant is not in this channel and answers nothing. Invite it again with /invite.")
	s.Must(s.Settings.TurnOff(t.Context(), "test", team, rig.Channel))
	says("turned off", "The assistant stays quiet while the channel is off. Turned on, it answers mentions and new top-level messages with 1 tool.")
}

func TestASaveThatAColleagueOvertook(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-20")
	s := open(t)
	b := s.signedIn(worker)
	stale := b.open(alerts + "/settings")
	s.Must(rig.Choose(t.Context(), s.Settings, rig.Channel, func(c *settings.Choices) { c.Instructions, c.Model, c.NewThreads = "Theirs.", "opus", true }))
	for _, c := range []struct{ given, kept string }{{"Mine.", "Mine."}, {"", "Theirs."}} {
		p := b.submit(stale, "Save changes", "instructions", c.given, "model", "sonnet", "effort", "low")
		_, shown, err := p.form("Save changes")
		s.Must(err)
		if p.Status != http.StatusConflict || shown.Get("instructions") != c.kept || shown.Get("model") != "opus" || shown.Get("effort") != "" || shown.Get("new_threads") != "true" {
			t.Errorf("with the instructions %q: %d %v", c.given, p.Status, shown)
		}
		has(t, "the page", p.text(), "The settings of this channel changed in the meantime. Look at them again before you save.")
		now, err := s.Settings.Choices(t.Context(), team, rig.Channel)
		s.Must(err)
		if now.Instructions != "Theirs." || now.Model != "opus" || now.Effort != "" {
			t.Errorf("stored %+v", now)
		}
		if c.given == "" {
			return
		}
		again := b.submit(p, "Save changes", "instructions", "Mine, again.")
		if now, _ = s.Settings.Choices(t.Context(), team, rig.Channel); again.Status != http.StatusOK || now.Instructions != "Mine, again." || now.Model != "opus" {
			t.Errorf("after a look: %d %+v", again.Status, now)
		}
		s.Must(rig.Choose(t.Context(), s.Settings, rig.Channel, func(c *settings.Choices) { c.Instructions = "Theirs." }))
	}
}

func TestARefusedFormKeepsWhatWasTyped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-34")
	s := open(t)
	b := s.signedIn(worker)
	long := strings.Repeat("a", settings.LongestText+1)
	p := b.submit(b.open(alerts+"/settings"), "Save changes", "instructions", long, "model", "opus", "new_threads", "true", "auto_replies", "")
	_, shown, err := p.form("Save changes")
	s.Must(err)
	if p.Status != http.StatusBadRequest || shown.Get("instructions") != long || shown.Get("model") != "opus" || shown.Get("new_threads") != "true" || shown.Has("auto_replies") {
		t.Errorf("the form comes back with %d and %.200v", p.Status, shown)
	}
	has(t, "the page", p.text(), "The instructions have 4001 characters; at most 4000 are possible.")
	if now, err := s.Settings.Choices(t.Context(), team, rig.Channel); err != nil || now.Model != "" {
		t.Errorf("stored %+v, %v", now, err)
	}
}

func TestAModelThatIsNoLongerOffered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-22")
	s := open(t)
	_, err := s.DB.Exec(t.Context(), "update channels set model = 'retired', coding_model = 'old'")
	s.Must(err)
	b := s.signedIn(worker)
	p := b.open(alerts + "/settings")
	has(t, "the page", p.text(), "retired (no longer offered)", "old (no longer offered)")
	b.submit(p, "Save changes", "instructions", "Be brief.")
	now, err := s.Settings.Choices(t.Context(), team, rig.Channel)
	s.Must(err)
	if now.Model != "retired" || now.CodingModel != "old" || now.Instructions != "Be brief." {
		t.Errorf("stored %+v", now)
	}
	p = b.submit(b.open(alerts+"/settings"), "Save changes", "model", "opus")
	lacks(t, "the page", p.text(), "retired")
	if now, _ = s.Settings.Choices(t.Context(), team, rig.Channel); now.Model != "opus" || now.CodingModel != "old" {
		t.Errorf("stored %+v", now)
	}
}

func (s *site) assigned() map[string]string {
	s.T.Helper()
	used, err := s.Settings.Assigned(s.T.Context(), team, rig.Channel)
	s.Must(err)
	out := map[string]string{}
	for _, c := range used {
		out[c.Kind] = c.Label
	}
	return out
}

func TestTheToolsOfAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-21")
	s := open(t)
	b := s.signedIn(worker)
	has(t, "without connections the page", b.shown(alerts+"/tools"), "There is no connection a channel could use.")
	one, two, plain := s.forge("One"), s.forge("Two"), s.connect(board, "Board", nil, nil)
	p := b.open(alerts + "/tools")
	has(t, "the page", p.text(), "Forge Reads the forge. None One Two", "Board Board Reads the board.")
	stale := b.submit(p, "Save changes", "kind_forge", one.ID)
	if got := s.assigned(); got["forge"] != "One" || len(got) != 1 {
		t.Errorf("chosen are %v", got)
	}
	_, err := s.Settings.Assign(t.Context(), "somebody else", team, rig.Channel, map[string]string{"forge": two.ID})
	s.Must(err)
	b.submit(stale, "Save changes", "kind_board", plain.ID)
	if got := s.assigned(); got["forge"] != "Two" || got["board"] != "Board" {
		t.Errorf("after a colleague chose another one: %v", got)
	}
	off := false
	_, err = s.Settings.SaveConnection(t.Context(), "test", team, two.ID, forge, settings.Edit{Enabled: &off})
	s.Must(err)
	p = b.open(alerts + "/tools")
	has(t, "the page", p.text(), "Two (turned off)", "Not working: the connection is turned off")
	b.submit(p, "Save changes", "kind_board", "")
	if got := s.assigned(); got["forge"] != "Two" || got["board"] != "" {
		t.Errorf("with a connection turned off: %v", got)
	}
	p = b.open(alerts + "/tools")
	s.Must(s.Settings.DeleteConnection(t.Context(), "test", team, plain.ID))
	p = b.submit(p, "Save changes", "kind_board", plain.ID)
	if p.Status != http.StatusBadRequest || !strings.Contains(p.text(), "This workspace has no board connection") {
		t.Errorf("a connection that is gone: %d %s", p.Status, p.text())
	}
	b.submit(b.open(alerts+"/tools"), "Save changes", "kind_forge", "")
	if got := s.assigned(); len(got) != 0 {
		t.Errorf("after taking all out: %v", got)
	}
}

func TestAChannelSharedWithOthersWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-23")
	s := open(t)
	s.Slack.SetShared(rig.Channel, true)
	s.Must(s.Settings.SeeShared(t.Context(), team, rig.Channel, true))
	b, chief := s.signedIn(worker), s.signedIn(boss)
	const confirm = "Confirm: answer in this shared channel"
	page := b.shown(alerts + "/settings")
	has(t, "the page", page, "Waits for an administrator", "This channel is shared with people outside the workspace. They would read every answer", "The assistant answers nobody here until an administrator confirms the shared channel.")
	lacks(t, "the page of a member", page, confirm)
	if p := b.send(http.MethodPost, alerts, url.Values{"enabled": {"true"}}); p.Status != http.StatusForbidden || !s.channel().Waits() {
		t.Errorf("a member confirms: %d", p.Status)
	}
	p := chief.submit(chief.open(alerts+"/tools"), confirm)
	if p.Path != alerts+"/tools" || s.channel().Waits() {
		t.Errorf("after confirming the page is %s and the channel %+v", p.Path, s.channel())
	}
	lacks(t, "the page", p.text(), "Waits for an administrator")
}

func TestOnlyAnAdministratorChoosesToolsWhereOthersRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-42")
	s := open(t)
	one := s.forge("One")
	s.Slack.SetShared(rig.Channel, true)
	b, chief := s.signedIn(worker), s.signedIn(boss)
	chief.send(http.MethodPost, alerts, url.Values{"enabled": {"false"}})
	chief.send(http.MethodPost, alerts, url.Values{"enabled": {"true"}})
	page := b.open(alerts + "/tools")
	has(t, "the page of a member", page.text(), "only an administrator changes the tools")
	if _, _, err := page.form("Save changes"); err == nil {
		t.Error("the page offers a member to save")
	}
	if p := b.send(http.MethodPost, alerts+"/tools", url.Values{"was_forge": {""}, "kind_forge": {one.ID}}); p.Status != http.StatusForbidden || len(s.assigned()) != 0 {
		t.Errorf("a member gives people outside a tool: %d %v", p.Status, s.assigned())
	}
	chief.submit(chief.open(alerts+"/tools"), "Save changes", "kind_forge", one.ID)
	if got := s.assigned(); got["forge"] != "One" {
		t.Errorf("an administrator chose %v", got)
	}
}

func TestMarkingAndResettingAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-35", "UIX-9")
	s := open(t)
	b, chief := s.signedIn(worker), s.signedIn(boss)
	p := b.submit(b.open(alerts+"/settings"), "Mark as test channel")
	has(t, "the page", p.text(), "Marked as a test channel.")
	if !s.channel().Test {
		t.Error("the channel is no test channel")
	}
	if b.submit(p, "Not a test channel"); s.channel().Test {
		t.Error("the channel is still a test channel")
	}
	lacks(t, "the page of a member", b.shown(alerts+"/settings"), "Reset")
	p = chief.open(alerts + "/settings")
	has(t, "the page", p.text(), "Turns the channel off and deletes its instructions, models, tools, skills, schedules, webhooks, notes and everything else kept for it here. This cannot be undone.")
	if p = chief.submit(p, "Reset channel"); p.Path != base+"/channels" || s.channel().Enabled {
		t.Errorf("after the reset the page is %s and the channel %+v", p.Path, s.channel())
	}
	if p := chief.open(alerts + "/settings"); p.Status != http.StatusNotFound {
		t.Errorf("the page of a channel without settings: %d", p.Status)
	}
	if got := s.Slack.Calls("chat.postMessage"); len(got) != 0 {
		t.Errorf("the settings wrote to Slack: %v", got)
	}
}
