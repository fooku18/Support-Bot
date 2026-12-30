package rig

import (
	"context"

	"lumi/e2e/fakeslack"
	"lumi/internal/access"
)

type Chat struct {
	*Rig
	ID, User string
}

func (r *Rig) Chat(id, user string) Chat {
	r.Slack.OpenDirect(id, user)
	return Chat{r, id, user}
}

func (r *Rig) DirectOn() {
	r.T.Helper()
	r.Must(r.Settings.TurnOnDirect(context.Background(), Actor, fakeslack.TeamID))
}

func (c Chat) Say(thread, text string) string {
	return c.Slack.Send(fakeslack.Draft{User: c.User, Channel: c.ID, Thread: thread, Text: text})
}

func (c Chat) Ask(thread, text string) access.Subject {
	ts := c.Say(thread, text)
	if thread == "" {
		thread = ts
	}
	return access.Subject{Team: fakeslack.TeamID, Channel: c.ID, Thread: thread, User: c.User, Source: ts}
}

func (c Chat) Own(thread string) (out []fakeslack.Message) {
	for _, m := range c.Slack.Thread(c.ID, thread) {
		if m.FromApp() && !m.Deleted {
			out = append(out, m)
		}
	}
	return out
}

func (c Chat) Posted(thread string, want ...string) fakeslack.Message {
	c.T.Helper()
	return c.wait(func() []fakeslack.Message { return c.Own(thread) }, want)
}
