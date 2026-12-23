package rig

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"lumi/e2e/fakeslack"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type Desk struct {
	*Rig
	Box          *tool.Toolbox
	Connection   settings.Connection
	dispatch     *tool.Dispatcher
	subject      access.Subject
	conversation string
	run          string
	calls        int
}

func (r *Rig) Use(kind tool.Integration, given map[string]any, credential settings.Credential) *Desk {
	r.T.Helper()
	ctx := r.T.Context()
	c, err := Connect(ctx, r.Settings, kind.Kind, kind.Title, given, credential)
	r.Must(err)
	if c.Kind == settings.Remote {
		err = GiveServers(ctx, r.Settings, Channel, c.ID)
	} else {
		_, err = r.Settings.Assign(ctx, Actor, fakeslack.TeamID, Channel, map[string]string{c.Kind: c.ID})
	}
	r.Must(err)
	d := &Desk{
		Rig: r, Connection: c,
		Box:      &tool.Toolbox{Settings: r.Settings, Kinds: []tool.Integration{kind}, Log: r.Log},
		dispatch: &tool.Dispatcher{Guard: r.Guard, Log: r.Log, Latch: func(context.Context, string) error { return nil }},
		subject:  r.Ask(Requester, "", "go"),
	}
	d.conversation, d.run = r.Begin(d.subject)
	return d
}

func Offering(tools []tool.Tool) run.Part {
	tools = slices.Clone(tools)
	for i := range tools {
		tools[i].Always = true
	}
	return run.Part{Offer: func(context.Context, run.Run, settings.Channel) (tool.Offered, error) {
		return tool.Offered{Tools: tools}, nil
	}}
}

func (d *Desk) By(s access.Subject) *Desk {
	other := *d
	other.subject = s
	return &other
}

func (d *Desk) Tools() []tool.Tool {
	d.T.Helper()
	offered, err := d.Box.Offer(d.T.Context(), d.subject.Team, d.subject.Channel, d.run, nil)
	d.Must(err)
	return offered.Tools
}

func (d *Desk) Call(name, input string) tool.Result {
	d.T.Helper()
	d.calls++
	tools := d.Tools()
	result, err := d.dispatch.Call(d.T.Context(), tools, name, tool.Request{
		Subject: d.subject, Run: d.run, Conversation: d.conversation, Call: strconv.Itoa(d.calls), Input: json.RawMessage(input), InReach: tool.Discover(tools, nil).InReach,
	})
	d.Must(err)
	return result
}

func (d *Desk) Read(name, input string, into any) {
	d.T.Helper()
	result := d.Call(name, input)
	if result.Error {
		d.T.Fatalf("%s %s fails: %s", name, input, result.Text)
	}
	d.Must(json.NewDecoder(strings.NewReader(result.Text)).Decode(into))
}

func (d *Desk) Check() settings.Connection {
	d.T.Helper()
	d.Must(d.Box.Check(d.T.Context(), d.Connection))
	c, err := d.Settings.Connection(d.T.Context(), d.Connection.TeamID, d.Connection.ID)
	d.Must(err)
	return c
}
