package rig

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type Desk struct {
	*Rig
	Box        *tool.Toolbox
	Connection settings.Connection
	kind       tool.Integration
	credential settings.Credential
	dispatch   *tool.Dispatcher
	subject    access.Subject
	calls      int
}

func (r *Rig) Use(kind tool.Integration, given map[string]any, credential settings.Credential) *Desk {
	r.T.Helper()
	c, err := Connect(r.T.Context(), r.Settings, kind.Kind, kind.Title, given, credential)
	r.Must(err)
	return &Desk{
		Rig: r, Connection: c, kind: kind, credential: credential,
		Box:      &tool.Toolbox{Settings: r.Settings, Kinds: []tool.Integration{kind}, Log: r.Log},
		dispatch: &tool.Dispatcher{Guard: r.Guard, Effects: effect.New(r.DB), Log: r.Log, Latch: func(context.Context, string) error { return nil }},
		subject:  r.Ask(Requester, "", "go"),
	}
}

func (d *Desk) By(s access.Subject) *Desk {
	other := *d
	other.subject = s
	return &other
}

func (d *Desk) Tools() []tool.Tool {
	d.T.Helper()
	if d.kind.Together != nil {
		shared, err := d.kind.Together(d.T.Context(), []tool.Opened{{Connection: d.Connection, Credential: d.credential}})
		d.Must(err)
		return shared.Tools
	}
	tools, err := d.kind.Tools(d.T.Context(), d.Connection, d.credential)
	d.Must(err)
	return tools
}

func (d *Desk) Call(name, input string) tool.Result {
	d.T.Helper()
	d.calls++
	tools := d.Tools()
	result, err := d.dispatch.Call(d.T.Context(), tools, name, tool.Request{
		Subject: d.subject, Run: "run", Conversation: "conversation", Call: strconv.Itoa(d.calls), Input: json.RawMessage(input), InReach: tool.Discover(tools, nil).InReach,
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
