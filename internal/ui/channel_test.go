package ui

import (
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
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

func (s *site) ignored(bot, name string, times int) {
	s.T.Helper()
	for n := range times {
		sent := s.Clock.Now().Add(-time.Duration(n) * time.Second)
		s.Must(s.Settings.RecordIgnoredBot(s.T.Context(), team, rig.Channel, bot, name, fmt.Sprintf("%d.%06d", sent.Unix(), n), s.Clock.Now()))
	}
}

func (s *site) nameless(bot string) {
	s.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "bots.info" && p.Get("bot") == bot {
			return &fakeslack.Fault{Error: "bot_not_found"}
		}
		return nil
	})
}

func TestIgnoredBotsOfAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-55", "UIX-57", "UIX-9", "UIX-32")
	s := open(t)
	moment := time.Date(2026, 3, 2, 12, 0, 0, 0, time.UTC)
	s.Clock.StopAt(time.Now())
	chief := s.signedIn(boss)
	const path, button = alerts + "/settings", "Trust in this channel"
	lacks(t, "without an ignored bot the page", chief.shown(path), "Ignored bots", button)

	s.Clock.StopAt(moment)
	s.nameless("B0123456781")
	s.ignored("B0123456781", hostile, 1)
	s.ignored("B0123456789", "Recorded", 1234)
	s.Clock.Advance(time.Hour)
	chief = s.signedIn(boss)
	b := s.signedIn(worker)
	_, err := s.Settings.SaveTrustedBots(t.Context(), "test", team, []settings.TrustedBot{{BotID: "B0123456789", Channels: []string{"C0E2EC0009"}}})
	s.Must(err)
	page := b.open(path)
	for who, text := range map[string]string{"a member": page.text(), "an administrator": chief.shown(path)} {
		has(t, "the page of "+who, text, "Ignored bots", "bot B0123456789 B0123456789 · approx. 1,234 ignored messages · last seen 2026-03-02 12:00 UTC",
			hostile+" B0123456781 · approx. 1 ignored message · last seen 2026-03-02 12:00 UTC")
	}
	has(t, "the page of a member", page.text(), "Only members of this channel can change its trusted bots. Your account has a password")
	lacks(t, "the page of a member", page.text(), button)
	lacks(t, "the page of a member", page.Body, "/trusted-bots")
	trust := func(b *browser, bot string) page_ {
		return b.follow(b.send(http.MethodPost, alerts+"/trusted-bots", url.Values{"bot": {bot}}))
	}
	if p := trust(b, "B0123456789"); p.Status != http.StatusForbidden {
		t.Errorf("a member trusts a bot: %d", p.Status)
	}
	trusted := func(want ...string) {
		t.Helper()
		bots, err := s.Settings.TrustedBots(t.Context(), team)
		s.Must(err)
		var got []string
		for _, b := range bots {
			got = append(got, b.BotID+" in "+strings.Join(b.Channels, " "))
		}
		if !slices.Equal(got, want) {
			t.Errorf("trusted are %q, want %q", got, want)
		}
	}
	trusted("B0123456789 in C0E2EC0009")

	action, fields, err := chief.open(path).form(button)
	s.Must(err)
	if action != alerts+"/trusted-bots" || len(fields) != 1 {
		t.Fatalf("the button sends %v to %s", fields, action)
	}
	p := trust(chief, "B0123456789")
	has(t, "the page", p.text(), "Trusted bot added for this channel.", "Ignored bots")
	has(t, "the page", p.text(), "Trusted bots", "bot B0123456789 B0123456789 Stop trusting")
	lacks(t, "the page", p.text(), "B0123456789 · approx.")
	trusted("B0123456789 in " + rig.Channel + " C0E2EC0009")
	if c := s.latest(); c.Actor != boss || c.Action != "workspace.trustedBots" {
		t.Errorf("recorded %+v", c)
	}
	has(t, "the page", trust(chief, "B0123456789").text(), "That bot is already trusted here.")
	p = trust(chief, "nonsense")
	has(t, "the page", p.text(), "is no bot ID")
	if p.Status != http.StatusBadRequest {
		t.Errorf("a wrong bot: %d", p.Status)
	}
	if p := chief.send(http.MethodPost, base+"/channels/C0E2EC0009/trusted-bots", url.Values{"bot": {"B0123456781"}}); p.Status != http.StatusNotFound {
		t.Errorf("an unknown channel: %d", p.Status)
	}
	p = chief.submit(chief.open(path), button)
	lacks(t, "the page", p.text(), "Ignored bots", button)
	trusted("B0123456781 in "+rig.Channel, "B0123456789 in "+rig.Channel+" C0E2EC0009")

	p = chief.follow(chief.send(http.MethodPost, alerts+"/trusted-bots/B0123456789/delete", nil))
	has(t, "the page", p.text(), "That bot is no longer trusted in this channel.")
	trusted("B0123456781 in "+rig.Channel, "B0123456789 in C0E2EC0009")
	lacks(t, "the page", p.text(), "B0123456789")
	_, err = s.Settings.SaveTrustedBots(t.Context(), "test", team, []settings.TrustedBot{{BotID: "B0123456789", Everywhere: true}})
	s.Must(err)
	p = chief.open(path)
	has(t, "the page", p.text(), "bot B0123456789 B0123456789 · trusted in all channels by an administrator")
	lacks(t, "the page", p.text(), "Stop trusting")
	has(t, "the page", chief.follow(chief.send(http.MethodPost, alerts+"/trusted-bots/B0123456789/delete", nil)).text(), "Nothing changed.")
	trusted("B0123456789 in ")
}

func TestWhoTrustsABotInAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-56", "UIX-9")
	s := open(t)
	const path, bot, other = alerts + "/settings", "B0123456789", "B0123456781"
	s.Clock.StopAt(time.Now())
	b, withPassword := s.colleague(), s.signedIn(worker)
	s.ignored(bot, "Alerts", 1)
	s.ignored(other, "Builds", 1)
	p := b.follow(b.send(http.MethodPost, alerts+"/trusted-bots", url.Values{"bot": {bot}}))
	has(t, "the page of a member", p.text(), "Trusted bot added for this channel.", "Stop trusting", "Trust in this channel")
	if c := s.latest(); c.Actor != "sso:colleague@example.com" || c.Action != "workspace.trustedBots" {
		t.Errorf("recorded %+v", c)
	}
	before := s.latest().ID
	refused := func(what string, b *browser, status int, why string) {
		t.Helper()
		p := b.open(path).text()
		has(t, what, p, bot, other, why)
		lacks(t, what, p, "Stop trusting", "Trust in this channel")
		for to, form := range map[string]url.Values{"/trusted-bots": {"bot": {other}}, "/trusted-bots/" + bot + "/delete": nil} {
			if p := b.send(http.MethodPost, alerts+to, form); p.Status != status || !strings.Contains(p.text(), why) {
				t.Errorf("%s: %s answers %d %s", what, to, p.Status, p.text())
			}
		}
		if now := s.latest(); now.ID != before {
			t.Errorf("%s: something was changed: %+v", what, now)
		}
	}
	const inside = "Only members of this channel can change its trusted bots. "
	refused("a password account", withPassword, http.StatusForbidden, inside+"Your account has a password and no e-mail address")
	account := fakeslack.User{ID: rig.Colleague, Name: "colleague", Email: "colleague@example.com"}
	guest := account
	guest.Guest = true
	s.Slack.AddUser(guest)
	refused("a guest", b, http.StatusForbidden, "Only full members of the Slack workspace can add or remove trusted bots, not Slack guests.")
	s.Slack.AddUser(account)
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
	refused("somebody who left", b, http.StatusForbidden, inside+"You are not in it.")
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester, rig.Colleague)
	s.Slack.SetShared(rig.Channel, true)
	refused("in a shared channel", b, http.StatusForbidden, "Only administrators can add or remove trusted bots in a channel shared beyond the workspace.")
	s.Slack.SetShared(rig.Channel, false)
	s.failing("conversations.members")
	refused("while Slack fails", b, http.StatusBadGateway, inside+"Slack does not say whether you are one (missing_scope). Try again later.")
	s.Slack.SetFault(nil)
	p = b.follow(b.send(http.MethodPost, alerts+"/trusted-bots/"+bot+"/delete", nil))
	has(t, "the page of a member", p.text(), "That bot is no longer trusted in this channel.")
}
