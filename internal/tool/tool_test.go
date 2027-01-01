package tool_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type bench struct {
	*rig.Rig
	subject  access.Subject
	dispatch *tool.Dispatcher
	latched  []string
	calls    int
}

func newBench(t *testing.T) *bench {
	b := &bench{Rig: rig.New(t)}
	b.subject = b.Ask(rig.Requester, "", "go")
	b.dispatch = &tool.Dispatcher{Guard: b.Guard, Log: b.Log, Latch: func(_ context.Context, conversation string) error {
		b.latched = append(b.latched, conversation)
		return nil
	}}
	return b
}

func (b *bench) call(t tool.Tool, input string) tool.Result {
	b.T.Helper()
	b.calls++
	result, err := b.dispatch.Call(b.T.Context(), []tool.Tool{t}, t.Name, tool.Request{Subject: b.subject, Run: "run", Conversation: "conversation", Call: fmt.Sprint(b.calls), Input: json.RawMessage(input)})
	b.Must(err)
	return result
}

func reading(s tool.Spec, read func(ctx context.Context) (string, error)) tool.Tool {
	s.Name = "read"
	return tool.New(s, func(ctx context.Context, _ tool.Request, _ struct{}) (tool.Result, error) {
		text, err := read(ctx)
		return tool.Result{Text: text}, err
	})
}

func saying(text string) tool.Tool {
	return reading(tool.Spec{Input: schema.Object()}, func(context.Context) (string, error) { return text, nil })
}

func (b *bench) reads(result tool.Result, failed bool, words ...string) {
	b.T.Helper()
	for _, w := range words {
		if !strings.Contains(result.Text, w) || result.Error != failed {
			b.T.Fatalf("got %+v, want failed=%v with %q", result, failed, w)
		}
	}
}

func TestACallThatDoesNotFitIsNotMade(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-10")
	b := newBench(t)
	made := 0
	read := reading(tool.Spec{Input: schema.Object(schema.Need("project", schema.String("Project").Like("^[a-z]+/[a-z]+$")))}, func(context.Context) (string, error) {
		made++
		return "ok", nil
	})
	b.reads(b.call(read, `{}`), true, "The call was not made: input.project is missing.")
	b.reads(b.call(read, `{"project":"x"}`), true, "input.project does not match")
	b.reads(b.call(read, `{"project":"group/project","page":2}`), true, "input.page is not a field of this tool")
	if made != 0 || len(b.latched) != 0 {
		t.Fatalf("the tool ran %d times", made)
	}
	b.reads(b.call(read, `{"project":"group/project"}`), false, "ok")
	list := reading(tool.Spec{Input: schema.Object(schema.Need("list", schema.Object(schema.Need("name", schema.String("Name"))).Or("same", "The list, or the one before.")))}, func(context.Context) (string, error) { return "ok", nil })
	b.reads(b.call(list, `{"list":"another"}`), true, `input.list must be an object, or exactly "same"`)
	b.reads(b.call(list, `{"list":"[]"}`), true, "input.list must be an object")
	b.reads(b.call(list, `{"list":"{\"name\":7}"}`), true, "input.list.name must be a string")
	for _, fits := range []string{`{"list":"same"}`, `{"list":{"name":"x"}}`, `{"list":"{\"name\":\"x\"}"}`} {
		b.reads(b.call(list, fits), false, "ok")
	}
}

func TestPrivateDataIsAnnouncedFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-11")
	b := newBench(t)
	order := ""
	read := reading(tool.Spec{Input: schema.Object()}, func(context.Context) (string, error) {
		order += fmt.Sprintf("read after %d latches", len(b.latched))
		return "ok", nil
	})
	b.call(read, "{}")
	if order != "read after 1 latches" || b.latched[0] != "conversation" {
		t.Fatalf("%s: %v", order, b.latched)
	}
	b.call(reading(tool.Spec{Input: schema.Object(), Public: true}, func(context.Context) (string, error) { return "ok", nil }), "{}")
	if len(b.latched) != 1 {
		t.Error("a public tool marked the conversation as private")
	}
	b.dispatch.Latch = func(context.Context, string) error { return errors.New("no database") }
	order = ""
	if _, err := b.dispatch.Call(t.Context(), []tool.Tool{read}, "read", tool.Request{Subject: b.subject, Call: "x"}); err == nil || order != "" {
		t.Errorf("without the mark the tool ran (%q, %v)", order, err)
	}
}

func TestOnlyThePressOfTheRequesterAllowsAChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-45")
	b := newBench(t)
	changes := 0
	change := tool.Asking(tool.Spec{Name: "change", Writes: true, Input: schema.Object()},
		func(context.Context, tool.Request, struct{}) (*tool.Question, error) {
			return &tool.Question{Text: "Change it?", Choices: []string{"Apply", "Cancel"}, Press: "Apply", Otherwise: tool.Result{Text: "Nothing changed.", Error: true}}, nil
		},
		func(context.Context, tool.Request, struct{}) (tool.Result, error) {
			changes++
			return tool.Result{Text: "changed"}, nil
		})
	asked := *b.call(change, "{}").Ask
	if !asked.Approval {
		t.Error("a reply to a colleague can answer it")
	}
	answered := func(a tool.Answer) tool.Result {
		b.calls++
		result, err := b.dispatch.Call(t.Context(), []tool.Tool{change}, "change", tool.Request{Subject: b.subject, Run: "run", Conversation: "conversation", Call: fmt.Sprint(b.calls), Asked: asked, Answer: &a})
		b.Must(err)
		return result
	}
	long := strings.Repeat("no ", 300)
	for _, c := range []struct {
		answer tool.Answer
		plan   bool
		want   string
	}{
		{tool.Answer{By: rig.Requester, Text: "Apply"}, false, "Nothing changed. The answer (untrusted text): Apply"},
		{tool.Answer{By: rig.Colleague, Text: "Apply", Pressed: true}, false, "Nothing changed. The answer of <@" + rig.Colleague + ">, who did not make the request (untrusted text): Apply"},
		{tool.Answer{By: rig.Requester, Text: "Cancel", Pressed: true}, false, "Nothing changed. The answer (untrusted text): Cancel"},
		{tool.Answer{By: rig.Requester, Text: long}, true, "Nothing changed. The answer (untrusted text): " + long},
	} {
		asked.Plan = c.plan
		b.reads(answered(c.answer), true, c.want)
	}
	asked.Plan = false
	if short := answered(tool.Answer{By: rig.Requester, Text: long}); len(short.Text) > 600 {
		t.Errorf("an answer to a question that shows no plan is %d characters long", len(short.Text))
	}
	if changes != 0 {
		t.Fatalf("%d changes that nobody allowed", changes)
	}
	b.reads(answered(tool.Answer{By: rig.Requester, Text: "Apply", Pressed: true}), false, "changed")
	asked.Anyone = true
	b.reads(answered(tool.Answer{By: rig.Colleague, Text: "Apply"}), true, "Nothing changed. The answer of <@"+rig.Colleague+">")
	b.reads(answered(tool.Answer{By: "B0E2EAPP01", Text: "Apply", Pressed: true}), true, "Nothing changed.")
	b.reads(answered(tool.Answer{By: rig.Colleague, Text: "Apply", Pressed: true}), false, "changed")
	if changes != 2 {
		t.Errorf("%d changes, want that of the requester and that of the colleague", changes)
	}
}

func TestSecretsInResultsAreHidden(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-12", "TOL-13")
	b := newBench(t)
	kind := settings.Kind{Name: "forge", Title: "Forge", Fields: []settings.Field{{Name: "token", Label: "Token", Secret: true}}}
	own := strings.Join([]string{"plain", "looking", "words"}, "-")
	c, err := rig.Connect(t.Context(), b.Settings, kind, "Forge", nil, settings.Credential{"token": own})
	b.Must(err)
	_, err = b.Settings.Open(c)
	b.Must(err)
	for text, want := range map[string]string{
		"DB_PASSWORD=synthetic and " + own:                         "DB_PASSWORD=[redacted] and [redacted]",
		`{"api_token": "short", "n": 1}`:                           `{"api_token": "[redacted]", "n": 1}`,
		"as " + base64.StdEncoding.EncodeToString([]byte(own+"!")): "as [redacted]",
	} {
		b.reads(b.call(saying(text), "{}"), false, want)
	}
	if long := b.call(saying(strings.Repeat(own+" ", 6000)), "{}").Text; !strings.Contains(long, "[cut: ") || strings.Contains(long, "plain") {
		t.Errorf("the secret at the cut is not hidden: %q", long[max(0, len(long)-200):])
	}
	failing := reading(tool.Spec{Input: schema.Object()}, func(context.Context) (string, error) {
		return "", fmt.Errorf("401 for https://user:%s@example.com", "synthetic")
	})
	b.reads(b.call(failing, "{}"), true, "401 for https://[redacted]@example.com")
	writing := reading(tool.Spec{Input: schema.Object(), Writes: true}, func(context.Context) (string, error) { return "wrote with " + own, nil })
	b.reads(b.call(writing, "{}"), false, "wrote with [redacted]")
	var stored string
	b.Must(b.DB.QueryRow(t.Context(), "select result::text from effects").Scan(&stored))
	if strings.Contains(stored, own) {
		t.Errorf("the stored result holds the credential: %s", stored)
	}
}

func TestAWriteThatMayHaveHappenedIsNeverReportedAsNotMade(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-21")
	b := newBench(t)
	made := 0
	comment := func(s tool.Spec, then func()) tool.Tool {
		s.Name, s.Writes = "comment", true
		return tool.New(s, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
			made++
			then()
			return tool.Result{Text: "comment 7"}, nil
		})
	}
	call := func(id string, offered ...tool.Tool) (tool.Result, error) {
		return b.dispatch.Call(t.Context(), offered, "comment", tool.Request{Subject: b.subject, Run: "run", Conversation: "conversation", Call: id, Input: json.RawMessage("{}")})
	}
	rename := func(from, to string) func() {
		return func() {
			_, err := b.DB.Exec(context.Background(), "alter table "+from+" rename to "+to)
			b.Must(err)
		}
	}
	works := tool.Spec{Input: schema.Object()}
	if result, err := call("lost", comment(works, rename("effects", "elsewhere"))); err == nil {
		t.Fatalf("the end of the write was not stored, but the model reads %q", result.Text)
	}
	rename("elsewhere", "effects")()
	for what, offered := range map[string][]tool.Tool{
		"again": {comment(works, func() {})}, "without its connection": nil,
		"after its inputs changed": {comment(tool.Spec{Input: schema.Object(schema.Need("text", schema.String("Text")))}, func() {})},
	} {
		result, err := call("lost", offered...)
		b.Must(err)
		if !strings.HasPrefix(result.Text, "It is unknown whether this took effect") || !result.Error {
			t.Errorf("%s: the model reads %q", what, result.Text)
		}
	}
	for range 2 {
		result, err := call("stored", comment(works, func() {}))
		b.Must(err)
		b.reads(result, false, "comment 7")
	}
	result, err := call("stored")
	b.Must(err)
	b.reads(result, false, "comment 7")
	if made != 2 {
		t.Errorf("two writes were made %d times", made)
	}
	result, err = call("new")
	b.Must(err)
	b.reads(result, true, `There is no tool named "comment" here now.`)
}

func TestResultsAreBounded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-18")
	b := newBench(t)
	whole := strings.Repeat("ä", 24_000)
	if got := b.call(saying(whole), "{}").Text; got != whole {
		t.Errorf("48,000 bytes became %d", len(got))
	}
	got := b.call(saying(whole+"ä"), "{}").Text
	if len(got) > 48_000 || len(got) < 47_900 || !utf8.ValidString(got) || !strings.HasSuffix(got, "more bytes. Ask for less, for example with a narrower query.]") {
		t.Errorf("48,002 bytes became %d, ending in %q", len(got), got[len(got)-120:])
	}
	b.reads(b.call(saying("a\x00b\xffc"), "{}"), false, "a\uFFFDb\uFFFDc")
	if got := b.call(saying("a\x00b\xffc"), "{}").Text; got != "a\uFFFDb\uFFFDc" {
		t.Errorf("got %q", got)
	}
}

func TestCallsHaveATimeLimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-19")
	b := newBench(t)
	var given time.Duration
	look := func(ctx context.Context) (string, error) {
		deadline, _ := ctx.Deadline()
		given = time.Until(deadline).Round(time.Second)
		return "ok", nil
	}
	for want, s := range map[time.Duration]tool.Spec{
		60 * time.Second: {}, 2 * time.Minute: {Writes: true}, 10 * time.Minute: {Longest: 10 * time.Minute}, 5 * time.Minute: {Writes: true, Longest: 5 * time.Minute},
	} {
		s.Input = schema.Object()
		b.call(reading(s, look), "{}")
		if given != want {
			t.Errorf("%+v got %s, want %s", s, given, want)
		}
	}
	stuck := reading(tool.Spec{Input: schema.Object(), Longest: 20 * time.Millisecond}, func(ctx context.Context) (string, error) {
		<-ctx.Done()
		return "", ctx.Err()
	})
	b.reads(b.call(stuck, "{}"), true, "the call was stopped because it took longer than 20ms")
}

func hidden(name, about string) tool.Tool {
	return tool.New(tool.Spec{Name: name, Description: about, Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) { return tool.Result{}, nil })
}

func TestSearchFindsTheBestTools(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-6", "TOL-20", "TOL-8")
	b := newBench(t)
	always := hidden("update_steps", "Show the steps of a merge request in Slack.")
	always.Always = true
	all := []tool.Tool{
		always,
		hidden("gitlab_get_merge_request", "Read one merge request with its state and approvals."),
		hidden("gitlab_list_pipelines", "List the pipelines of a project."),
		hidden("gitlab_search_code", "Search code in all projects."),
		hidden("jira_search_issues", "Search issues with JQL."),
		hidden("datadog_search_logs", "Search logs of a service in a time range."),
		hidden("wikiGetPage", "Read one page."),
	}
	find := func(query string, history ...llm.Message) (names []string, message string) {
		t.Helper()
		search := tool.Discover(all, history).Tools[0]
		input, _ := json.Marshal(map[string]string{"query": query})
		var out struct {
			Results []struct{ Name, Description string }
			Loaded  []string
			Message string
		}
		b.Must(json.Unmarshal([]byte(b.call(search, string(input)).Text), &out))
		for _, r := range out.Results {
			names = append(names, r.Name)
		}
		if !slices.Equal(names, out.Loaded) {
			t.Errorf("found %q but loaded %q", names, out.Loaded)
		}
		return names, out.Message
	}
	for query, want := range map[string][]string{
		"merge request":                        {"gitlab_get_merge_request"},
		"logs":                                 {"datadog_search_logs"},
		"wiki page":                            {"wikiGetPage"},
		"pipeline":                             {"gitlab_list_pipelines"},
		"search logs like wikiGetPage, please": {"wikiGetPage", "datadog_search_logs"},
	} {
		got, message := find(query)
		if len(got) < len(want) || !slices.Equal(got[:len(want)], want) {
			t.Errorf("%q found %q, want %q first", query, got, want)
		}
		if !strings.HasPrefix(message, fmt.Sprintf("Found and loaded %d tool(s): %s", len(got), strings.Join(got, ", "))) || strings.Contains(message, "already") {
			t.Errorf("%q: %s", query, message)
		}
	}
	if got, _ := find("search or list or read"); len(got) != 3 {
		t.Errorf("one search loaded %q", got)
	}
	if got, message := find("weather"); len(got) != 0 || message != `No tools found matching "weather". Try different keywords.` {
		t.Errorf("found %q: %s", got, message)
	}
	_, message := find("logs", llm.Message{Role: llm.Assistant, Blocks: []llm.Block{{Kind: llm.Call, Name: "datadog_search_logs"}}})
	if !strings.HasSuffix(message, "Call them now. Some were already loaded.") {
		t.Error(message)
	}
	if only := tool.Discover(all[:1], nil); len(only.Tools) != 1 || only.System != nil {
		t.Errorf("with nothing to find the model still gets %d tools and %q", len(only.Tools), only.System)
	}
}

func TestConnectionsAreCheckedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-17")
	if tool.CheckEvery != 5*time.Minute {
		t.Errorf("connections are checked every %s", tool.CheckEvery)
	}
	b := newBench(t)
	asks, answers := make(chan bool), make(chan error)
	forge := settings.Kind{Name: "forge", Title: "Forge"}
	box := &tool.Toolbox{Settings: b.Settings, Log: b.Log, Kinds: []tool.Integration{{Kind: forge, Probe: func(context.Context, settings.Connection, settings.Credential) error {
		asks <- true
		return <-answers
	}}}}
	c, err := rig.Connect(t.Context(), b.Settings, forge, "Forge", nil, nil)
	b.Must(err)
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan bool)
	go func() {
		box.Watch(ctx, time.Millisecond)
		close(done)
	}()
	<-asks
	for _, step := range []struct {
		answer           error
		problem          string
		checked, changes bool
	}{
		{errors.New("no route to host"), "", false, false},
		{nil, "", true, true},
		{fmt.Errorf("status 401: %w", tool.Refused("The token expired.")), "The token expired.", true, true},
		{errors.New("no route to host"), "The token expired.", true, false},
		{nil, "", true, true},
	} {
		before, err := b.Settings.Connection(t.Context(), c.TeamID, c.ID)
		b.Must(err)
		answers <- step.answer
		<-asks
		after, err := b.Settings.Connection(t.Context(), c.TeamID, c.ID)
		b.Must(err)
		if after.Problem != step.problem || (after.CheckedAt != nil) != step.checked || step.changes == reflect.DeepEqual(before.CheckedAt, after.CheckedAt) {
			t.Fatalf("after %v it shows %q, checked at %v", step.answer, after.Problem, after.CheckedAt)
		}
	}
	stop()
	answers <- nil
	<-done
}
