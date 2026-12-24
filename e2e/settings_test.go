package e2e

import (
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func enabled(t *testing.T, w *world.World, channel string) bool {
	t.Helper()
	c, err := w.Settings.Channel(t.Context(), fakeslack.TeamID, channel)
	if err != nil {
		t.Fatal(err)
	}
	return c.Enabled
}

func greetings(w *world.World, channel string) []string {
	var out []string
	for _, m := range w.Slack.Channel(channel) {
		if m.FromApp() && m.ThreadTS == "" {
			out = append(out, m.Text)
		}
	}
	return out
}

func TestAnInvitationTurnsTheChannelOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-7", "SET-11", "SET-33", "SET-34")
	const early, late, again = "C0E2EC0901", "C0E2EC0902", "C0E2EC0903"
	w := world.New(t)
	_, user := w.Channel("elsewhere")
	for _, id := range []string{early, late, again} {
		w.Slack.AddChannel(fakeslack.Channel{ID: id, Name: "new", Members: []string{user}})
	}
	if err := rig.TurnOn(t.Context(), w.Settings, again, "new"); err != nil {
		t.Fatal(err)
	}
	if err := w.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, again); err != nil {
		t.Fatal(err)
	}
	w.Env["ADMIN_PUBLIC_URL"] = publicURL + "/"
	p := w.Start()

	first := w.Say(early, user, "", "STUB_REPLY mentioned first")
	w.Slack.RepeatMention(early, first)
	time.Sleep(time.Second)
	w.Slack.Join(early, user, "")
	w.Slack.Join(early, fakeslack.BotUser, user)
	w.Await(early, first, 1)

	second := w.Say(late, user, "", "STUB_REPLY invited first")
	w.Slack.Join(late, fakeslack.BotUser, "")
	w.Slack.RepeatMention(late, second)
	w.Await(late, second, 1)

	w.Slack.Join(again, fakeslack.BotUser, user)
	p.Until("the greetings", func() bool {
		return len(greetings(w, early)) > 0 && len(greetings(w, late)) > 0 && len(greetings(w, again)) > 0
	})
	w.Slack.Redeliver()
	p.Until("the events to be handled", func() bool { return w.Slack.Unacknowledged() == 0 })
	for channel, start := range map[string]string{early: "Thanks for adding me, <@" + user + ">. I'm on in this channel now", late: "I'm on in this channel now", again: "Thanks for adding me"} {
		if !enabled(t, w, channel) {
			t.Errorf("%s is off", channel)
		}
		got := greetings(w, channel)
		if len(got) != 1 || !strings.HasPrefix(got[0], start) || !strings.Contains(got[0], "• Mention <@"+fakeslack.BotUser+"> with a question.") || !strings.Contains(got[0], "\n• A new channel starts with the tools your admins give to new channels. `!help` shows what else is available. Add or remove tools in the <") ||
			!strings.HasSuffix(got[0], "Add or remove tools in the <"+publicURL+"/workspaces/"+fakeslack.TeamID+"/channels/"+channel+"/tools|channel settings>.") {
			t.Errorf("%s was greeted with %q", channel, got)
		}
		greeting := strings.Join(got, "")
		if !strings.Contains(greeting, "A new channel starts with the tools your admins give to new channels.") {
			t.Errorf("%s is not told which tools a new channel gets: %q", channel, got)
		}
		if !strings.Contains(greeting, "`!help` shows what else is available.") {
			t.Errorf("%s is not pointed to !help for what else there is: %q", channel, got)
		}
	}
	tools, err := w.Settings.Assigned(t.Context(), fakeslack.TeamID, early)
	if err != nil || len(tools) != 1 {
		t.Errorf("the channel starts with the tools %v (%v)", tools, err)
	}
	changes, err := w.Settings.Changes(t.Context(), 100)
	if err != nil {
		t.Fatal(err)
	}
	actors := map[string]string{}
	for _, c := range changes {
		if c.Action == "channel.enable" && c.Actor != rig.Actor {
			actors[c.Target] = c.Actor
		}
	}
	if actors[fakeslack.TeamID+"/"+early] != "slack:"+fakeslack.TeamID+"/"+user || actors[fakeslack.TeamID+"/"+late] != "slack:"+fakeslack.TeamID+"/unknown" {
		t.Errorf("turned on by %v", actors)
	}
}

func TestAnInvitationDoesNotTurnASharedChannelOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-10")
	const channel = "C0E2EC0911"
	w := world.New(t)
	_, user := w.Channel("elsewhere")
	w.Slack.AddChannel(fakeslack.Channel{ID: channel, Name: "partners", Shared: true, Members: []string{user}})
	p := w.Start()
	w.Slack.Join(channel, fakeslack.BotUser, user)
	p.Until("the note", func() bool { return len(greetings(w, channel)) == 1 })
	if got := greetings(w, channel)[0]; !strings.HasPrefix(got, "This channel is shared beyond this workspace, so I stay off here until an administrator") || enabled(t, w, channel) {
		t.Errorf("on=%v, it said %q", enabled(t, w, channel), got)
	}
	if err := w.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: channel, Name: "partners", Shared: true}); err != nil {
		t.Fatal(err)
	}
	w.Slack.Join(channel, fakeslack.BotUser, user)
	handled := 0
	p.Until("the second invitation to be handled", func() bool {
		if err := w.DB.QueryRow(t.Context(), "select count(*) from slack_events where handled_at is not null and id like 'joined:%'").Scan(&handled); err != nil {
			t.Fatal(err)
		}
		return handled == 2
	})
	if got := greetings(w, channel); len(got) != 1 {
		t.Errorf("in a channel that is on it said %q", got)
	}
}

func TestAMentionWaitsShortlyForTheInvitation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-25")
	const channel = "C0E2EC0921"
	w := world.New(t)
	_, user := w.Channel("elsewhere")
	w.Slack.AddChannel(fakeslack.Channel{ID: channel, Name: "off", Members: []string{fakeslack.BotUser, user}})
	p := w.Start()
	root := w.Say(channel, user, "", "STUB_REPLY nobody turned me on")
	var waited float64
	p.Until("the refusal", func() bool {
		return w.DB.QueryRow(t.Context(), "select extract(epoch from handled_at - received_at) from slack_events where id = $1 and handled_at is not null",
			"mention:"+fakeslack.TeamID+":"+channel+":"+root).Scan(&waited) == nil && len(w.Slack.Ephemerals(user)) == 1
	})
	if waited < 3 || waited > patience.For(4500*time.Millisecond).Seconds() {
		t.Errorf("the mention waited %.1f seconds", waited)
	}
	if got := w.Answers(channel, root); len(got) != 0 {
		t.Errorf("it answered in a channel that is off: %q", got[0].Plain())
	}
}
