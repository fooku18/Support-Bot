package settings_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	stranger  = "B0000000001"
	elsewhere = "C0000000002"
)

var noon = time.Date(2026, 3, 2, 12, 0, 0, 0, time.UTC)

func stamp(at time.Time) string { return fmt.Sprintf("%d.%06d", at.Unix(), at.Nanosecond()/1000) }

func (b bench) see(in, bot, name, ts string, now time.Time) {
	b.Helper()
	b.must(b.RecordIgnoredBot(b.Context(), team, in, bot, name, ts, now))
}

func (b bench) ignored(in string, now time.Time) []string {
	b.Helper()
	list, err := b.IgnoredBots(b.Context(), team, in, now.Add(-settings.KeptIgnoredBots))
	b.must(err)
	out := []string{}
	for _, i := range list {
		out = append(out, fmt.Sprintf("%s %q %s %d", i.BotID, i.BotName, i.LastSeenAt.UTC().Format("01-02 15:04:05"), i.SeenCount))
	}
	return out
}

func (b bench) stored() (n int) {
	b.Helper()
	b.must(b.db.QueryRow(b.Context(), "select count(*) from ignored_bots").Scan(&n))
	return n
}

func (b bench) trustEverywhere(bots ...string) {
	b.Helper()
	var list []settings.TrustedBot
	for _, id := range bots {
		list = append(list, settings.TrustedBot{BotID: id, Everywhere: true})
	}
	_, err := b.SaveTrustedBots(b.Context(), admin, team, list)
	b.must(err)
}

func TestWhatIsKeptOfAnIgnoredBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-35")
	b := newBench(t)
	b.turnOn(channel)
	b.turnOn(elsewhere)
	b.must(b.TurnOff(t.Context(), admin, team, elsewhere))
	b.trustEverywhere("B0000000009")
	for _, c := range []struct {
		channel, bot     string
		trusted, enabled bool
	}{{channel, stranger, false, true}, {elsewhere, stranger, false, false}, {"C0000000003", stranger, false, false}, {channel, "B0000000009", true, true}, {elsewhere, "B0000000009", true, false}} {
		trusted, enabled, err := b.BotAccess(t.Context(), team, c.channel, c.bot)
		b.must(err)
		b.equal(c.bot+" in "+c.channel, []bool{trusted, enabled}, []bool{c.trusted, c.enabled})
	}
	for in, bot := range map[string]string{channel: paired.BotID, elsewhere: stranger, "C0000000003": stranger} {
		b.see(in, bot, "x", stamp(noon), noon)
	}
	for _, bot := range []string{"B0000000009", "U0000000001", "", "B" + strings.Repeat("0", 30)} {
		b.see(channel, bot, "x", stamp(noon), noon)
	}
	b.must(b.RecordIgnoredBot(t.Context(), "T0000000009", channel, stranger, "x", stamp(noon), noon))
	b.equal("recorded", b.stored(), 0)

	b.see(channel, stranger, "  Build\n\t bot\x00\x07 <!channel>  ", stamp(noon), noon.Add(time.Second))
	b.equal("recorded", b.ignored(channel, noon), []string{`B0000000001 "Build bot <!channel>" 03-02 12:00:00 1`})
	b.see(channel, stranger, "Another", stamp(noon), noon.Add(time.Minute))
	b.equal("delivered twice", b.ignored(channel, noon), []string{`B0000000001 "Build bot <!channel>" 03-02 12:00:00 1`})
	b.see(channel, stranger, "", stamp(noon.Add(time.Minute)), noon.Add(time.Minute))
	b.equal("without a name", b.ignored(channel, noon), []string{`B0000000001 "Build bot <!channel>" 03-02 12:01:00 2`})
	b.see(channel, stranger, strings.Repeat("🦊", 79)+" and more", "nonsense", noon.Add(2*time.Minute))
	b.equal("with a wrong time and a long name", b.ignored(channel, noon), []string{fmt.Sprintf("B0000000001 %q 03-02 12:02:00 3", strings.Repeat("🦊", 79))})
	b.see(channel, "B0000000002", "", "", noon)
	b.equal("a bot without a name", b.ignored(channel, noon)[1], `B0000000002 "" 03-02 12:00:00 1`)
}

func TestIgnoredMessagesInAnyOrder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-35")
	b := newBench(t)
	b.turnOn(channel)
	late, early := noon.Add(2*time.Second), noon.Add(time.Second)
	b.see(channel, stranger, "New name", stamp(late), noon)
	b.equal("sent by a clock that is ahead", b.ignored(channel, noon), []string{`B0000000001 "New name" 03-02 12:00:00 1`})
	b.see(channel, stranger, "Old name", stamp(early), noon.Add(time.Second))
	b.equal("an earlier message that came later", b.ignored(channel, noon), []string{`B0000000001 "New name" 03-02 12:00:01 2`})
	b.see(channel, stranger, "New name", stamp(late), noon.Add(3*time.Second))
	b.equal("the later message once more", b.ignored(channel, noon), []string{`B0000000001 "New name" 03-02 12:00:01 2`})

	b.see(channel, "B0000000002", "", stamp(late), late)
	b.see(channel, "B0000000002", "Old name", stamp(early), late)
	b.equal("the name of an earlier message, when the later one had none", b.ignored(channel, noon)[0], `B0000000002 "Old name" 03-02 12:00:02 2`)
	b.see(channel, "B0000000002", "Older name", "", noon)
	b.equal("an earlier message without its time", b.ignored(channel, noon)[0], `B0000000002 "Old name" 03-02 12:00:02 3`)
}

func TestAChannelKeepsTwentyIgnoredBots(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-36")
	b := newBench(t)
	b.turnOn(channel)
	b.turnOn(elsewhere)
	b.see(elsewhere, stranger, "", stamp(noon.Add(-time.Hour)), noon)
	b.see(channel, "B0000000099", "", stamp(noon.Add(time.Hour)), noon.Add(time.Hour))
	want := []string{`B0000000099 "" 03-02 13:00:00 1`}
	for i := range 22 {
		b.see(channel, fmt.Sprintf("B00000000%02d", i), "", stamp(noon.Add(time.Duration(i)*time.Second)), noon.Add(time.Minute))
	}
	for i := 21; i > 2; i-- {
		want = append(want, fmt.Sprintf(`B00000000%02d "" 03-02 12:00:%02d 1`, i, i))
	}
	b.equal("kept", b.ignored(channel, noon), want)
	b.equal("stored in both channels", b.stored(), 21)
}

func TestIgnoredBotsExpire(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-37")
	b := newBench(t)
	b.turnOn(channel)
	b.see(channel, stranger, "Old", stamp(noon), noon)
	b.see(channel, stranger, "Old", stamp(noon.Add(time.Second)), noon.Add(time.Second))
	b.see(channel, "B0000000002", "", stamp(noon.Add(time.Hour)), noon.Add(time.Hour))
	later := noon.Add(settings.KeptIgnoredBots + time.Minute)
	b.equal("a month later", b.ignored(channel, later), []string{`B0000000002 "" 03-02 13:00:00 1`})
	b.see(channel, "B0000000003", "", stamp(noon), later)
	b.equal("stored after a message that is a month old", b.stored(), 2)
	b.see(channel, stranger, "New", stamp(later), later)
	b.equal("seen again", b.ignored(channel, later), []string{`B0000000001 "New" 04-01 12:01:00 1`, `B0000000002 "" 03-02 13:00:00 1`})
	b.must(settings.ForgetIgnoredBots(t.Context(), b.db, later))
	b.equal("stored after the cleanup", b.stored(), 2)
	b.must(settings.ForgetIgnoredBots(t.Context(), b.db, later.Add(time.Hour)))
	b.equal("stored after the next cleanup", b.stored(), 1)
	b.must(b.ResetChannel(t.Context(), admin, team, channel))
	b.equal("stored after a reset", b.stored(), 0)
	b.turnOn(channel)
	b.see(channel, stranger, "", stamp(later), later)
	b.must(b.RemoveWorkspace(t.Context(), admin, team))
	b.equal("stored without the workspace", b.stored(), 0)
}

func TestTrustingAnIgnoredBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-38", "SET-20", "SET-23")
	b := newBench(t)
	everywhere := []string{stranger, "B0000000002", "B0000000003"}
	for _, in := range []string{channel, elsewhere} {
		b.turnOn(in)
		for _, bot := range everywhere {
			b.see(in, bot, "", stamp(noon), noon)
		}
	}
	left := func(when string, here, there int) {
		t.Helper()
		b.equal(when, []int{len(b.ignored(channel, noon)), len(b.ignored(elsewhere, noon)), b.stored()}, []int{here, there, here + there})
	}
	trust := func(in, bot string, changes bool, want ...settings.TrustedBot) {
		t.Helper()
		changed, err := b.TrustBotInChannel(t.Context(), admin, team, in, bot)
		b.must(err)
		b.equal("a change", changed, changes)
		now, err := b.TrustedBots(t.Context(), team)
		b.must(err)
		b.equal("trusted", now, want)
	}
	first := settings.TrustedBot{BotID: stranger, Channels: []string{channel}}
	trust(channel, stranger, true, first)
	left("trusted in one channel", 2, 3)
	first.Channels = []string{elsewhere, channel}
	trust(elsewhere, stranger, true, first)
	left("trusted in the other one too", 2, 2)
	latest, err := b.Changes(t.Context(), 1)
	b.must(err)
	b.equal("recorded", latest[0].Actor+" "+latest[0].Action+" "+string(latest[0].Detail),
		admin+` workspace.trustedBots {"to": [{"botId": "B0000000001", "channels": ["C0000000002", "C0123456789"], "everywhere": false}], "from": [{"botId": "B0000000001", "channels": ["C0123456789"], "everywhere": false}]}`)
	trust(elsewhere, stranger, false, first)
	second := settings.TrustedBot{BotID: "B0000000002", Channels: []string{}, Everywhere: true}
	_, err = b.EditTrustedBots(t.Context(), admin, team, func(now []settings.TrustedBot) []settings.TrustedBot { return append(now, second) })
	b.must(err)
	left("trusted everywhere", 1, 1)
	trust(channel, "B0000000002", false, first, second)
	now, err := b.Changes(t.Context(), 1)
	b.must(err)
	b.equal("changes recorded since", now[0].ID, latest[0].ID+1)

	_, err = b.TrustBotInChannel(t.Context(), admin, team, "C0000000009", "B0000000003")
	b.equal("an unknown channel", errors.Is(err, db.ErrNotFound), true)
	for bot, words := range map[string]string{paired.BotID: "itself", "U0000000001": "no bot ID"} {
		_, err = b.TrustBotInChannel(t.Context(), admin, team, channel, bot)
		b.refused(err, words)
	}
	var many []string
	for i := range 100 {
		many = append(many, fmt.Sprintf("B0001%05d", i))
	}
	b.trustEverywhere(many...)
	_, err = b.TrustBotInChannel(t.Context(), admin, team, channel, "B0000000003")
	b.refused(err, "at most 100 bots")
	left("after what was refused", 1, 1)
}

func TestEndingTheTrustInABotInOneChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-39")
	b := newBench(t)
	const elsewhere = "C0000000002"
	everywhere := settings.TrustedBot{BotID: "B0000000002", Channels: []string{}, Everywhere: true}
	_, err := b.SaveTrustedBots(t.Context(), admin, team, []settings.TrustedBot{{BotID: stranger, Channels: []string{channel, elsewhere}}, everywhere})
	b.must(err)
	end := func(in, bot string, changes bool, want ...settings.TrustedBot) {
		t.Helper()
		changed, err := b.DistrustBotInChannel(t.Context(), admin, team, in, bot)
		b.must(err)
		b.equal("a change", changed, changes)
		now, err := b.TrustedBots(t.Context(), team)
		b.must(err)
		b.equal("trusted", now, want)
	}
	left := settings.TrustedBot{BotID: stranger, Channels: []string{elsewhere}}
	end(channel, stranger, true, left, everywhere)
	latest, err := b.Changes(t.Context(), 1)
	b.must(err)
	b.equal("recorded", latest[0].Actor+" "+latest[0].Action, admin+" workspace.trustedBots")
	end(channel, stranger, false, left, everywhere)
	end(channel, everywhere.BotID, false, left, everywhere)
	end(channel, "B0000000003", false, left, everywhere)
	end(elsewhere, stranger, true, everywhere)
}

func busy(err error) bool {
	e, ok := errors.AsType[*pgconn.PgError](err)
	return ok && e.Code == "55P03"
}

func TestABotThatIsTrustedWhileItIsRecorded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-38", "SET-35")
	b := newBench(t)
	b.turnOn(channel)
	b.must(b.db.Tx(t.Context(), func(tx pgx.Tx) error {
		_, err := tx.Exec(t.Context(), "select 1 from workspaces where team_id = $1 for update", team)
		b.must(err)
		if err := b.RecordIgnoredBot(t.Context(), team, channel, stranger, "", stamp(noon), noon); !busy(err) {
			t.Errorf("while the settings are changed, recording ends with %v", err)
		}
		return nil
	}))
	var all sync.WaitGroup
	problems := make(chan error, 200)
	for i := range 4 {
		all.Go(func() {
			for n := range 20 {
				at := noon.Add(time.Duration(i*20+n) * time.Second)
				problems <- b.RecordIgnoredBot(context.WithoutCancel(t.Context()), team, channel, fmt.Sprintf("B000000000%d", n%4), "", stamp(at), at)
			}
		})
	}
	all.Go(func() {
		for n := range 4 {
			_, err := b.TrustBotInChannel(context.WithoutCancel(t.Context()), admin, team, channel, fmt.Sprintf("B000000000%d", n))
			problems <- err
		}
	})
	all.Go(func() {
		for range 4 {
			problems <- errors.Join(b.ResetChannel(context.WithoutCancel(t.Context()), admin, team, channel), b.TurnOn(context.WithoutCancel(t.Context()), admin, settings.Place{TeamID: team, ChannelID: channel, Name: "alerts"}))
		}
	})
	all.Wait()
	close(problems)
	for err := range problems {
		if err != nil && !busy(err) && !errors.Is(err, db.ErrNotFound) {
			t.Errorf("at the same time: %v", err)
		}
	}
	trusted, err := b.TrustedBots(t.Context(), team)
	b.must(err)
	for _, bot := range trusted {
		var kept bool
		b.must(b.db.QueryRow(t.Context(), "select exists (select 1 from ignored_bots where bot_id = $1)", bot.BotID).Scan(&kept))
		b.equal(bot.BotID+" is still among the ignored", kept, false)
	}
	if slices.ContainsFunc(b.ignored(channel, noon), func(line string) bool { return strings.HasPrefix(line, paired.BotID) }) {
		t.Error("the bot ignores itself")
	}
}
