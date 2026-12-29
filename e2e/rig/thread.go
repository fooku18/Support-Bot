package rig

import (
	"context"
	"slices"
	"strings"

	"lumi/e2e/fakeslack"
)

func (r *Rig) Say(user, thread, text string) string {
	return r.Slack.Send(fakeslack.Draft{User: user, Channel: Channel, Thread: thread, Text: text})
}

func (r *Rig) Mention(user, thread, text string) string {
	return r.Say(user, thread, "<@"+fakeslack.BotUser+"> "+text)
}

func (r *Rig) Posted(thread string, want ...string) fakeslack.Message {
	r.T.Helper()
	return r.wait(func() []fakeslack.Message { return r.Own(thread) }, want)
}

func (r *Rig) InChannel(want ...string) fakeslack.Message {
	r.T.Helper()
	return r.wait(func() []fakeslack.Message {
		return slices.DeleteFunc(r.Slack.Channel(Channel), func(m fakeslack.Message) bool { return !m.FromApp() || m.Deleted })
	}, want)
}

func (r *Rig) wait(all func() []fakeslack.Message, want []string) (found fakeslack.Message) {
	r.T.Helper()
	Eventually(r.T, "a post with "+strings.Join(want, ", "), func() bool {
		now := all()
		i := slices.IndexFunc(now, func(m fakeslack.Message) bool { return Has(m.Plain(), want...) })
		if i >= 0 {
			found = now[i]
		}
		return i >= 0
	})
	return found
}

func (r *Rig) Told(user string, want ...string) (found fakeslack.Ephemeral) {
	r.T.Helper()
	Eventually(r.T, "a private note to "+user+" with "+strings.Join(want, ", "), func() bool {
		for _, e := range slices.Backward(r.Slack.Ephemerals(user)) {
			if Has(e.Plain(), want...) {
				found = e
				return true
			}
		}
		return false
	})
	return found
}

func (r *Rig) Press(user string, m fakeslack.Message, label string) {
	r.T.Helper()
	i := slices.IndexFunc(m.Buttons(), func(b fakeslack.Button) bool { return b.Text == label })
	if i < 0 {
		r.T.Fatalf("no button %q in %s", label, m.Blocks)
	}
	r.Slack.Click(user, m.Channel, m.TS, m.Buttons()[i])
}

func (r *Rig) Count(sql string, args ...any) (n int) {
	r.T.Helper()
	r.Must(r.DB.QueryRow(context.Background(), sql, args...).Scan(&n))
	return n
}

func Has(text string, want ...string) bool {
	return !slices.ContainsFunc(want, func(w string) bool { return !strings.Contains(text, w) })
}

func Labels(buttons []fakeslack.Button) string {
	all := make([]string, len(buttons))
	for i, b := range buttons {
		all[i] = b.Text
	}
	return strings.Join(all, ", ")
}
