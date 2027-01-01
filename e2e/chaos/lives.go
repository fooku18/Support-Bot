package chaos

import (
	"context"
	"fmt"
	"math/rand/v2"
	"regexp"
	"slices"
	"strings"
	"time"

	"lumi/e2e/fakeslack"
)

type life struct {
	*Storm
	number  int
	roll    *rand.Rand
	channel string
	other   string
	people  [2]string
	thread  string
	threads int
	tokens  int
}

func (l *life) token() string {
	l.tokens++
	return fmt.Sprintf("tok-%d-%d-%d.", l.number, l.threads, l.tokens)
}

func (l *life) live(ctx context.Context) {
	for ctx.Err() == nil {
		l.threads++
		l.thread = ""
		l.ask(ctx, l.people[0])
		if l.roll.IntN(2) == 0 {
			l.steer(ctx)
		}
		for range 2 + l.roll.IntN(8) {
			l.rest(ctx)
			if ctx.Err() != nil {
				return
			}
			l.step(ctx)
		}
		l.quiet(ctx, 6*time.Second)
	}
}

func (l *life) steer(ctx context.Context) {
	l.await(ctx, 3*time.Second, func() bool {
		tag, err := l.w.DB.Exec(ctx, "update conversations set steered = true where channel_id = $1 and thread_ts = $2", l.channel, l.thread)
		return err == nil && tag.RowsAffected() > 0
	})
	l.ledger.note(l.thread, "everybody steers from now on")
}

func (l *life) rest(ctx context.Context) {
	switch l.roll.IntN(4) {
	case 0:
	case 1:
		l.quiet(ctx, 8*time.Second)
	default:
		l.await(ctx, time.Duration(l.roll.IntN(2500))*time.Millisecond, func() bool { return false })
	}
}

func (l *life) quiet(ctx context.Context, d time.Duration) {
	l.await(ctx, d, func() bool {
		var open bool
		err := l.w.DB.QueryRow(ctx, `select exists (select 1 from runs where channel_id = $1 and thread_ts = $2 and state not in ('waiting', 'done'))
			or exists (select 1 from slack_events where handled_at is null and payload->'event'->>'channel' = $1)`, l.channel, l.thread).Scan(&open)
		return err == nil && !open
	})
}

func (l *life) request() string {
	token := l.token()
	reply := "STUB_REPLY " + token
	hold := ""
	if l.roll.IntN(2) == 0 {
		hold = fmt.Sprintf("STUB_HOLD %.2f\n", l.roll.Float64()*1.5)
	}
	switch l.roll.IntN(20) {
	case 0, 1, 2:
		return hold + fmt.Sprintf("STUB_TOOL slack_get_user {\"user\":%q}\n", l.people[l.roll.IntN(2)]) + reply
	case 3, 4:
		return "STUB_STEPS look|think|write\n" + hold + reply
	case 5, 6, 7:
		return `STUB_TOOL ask_user {"question":"Which one, ` + token + `?","options":[{"label":"one"},{"label":"two"}]}` + "\n" + reply
	case 8:
		return "STUB_ASK What now, " + token + "?\n" + reply
	case 9, 10:
		return `STUB_TOOL schedule_followup {"at":"` + time.Now().Add(time.Hour).UTC().Format(time.RFC3339) + `","instruction":"STUB_REPLY later ` + token + `"}` + "\n" + reply
	case 11:
		return l.share(token, l.other) + reply
	case 12, 13:
		return l.share(token, append([]string{l.other}, l.far...)...) + reply
	case 14:
		return reply + "\nSTUB_LONG 13000"
	case 15:
		return "STUB_SILENT " + token
	case 16:
		return "STUB_LENGTH " + token
	}
	return hold + reply
}

func (l *life) share(token string, channels ...string) string {
	return "Tell <#" + strings.Join(channels, ">, <#") + ">.\n" +
		`STUB_TOOL slack_cross_post {"channels":["` + strings.Join(channels, `","`) + `"],"text":"shared ` + token + `"}` + "\n"
}

func (l *life) say(user, text string, mention bool) string {
	one := &said{channel: l.channel, thread: l.thread, user: user, text: text, mention: mention, at: time.Now()}
	if i := strings.Index(text, "tok-"); i >= 0 {
		one.token = text[i : i+strings.Index(text[i:], ".")+1]
	}
	raw := text
	if mention {
		raw = "<@" + fakeslack.BotUser + "> " + text
	}
	one.ts = l.w.Slack.Send(fakeslack.Draft{User: user, Channel: l.channel, Thread: l.thread, Text: raw})
	if one.thread == "" {
		one.thread = one.ts
	}
	l.ledger.add(one)
	l.ledger.note(one.thread, "%s says %s (mention %v): %s", user, one.ts, mention, text)
	return one.ts
}

func (l *life) mention(user, text string) string { return l.say(user, text, true) }

var shares = regexp.MustCompile(`shared tok-[0-9-]+\.`)

func (l *life) ask(ctx context.Context, who string) {
	text := l.request()
	l.thread = cmpOr(l.thread, l.mention(who, text))
	card := shares.FindString(text)
	if card == "" {
		return
	}
	l.await(ctx, 8*time.Second, func() bool {
		return slices.ContainsFunc(l.w.Slack.Thread(l.channel, l.thread), func(m fakeslack.Message) bool {
			return m.FromApp() && strings.Contains(m.Plain(), card) && len(m.Buttons()) > 0
		})
	})
	for range 3 {
		l.press(ctx, who)
	}
}

var words = []string{"stop", "cancel", "status", "continue", "retry", "try again", "continue with it", "stop", "cancel", "continue"}

func (l *life) step(ctx context.Context) {
	who := l.people[min(l.roll.IntN(4), 1)^1]
	if l.roll.IntN(4) > 0 {
		who = l.people[0]
	}
	switch l.roll.IntN(20) {
	case 0, 1, 2:
		l.ask(ctx, who)
	case 3, 4:
		l.mention(who, "also this "+l.token())
	case 5, 6, 7:
		l.say(who, l.request(), false)
	case 8:
		l.say(who, "also this "+l.token(), false)
	case 9, 10, 11:
		l.say(who, words[l.roll.IntN(len(words))], l.roll.IntN(2) == 0)
	case 12:
		l.command(who)
	case 13:
		l.withdraw()
	case 14:
		l.file(who)
	default:
		l.press(ctx, who)
	}
}

func (l *life) file(who string) {
	token := l.token()
	text := "read this " + token + "\nSTUB_REPLY " + token
	one := &said{token: token, channel: l.channel, thread: l.thread, user: who, text: text, mention: true, at: time.Now()}
	one.ts = l.w.Slack.Send(fakeslack.Draft{User: who, Channel: l.channel, Thread: l.thread, Text: "<@" + fakeslack.BotUser + "> " + text, Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("content " + token)}}})
	l.ledger.add(one)
	l.ledger.note(l.thread, "%s sends a file %s: %s", who, one.ts, text)
}

func (l *life) command(who string) {
	token := l.token()
	text := []string{"!mute", "!unmute", "!restart", "!help", "!feedback good " + token, "!fork STUB_REPLY " + token}[l.roll.IntN(6)]
	one := &said{channel: l.channel, thread: l.thread, user: who, text: text, mention: true, at: time.Now()}
	one.ts = l.w.Slack.Send(fakeslack.Draft{User: who, Channel: l.channel, Thread: l.thread, Text: "<@" + fakeslack.BotUser + "> " + text})
	l.ledger.add(one)
	l.ledger.note(l.thread, "%s commands %s: %s", who, one.ts, text)
}

func (l *life) withdraw() {
	var mine []said
	for _, one := range l.ledger.all() {
		if one.thread == l.thread && !one.gone && (one.ts != one.thread || l.roll.IntN(4) == 0) {
			mine = append(mine, one)
		}
	}
	if len(mine) == 0 {
		return
	}
	one := mine[l.roll.IntN(len(mine))]
	l.ledger.forget(one.ts)
	l.ledger.note(l.thread, "%s deletes %s", one.user, one.ts)
	l.w.Slack.Delete(l.channel, one.ts)
}

func (l *life) press(ctx context.Context, who string) {
	var shown []fakeslack.Message
	for _, m := range l.w.Slack.Thread(l.channel, l.thread) {
		if m.FromApp() && !m.Deleted && len(m.Buttons()) > 0 {
			shown = append(shown, m)
		}
	}
	if len(shown) == 0 {
		return
	}
	m := shown[len(shown)-1]
	if l.roll.IntN(5) == 0 {
		m = shown[l.roll.IntN(len(shown))]
	}
	button := m.Buttons()[l.roll.IntN(len(m.Buttons()))]
	notes := len(l.w.Slack.Ephemerals(who))
	trigger := ""
	for range 1 + l.roll.IntN(3) {
		trigger = l.click(who, m.TS, button)
		if l.await(ctx, 3*time.Second, func() bool { return l.w.Slack.Acknowledged(trigger) }) && l.roll.IntN(4) > 0 {
			break
		}
	}
	if button.Text != "Not helpful" && button.Text != "Change channels" {
		return
	}
	l.await(ctx, 3*time.Second, func() bool { return l.form(trigger) != nil })
	form := l.form(trigger)
	if form == nil {
		return
	}
	if button.Text == "Change channels" {
		l.ledger.note(l.thread, "%s leaves one channel", who)
		l.w.Slack.Submit(who, form.View, form.State().Check("channels_0", l.far[l.roll.IntN(len(l.far))]))(3 * time.Second)
		return
	}
	l.ledger.note(l.thread, "%s says why it is not helpful", who)
	l.w.Slack.Submit(who, form.View, form.State().Pick("reason", "wrong"))(3 * time.Second)
	l.await(ctx, 3*time.Second, func() bool { return len(l.w.Slack.Ephemerals(who)) > notes })
	for _, note := range l.w.Slack.Ephemerals(who)[notes:] {
		if offered := note.Buttons(); len(offered) > 0 && note.ThreadTS == l.thread {
			l.click(who, note.TS, offered[l.roll.IntN(len(offered))])
		}
	}
}

func (l *life) form(trigger string) *fakeslack.View {
	for _, v := range l.w.Slack.Views() {
		if v.TriggerID == trigger {
			return &v
		}
	}
	return nil
}

func (l *life) click(who, ts string, b fakeslack.Button) string {
	trigger := l.w.Slack.Click(who, l.channel, ts, b)
	l.ledger.note(l.thread, "%s presses %q below %s: %s", who, b.Text, ts, trigger)
	return trigger
}
