package gitlabtool_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type object = fakegitlab.Object

type bench struct {
	*rig.Rig
	gitlab     *fakegitlab.GitLab
	project    *fakegitlab.Project
	kind       tool.Integration
	connection settings.Connection
	tools      []tool.Tool
	subject    access.Subject
	dispatch   *tool.Dispatcher
	made       int
}

var good = settings.Credential{"token": fakegitlab.Token}

func newBench(t *testing.T) *bench {
	t.Helper()
	b := &bench{Rig: rig.New(t), gitlab: fakegitlab.New()}
	server := httptest.NewTLSServer(b.gitlab.Handler())
	t.Cleanup(server.Close)
	b.kind = gitlabtool.Integration(server.Client())
	var err error
	b.connection, err = rig.Connect(t.Context(), b.Settings, b.kind.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, good)
	b.Must(err)
	b.tools, err = b.kind.Tools(t.Context(), b.connection, good)
	b.Must(err)
	b.subject = b.Ask(rig.Requester, "", "go")
	b.dispatch = &tool.Dispatcher{Guard: b.Guard, Effects: effect.New(b.DB), Log: b.Log, Latch: func(context.Context, string) error { return nil }}
	b.project = b.gitlab.Add(&fakegitlab.Project{Data: object{"path_with_namespace": "group/project"}})
	return b
}

func (b *bench) call(name string, input object) tool.Result {
	b.T.Helper()
	b.made++
	raw, err := json.Marshal(input)
	b.Must(err)
	result, err := b.dispatch.Call(b.T.Context(), b.tools, name, tool.Request{Subject: b.subject, Run: "run", Conversation: "conversation", Call: fmt.Sprint(b.made), Input: raw})
	b.Must(err)
	return result
}

func (b *bench) read(name string, input object) (data any, warnings string) {
	b.T.Helper()
	result := b.call(name, input)
	var a struct {
		Data     any
		Warnings []string
	}
	if err := json.Unmarshal([]byte(result.Text), &a); err != nil || result.Error {
		b.T.Fatalf("%s %v: %v: %.600s", name, input, err, result.Text)
	}
	return a.Data, strings.Join(a.Warnings, "\n")
}

func (b *bench) rows(name string, input object) ([]object, string) {
	b.T.Helper()
	data, warnings := b.read(name, input)
	out := []object{}
	for _, row := range data.([]any) {
		out = append(out, row.(object))
	}
	return out, warnings
}

func (b *bench) names(key, name string, input object) string {
	b.T.Helper()
	rows, _ := b.rows(name, input)
	var out []string
	for _, row := range rows {
		out = append(out, fmt.Sprint(row[key]))
	}
	return strings.Join(out, " ")
}

func (b *bench) fails(name string, input object, words ...string) {
	b.T.Helper()
	result := b.call(name, input)
	for _, w := range words {
		if !result.Error || !strings.Contains(result.Text, w) {
			b.T.Errorf("%s %v: failed=%v, %.600q lacks %q", name, input, result.Error, result.Text, w)
		}
	}
}

func (b *bench) same(what string, got any, want string) {
	b.T.Helper()
	var wanted any
	b.Must(json.Unmarshal([]byte(want), &wanted))
	raw, err := json.Marshal(got)
	b.Must(err)
	var plain any
	b.Must(json.Unmarshal(raw, &plain))
	if !reflect.DeepEqual(plain, wanted) {
		b.T.Errorf("%s:\n got %s\nwant %s", what, raw, want)
	}
}

func (b *bench) contains(what, got string, words ...string) {
	b.T.Helper()
	for _, w := range words {
		if !strings.Contains(got, w) {
			b.T.Errorf("%s: %.900q lacks %q", what, got, w)
		}
	}
}

func (b *bench) answers(f fakegitlab.Fault) {
	b.gitlab.SetFault(func(fakegitlab.Call) *fakegitlab.Fault { return &f })
}

func always(status int, body string) fakegitlab.Fault {
	return fakegitlab.Fault{Status: status, Body: body}
}

func in(more object) object {
	out := object{"project": "group/project"}
	for k, v := range more {
		out[k] = v
	}
	return out
}
