package chaos

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
)

const (
	monitor    = "B0E2EALERT"
	mostAlerts = 28
	repeated   = "Same alert as at "
	head       = "**No action needed.** "
)

func (s *Storm) watch(ctx context.Context) {
	t := s.w.T
	s.alarms, _ = s.w.Channel("alarms")
	if _, err := s.w.Settings.SaveTrustedBots(ctx, rig.Actor, fakeslack.TeamID, []settings.TrustedBot{{BotID: monitor, Channels: []string{s.alarms}}}); err != nil {
		t.Fatal(err)
	}
	if err := rig.Choose(ctx, s.w.Settings, s.alarms, func(c *settings.Choices) { c.NewThreads = true }); err != nil {
		t.Fatal(err)
	}
}

func (s *Storm) alarm(ctx context.Context) {
	roll := s.dice.Roll("alarms")
	var sent []string
	for len(sent) < mostAlerts && ctx.Err() == nil {
		title := fmt.Sprintf("[P2] [Triggered on {queue:%d}] Queue is not read", roll.IntN(3))
		for range min(1+roll.IntN(3), mostAlerts-len(sent)) {
			token := fmt.Sprintf("tok-alarm-%d.", len(sent))
			text := fmt.Sprintf("#%d: %s\nSTUB_HOLD %.2f\nSTUB_REPLY %s\nSTUB_AGAIN %s", len(sent), title, roll.Float64()*2, token, head+token)
			if len(sent)%2 == 1 {
				text = fmt.Sprintf("#%d: %s\nSTUB_REPLY %s", len(sent), title, head+token)
			}
			one := &said{token: token, channel: s.alarms, user: monitor, text: title, at: time.Now()}
			one.ts = s.w.Slack.Send(fakeslack.Draft{BotID: monitor, BotName: "Monitor", Channel: s.alarms, Text: text})
			one.thread = one.ts
			s.ledger.add(one)
			s.ledger.note(one.ts, "the monitor says %s", text)
			sent = append(sent, one.ts)
		}
		s.await(ctx, time.Duration(roll.IntN(3000))*time.Millisecond, func() bool { return false })
		if gone := sent[roll.IntN(len(sent))]; roll.IntN(6) == 0 {
			s.ledger.forget(gone)
			s.ledger.note(gone, "the alert is deleted")
			s.w.Slack.Delete(s.alarms, gone)
		}
	}
}

func (v *verdict) ofAlerts() {
	analysed := map[string][]outcome{}
	for _, one := range v.ledger.all() {
		if one.channel != v.alarms || one.gone {
			continue
		}
		runs, lines := 0, 0
		for _, r := range v.runs {
			if r.Channel != v.alarms || r.Source != one.ts {
				continue
			}
			runs++
			if want := strings.Count(r.Request, "STUB_AGAIN"); r.Notes > want || r.Outcome == "answer" && r.Notes != want {
				v.wrong(one.ts, "the answer of run %s went back to the model %d times, want %d", r.ID, r.Notes, want)
			}
			analysed[one.text] = append(analysed[one.text], r)
		}
		for _, p := range v.posts {
			if p.ThreadTS == one.ts && p.FromApp() && strings.HasPrefix(p.Text, repeated) {
				lines++
			}
		}
		if runs+lines != 1 {
			v.wrong(one.ts, "the alert has %d runs and %d lines, want one of both", runs, lines)
		}
	}
	for title, runs := range analysed {
		slices.SortFunc(runs, func(a, b outcome) int { return a.CreatedAt.Compare(b.CreatedAt) })
		for _, r := range runs[:max(len(runs), 1)-1] {
			if r.Outcome == "answer" {
				v.wrong(r.Thread, "%q was analysed again although run %s has the answer", title, r.ID)
			}
		}
	}
}
