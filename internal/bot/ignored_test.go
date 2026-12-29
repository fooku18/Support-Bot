package bot_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/spec"
)

const stranger = "B0E2EOTHER"

func ignored(r *rig.Rig) []string {
	r.T.Helper()
	list, err := r.Settings.IgnoredBots(context.Background(), fakeslack.TeamID, rig.Channel, r.Clock.Now().Add(-settings.KeptIgnoredBots))
	r.Must(err)
	out := []string{}
	for _, i := range list {
		out = append(out, fmt.Sprintf("%s %s %d", i.BotID, i.BotName, i.SeenCount))
	}
	return out
}

func recorded(r *rig.Rig, what string, want ...string) {
	r.T.Helper()
	rig.Eventually(r.T, fmt.Sprintf("%s: %q", what, want), func() bool { return slices.Equal(ignored(r), want) })
}

func TestTheBotRemembersWhomItIgnored(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-35")
	b := newBench(t)
	b.trust(alerts)
	b.app(stranger, "", "a new message where they are off")
	b.Slack.Send(fakeslack.Draft{User: fakeslack.BotUser, BotID: fakeslack.BotID, Channel: rig.Channel, Text: "my own"})
	root := b.finished("fine")
	b.app(alerts, root, "thanks")
	b.app(stranger, root, "a secret in a thread")
	recorded(b.Rig, "a reply", stranger+" Alerts 1")
	b.app(stranger, "", "<@"+fakeslack.BotUser+"> a secret mention")
	recorded(b.Rig, "a mention", stranger+" Alerts 2")
	b.answersNewMessages("")
	b.app(stranger, "", "a new secret")
	recorded(b.Rig, "a new message", stranger+" Alerts 3")
	b.handled()
	if n := b.Count("select count(*) from ignored_bots i where i::text like '%secret%'"); n != 0 {
		t.Error("the text of a message is stored")
	}
	if n := b.Count("select count(*) from ignored_bots"); n != 1 {
		t.Errorf("%d bots are recorded", n)
	}
}

type intake struct {
	*rig.Rig
	bot *bot.Bot
	ctx context.Context
}

func newIntake(t *testing.T) *intake {
	t.Helper()
	r := rig.New(t)
	ctx, stop := context.WithCancel(context.Background())
	i := &intake{r, bot.New(ctx, bot.Config{DB: r.DB, Settings: r.Settings, Guard: r.Guard, Log: r.Log, Now: r.Clock.Now}), ctx}
	t.Cleanup(func() {
		stop()
		i.bot.Wait()
	})
	return i
}

func (i *intake) record() {
	i.T.Helper()
	ctx, stop := context.WithCancel(i.ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		i.bot.RecordIgnored(ctx)
	}()
	i.T.Cleanup(func() {
		stop()
		<-done
	})
}

func (i *intake) receives(kind, id, name, thread, ts string) error {
	i.T.Helper()
	event := map[string]any{"type": kind, "bot_id": id, "username": name, "channel": rig.Channel, "text": "hello", "thread_ts": thread, "ts": ts}
	payload, err := json.Marshal(map[string]any{"team_id": fakeslack.TeamID, "event": event})
	i.Must(err)
	_, err = i.bot.Receive(i.ctx, slackapi.Envelope{Type: "events_api", Payload: payload})
	return err
}

func at(moment time.Time) string {
	return fmt.Sprintf("%d.%06d", moment.Unix(), moment.Nanosecond()/1000)
}

func TestARecordedBotWasIgnoredWhereTheBotWorks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-35")
	now := time.Now().Truncate(time.Second)
	for _, kind := range []string{"message", "app_mention"} {
		i := newIntake(t)
		i.Clock.StopAt(now)
		thread := i.Ask(rig.Requester, "", "go")
		i.Begin(thread)
		on := func() { i.Must(rig.TurnOn(t.Context(), i.Settings, rig.Channel, "alerts")) }
		off := func() { i.Must(i.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel)) }
		off()
		i.Must(i.receives(kind, "B0E2EFIRST", "", thread.Thread, at(now)))
		on()
		i.Must(i.receives(kind, stranger, "Builds", thread.Thread, at(now)))
		i.record()
		recorded(i.Rig, "after "+kind+" in a channel that was off", stranger+" Builds 1")
	}
}

func TestIgnoredMessagesArriveInAnyOrder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-35")
	i := newIntake(t)
	now := time.Now().Truncate(time.Second)
	i.Clock.StopAt(now)
	i.Must(i.receives("app_mention", stranger, "New name", "", at(now.Add(2*time.Second))))
	i.Clock.Advance(time.Second)
	i.Must(i.receives("app_mention", stranger, "Old name", "", at(now.Add(time.Second))))
	i.Clock.Advance(2 * time.Second)
	i.Must(i.receives("app_mention", stranger, "New name", "", at(now.Add(2*time.Second))))
	i.Must(i.receives("app_mention", alerts, "", "", at(now)))
	i.record()
	recorded(i.Rig, "both", stranger+" New name 2", alerts+"  1")
}

func TestAStormOfIgnoredBotsHoldsUpNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-35", "RUN-3")
	i := newIntake(t)
	now := time.Now()
	for n := range 70 {
		i.Must(i.receives("app_mention", stranger, "Builds", "", at(now.Add(time.Duration(n)*time.Millisecond))))
	}
	if n := strings.Count(i.Logged(), "queue_full"); n != 6 {
		t.Errorf("%d sightings did not fit into the queue, want 6", n)
	}
	i.record()
	recorded(i.Rig, "what fitted", stranger+" Builds 64")

	_, err := i.DB.Exec(t.Context(), "alter table ignored_bots rename to elsewhere")
	i.Must(err)
	i.Must(i.receives("app_mention", stranger, "Builds", "", at(now)))
	rig.Eventually(t, "a line in the log", func() bool { return strings.Contains(i.Logged(), `msg="ignored bot not recorded" bot=`+stranger) })
	_, err = i.DB.Exec(t.Context(), "alter table elsewhere rename to ignored_bots")
	i.Must(err)
	i.Must(i.receives("app_mention", alerts, "", "", at(now)))
	rig.Eventually(t, "the next bot", func() bool { return len(ignored(i.Rig)) == 2 })

	_, err = i.DB.Exec(t.Context(), "alter table trusted_bots rename to hidden; create view trusted_bots as select team_id, bot_id, 1 / length('') = 1 as everywhere, channels from hidden")
	i.Must(err)
	if err := i.receives("app_mention", stranger, "Builds", "", at(now)); err == nil {
		t.Error("a message is acknowledged although nobody knows whether its sender is trusted")
	}
}

func (b *bench) ignores(bots ...string) {
	b.T.Helper()
	for n, name := range bots {
		sent := b.Clock.Now().Add(-time.Duration(n) * time.Minute)
		b.Must(b.Settings.RecordIgnoredBot(b.T.Context(), fakeslack.TeamID, rig.Channel, fmt.Sprintf("B0E2E0000%d", n), name, at(sent), b.Clock.Now()))
	}
}

const (
	ignoredHere = "Recently ignored bots that are not trusted here: "
	trustThem   = ". Channel members can trust them in full settings (not guests)."
)

func TestConfigNamesIgnoredBots(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-48", "CMD-9")
	b := newBench(t)
	_, before := b.configure(rig.Requester, "")
	if strings.Contains(before.Plain(), "gnored") {
		t.Errorf("without an ignored bot: %s", before.Plain())
	}
	b.assign("slack")
	_, err := b.DB.Exec(t.Context(), "update connections set problem = 'refused'")
	b.Must(err)
	b.ignores("Build & deploy", "<!channel>", "", "<@"+rig.Requester+">", "five")
	_, entry := b.configure(rig.Requester, "")
	all := ignoredHere + "Build & deploy (B0E2E00000), <!channel> (B0E2E00001), B0E2E00002, <@" + rig.Requester + "> (B0E2E00003), five (B0E2E00004)"
	check := func(entry fakeslack.Ephemeral, want string) {
		t.Helper()
		escaped := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(want)
		if !strings.HasSuffix(entry.Text, "\n⚠ 1 tool is not working: Slack\n"+escaped) {
			t.Errorf("the notification says %q, want %q at its end", entry.Text, escaped)
		}
		var blocks []struct {
			Type     string
			Elements []struct{ Type, Text any }
		}
		b.Must(json.Unmarshal(entry.Blocks, &blocks))
		if len(blocks) != 5 || blocks[1].Elements[0].Text != "⚠ 1 tool is not working: Slack" || blocks[2].Elements[0].Text != want || blocks[2].Elements[0].Type != "plain_text" || blocks[3].Type != "actions" {
			t.Errorf("the note is %s, want %q as its third part", entry.Blocks, want)
		}
	}
	check(entry, all+trustThem)
	b.ignores("Build & deploy", "<!channel>", "", "<@"+rig.Requester+">", "five", "six", "seven")
	_, entry = b.configure(rig.Requester, "")
	check(entry, all+" and 2 more"+trustThem)

	b.Clock.Advance(settings.KeptIgnoredBots)
	_, entry = b.configure(rig.Requester, "")
	if strings.Contains(entry.Plain()+entry.Text, "gnored") {
		t.Errorf("a month later: %s", entry.Plain())
	}
}

func TestConfigSendsNobodyToSettingsPagesThatAreOff(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-48")
	b := newBench(t)
	b.stop()
	b.add = func(all *bot.Bot) { all.PublicURL = "" }
	b.start(run.Standard)
	b.ignores("Builds")
	_, entry := b.configure(rig.Requester, "")
	want := ignoredHere + "Builds (B0E2E00000). An operator must enable the settings pages before anyone can trust them."
	if !strings.HasSuffix(entry.Text, "\n"+want) || !strings.Contains(string(entry.Blocks), want) || strings.Contains(entry.Text+string(entry.Blocks), "full settings") {
		t.Errorf("told %q with %s, want %q", entry.Text, entry.Blocks, want)
	}
}

func TestALateConfigNamesNoIgnoredBotsInASharedChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-49")
	for what, c := range map[string]struct {
		flags          map[string]any
		restart, shown bool
	}{
		"still ours":               {map[string]any{}, false, true},
		"still ours after restart": {map[string]any{}, true, true},
		"shared":                   {map[string]any{"is_ext_shared": true}, false, false},
		"shared after a restart":   {map[string]any{"is_ext_shared": true}, true, false},
		"no word about sharing":    {map[string]any{"is_ext_shared": nil}, false, false},
	} {
		t.Run(what, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.ignores("Builds")
			b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method == "chat.postEphemeral" {
					return &fakeslack.Fault{RetryAfter: 1}
				}
				return nil
			})
			b.Mention(rig.Requester, "", "!config")
			rig.Eventually(t, "a note that Slack puts off", func() bool { return len(b.Slack.Calls("chat.postEphemeral")) > 0 })
			if c.restart {
				b.stop()
			}
			b.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Members: []string{fakeslack.BotUser, rig.Requester}, Flags: c.flags})
			if !c.shown {
				b.Must(b.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
			}
			b.Clock.Advance(time.Minute)
			b.Slack.SetFault(nil)
			if c.restart {
				b.start(run.Standard)
			}
			told := b.Told(rig.Requester, "I answer mentions")
			if shown := strings.Contains(told.Text, "Builds") && strings.Contains(string(told.Blocks), "Builds"); shown != c.shown || !shown && strings.Contains(told.Text+string(told.Blocks), "Builds") {
				t.Errorf("the bots are shown: %v, want %v: %s %s", shown, c.shown, told.Text, told.Blocks)
			}
		})
	}
}
