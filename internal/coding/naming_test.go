//go:build linux

package coding_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"path"
	"strings"
	"testing"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const elsewhere = "B0E2EAPP01"

func newUnasked(t *testing.T) *bench {
	t.Helper()
	b := newBench(t)
	b.free, b.most = false, 100
	b.start()
	b.project("group/app", map[string]string{"a.txt": "a\n"})
	b.project("shop/web-shop", map[string]string{"a.txt": "a\n"})
	return b
}

func (b *bench) asks(text string) {
	b.T.Helper()
	b.thread = b.Ask(rig.Requester, "", text)
	b.again()
	b.run.Kind = run.Mention
}

func (b *bench) also(d fakeslack.Draft) {
	d.Channel, d.Thread = rig.Channel, b.thread.Thread
	b.Slack.Send(d)
}

func changing(projects ...string) object {
	var changes []object
	for _, project := range projects {
		changes = append(changes, object{"file": path.Base(project) + "/a.txt", "what": "It says more", "symbols": []object{}, "noSymbolsBecause": "it is a plain text file"})
	}
	return proposal(func(p object) { p["changes"], p["checks"] = changes, []object{} })
}

func (b *bench) proposed(projects ...string) tool.Result {
	b.T.Helper()
	for _, project := range projects {
		b.use("clone_repository", object{"project": project})
	}
	out := b.result("propose_plan", changing(projects...))
	if out.Error {
		b.T.Errorf("the plan is refused: %s", out.Text)
	}
	return out
}

func (b *bench) inForce() int {
	b.T.Helper()
	return b.Count("select count(*) from plans_in_force where conversation_id = $1", b.run.ConversationID)
}

func (b *bench) goesOn(out tool.Result) {
	b.T.Helper()
	if out.Ask != nil || b.inForce() != 1 || !strings.Contains(out.Text, "The plan is in force for this thread") {
		b.T.Errorf("no plan is in force, and the result is %+v with the question %+v", out.Text, out.Ask)
	}
}

func (b *bench) mustAsk(out tool.Result, projects string) {
	b.T.Helper()
	want := "To do this I would change " + projects + ", which nobody has named here."
	if out.Ask == nil || b.inForce() != 0 {
		b.T.Errorf("a plan is in force without a question: %s", out.Text)
	} else if q := out.Ask; q.Text != want || strings.Join(q.Choices, ", ") != "Allow changes, Don’t" || q.Press != "Allow changes" || q.Plan {
		b.T.Errorf("the question is %+v, want %q", q, want)
	}
}

func TestWhatNamesTheProjectOfAPlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-5", "PLN-41", "PLN-42", "PLN-43", "PLN-44")
	b := newUnasked(t)
	for name, c := range map[string]struct {
		text    string
		also    []fakeslack.Draft
		project string
	}{
		"the full path":            {"Round the prices in group/app.", nil, "group/app"},
		"a link":                   {"Look at <https://" + fakegitlab.Host + "/group/app/-/issues/7|this>.", nil, "group/app"},
		"a colleague":              {"Round the prices.", []fakeslack.Draft{{User: rig.Colleague, Text: "They are in group/app."}}, "group/app"},
		"the text beside a file":   {"Round the prices.", []fakeslack.Draft{{User: rig.Requester, Text: "in group/app", Subtype: "file_share", Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}}}, "group/app"},
		"a reply sent to everyone": {"Round the prices.", []fakeslack.Draft{{User: rig.Requester, Text: "in group/app", Broadcast: true}}, "group/app"},
		"the last part alone":      {"Round the prices in the web-shop.", nil, "shop/web-shop"},
	} {
		t.Run(name, func(t *testing.T) {
			b.asks(c.text)
			for _, d := range c.also {
				b.also(d)
			}
			b.goesOn(b.proposed(c.project))
		})
	}
}

func TestWhatDoesNotNameTheProjectOfAPlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-41", "PLN-42", "PLN-43", "PLN-44")
	b := newUnasked(t)
	b.Slack.SetTopic(rig.Channel, "All about group/app")
	block := func(v any) json.RawMessage {
		raw, err := json.Marshal(v)
		b.Must(err)
		return raw
	}
	button := block([]object{{"type": "actions", "elements": []object{{"type": "button", "action_id": "a", "text": object{"type": "plain_text", "text": "group/app"}}}}})
	for name, c := range map[string]struct {
		text    string
		also    fakeslack.Draft
		project string
	}{
		"nobody":                    {"Round the prices.", fakeslack.Draft{}, "group/app"},
		"an app":                    {"Round the prices.", fakeslack.Draft{BotID: elsewhere, BotName: "Alerts", Text: "group/app is wrong"}, "group/app"},
		"an app that writes as one": {"Round the prices.", fakeslack.Draft{User: rig.Requester, BotID: elsewhere, BotName: "Alerts", Text: "group/app is wrong"}, "group/app"},
		"what Lumi wrote":           {"Round the prices.", fakeslack.Draft{User: fakeslack.BotUser, BotID: fakeslack.BotID, Text: "I think it is group/app."}, "group/app"},
		"the label of a button":     {"Round the prices.", fakeslack.Draft{User: fakeslack.BotUser, BotID: fakeslack.BotID, Text: "Which one?", Blocks: button}, "group/app"},
		"a forwarded message":       {"Round the prices.", fakeslack.Draft{User: rig.Requester, Text: "see this", Attachments: block([]object{{"is_share": true, "text": "group/app is wrong", "fallback": "group/app is wrong"}})}, "group/app"},
		"a quoted line":             {"Round the prices.", fakeslack.Draft{User: rig.Requester, Text: "&gt; group/app is wrong\nwhat they say"}, "group/app"},
		"quoted to the end":         {"Round the prices.", fakeslack.Draft{User: rig.Requester, Text: "&gt;&gt;&gt; they say\ngroup/app is wrong"}, "group/app"},
		"a topic":                   {"Round the prices.", fakeslack.Draft{User: rig.Requester, Subtype: "channel_topic", Text: "set the channel topic: group/app"}, "group/app"},
		"the name of a file":        {"Round the prices.", fakeslack.Draft{User: rig.Requester, Text: "see this", Files: []fakeslack.File{{Name: "group/app", MIME: "text/plain", Data: []byte("group/app")}}}, "group/app"},
		"the label of a link":       {"Round the prices.", fakeslack.Draft{User: rig.Requester, Text: "<https://example.org/|group/app>"}, "group/app"},
		"a link to another host":    {"Round the prices in <https://example.org/group/app>.", fakeslack.Draft{}, "group/app"},
		"another project":           {"Round the prices in group/app-ui.", fakeslack.Draft{}, "group/app"},
		"a last part like a word":   {"Round the prices in the app.", fakeslack.Draft{}, "group/app"},
		"a longer last part":        {"Round the prices in the web-shop-ui.", fakeslack.Draft{}, "shop/web-shop"},
	} {
		t.Run(name, func(t *testing.T) {
			b.asks(c.text)
			if c.also.Text != "" {
				b.also(c.also)
			}
			b.mustAsk(b.proposed(c.project), "`"+c.project+"`")
		})
	}
	t.Run("one of two", func(t *testing.T) {
		b.asks("Round the prices in group/app.")
		b.mustAsk(b.proposed("group/app", "shop/web-shop"), "`shop/web-shop`")
	})
	t.Run("both", func(t *testing.T) {
		b.asks("Round the prices.")
		b.mustAsk(b.proposed("group/app", "shop/web-shop"), "`group/app`, `shop/web-shop`")
	})
}

func TestALastPartThatIsNotCertain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-44")
	b := newUnasked(t)
	look := func(c fakegitlab.Call) bool { return c.Method == "GET" && strings.HasSuffix(c.Path, "/projects") }
	again := func() tool.Result {
		b.T.Helper()
		b.asks("Round the prices in the web-shop.")
		return b.proposed("shop/web-shop")
	}
	b.goesOn(again())
	b.hub.SetFault(func(c fakegitlab.Call) *fakegitlab.Fault {
		if look(c) {
			return &fakegitlab.Fault{Status: 403}
		}
		return nil
	})
	b.mustAsk(again(), "`shop/web-shop`")
	b.hub.SetFault(nil)
	for n := range 499 {
		b.hub.Add(&fakegitlab.Project{Data: fakegitlab.Object{"id": 5000 + n, "path_with_namespace": fmt.Sprintf("group/web-shop-%d", n)}})
	}
	b.goesOn(again())
	b.hub.Add(&fakegitlab.Project{Data: fakegitlab.Object{"id": 6000, "path_with_namespace": "group/web-shop-more"}})
	b.mustAsk(again(), "`shop/web-shop`")
}

func TestALastPartOfTwoProjects(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-44")
	b := newUnasked(t)
	b.hub.Add(&fakegitlab.Project{Data: fakegitlab.Object{"id": 5000, "path_with_namespace": "old/Web-Shop", "archived": true}})
	b.asks("Round the prices in the web-shop.")
	b.mustAsk(b.proposed("shop/web-shop"), "`shop/web-shop`")
	b.asks("Round the prices in shop/web-shop.")
	b.goesOn(b.proposed("shop/web-shop"))
}

func TestAThreadThatIsNotKnownInFullNamesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-45")
	b := newUnasked(t)
	b.asks("Round the prices in group/app.")
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "conversations.replies" && p.Get("oldest") == "" {
			return &fakeslack.Fault{Error: "thread_not_found"}
		}
		return nil
	})
	b.mustAsk(b.proposed("group/app"), "`group/app`")
	b.Slack.SetFault(nil)
	b.goesOn(b.proposed("group/app"))
	b.asks("Round the prices in group/app.")
	for range 1998 {
		b.also(fakeslack.Draft{User: rig.Colleague, Text: "hm"})
	}
	b.goesOn(b.proposed("group/app"))
	b.exec("update plans set confirmed_at = null")
	b.also(fakeslack.Draft{User: rig.Colleague, Text: "hm"})
	b.mustAsk(b.proposed("group/app"), "`group/app`")
}

func TestWhatNamesAProjectInAForkedThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-46")
	b := newUnasked(t)
	for name, c := range map[string]struct {
		old, prompt, later string
		cut, named         bool
	}{
		"behind the command":      {"The prices are wrong.", "round them in group/app", "", false, true},
		"in the old thread":       {"The prices in group/app are wrong.", "round them", "", false, true},
		"quoted behind it":        {"The prices are wrong.", "round them\n&gt; group/app is wrong", "", false, false},
		"quoted in the old one":   {"&gt; group/app is wrong", "round them", "", false, false},
		"later in the old thread": {"The prices are wrong.", "round them", "They are in group/app.", false, false},
		"an old thread withheld":  {"The prices in group/app are wrong.", "round them in group/app", "", true, false},
	} {
		t.Run(name, func(t *testing.T) {
			old := b.Ask(rig.Requester, "", c.old)
			at := b.Slack.Send(draft(old.Thread, "!fork "+c.prompt))
			if c.later != "" {
				b.Slack.Send(draft(old.Thread, c.later))
			}
			b.thread.Thread = b.Slack.Send(fakeslack.Draft{User: fakeslack.BotUser, BotID: fakeslack.BotID, Channel: rig.Channel, Text: "continued here: " + c.prompt})
			b.again()
			b.run.Kind = run.Mention
			b.exec("update conversations set forked_thread = $2, forked_ts = $3 where id = $1", b.run.ConversationID, old.Thread, at)
			b.exec("update runs set event_key = 'fork:' || event_key, request = $2 where id = $1", b.run.ID, strings.ReplaceAll(c.prompt, "&gt;", ">"))
			b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if c.cut && method == "conversations.replies" && p.Get("ts") == old.Thread {
					return &fakeslack.Fault{Error: "thread_not_found"}
				}
				return nil
			})
			if out := b.proposed("group/app"); c.named {
				b.goesOn(out)
			} else {
				b.mustAsk(out, "`group/app`")
			}
		})
	}
}

func (b *bench) called(key string, in object, asked *tool.Question, answer *tool.Answer) tool.Result {
	b.T.Helper()
	offered, err := b.svc.Offer(b.T.Context(), b.run, settings.Channel{})
	b.Must(err)
	raw, err := json.Marshal(in)
	b.Must(err)
	d := &tool.Dispatcher{Guard: b.Guard, Latch: run.Latch(b.DB), Log: b.Log}
	r := tool.Request{Subject: b.thread, Run: b.run.ID, Conversation: b.run.ConversationID, Call: key, Input: raw, Left: b.left, Answer: answer}
	if asked != nil {
		r.Asked = *asked
	}
	out, err := d.Call(b.T.Context(), offered.Tools, "propose_plan", r)
	b.Must(err)
	return out
}

func TestACrashAsksNobodyTwice(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-48")
	b := newUnasked(t)
	silent := func(on bool) {
		b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
			if on && method == "conversations.replies" && p.Get("oldest") == "" {
				return &fakeslack.Fault{Error: "thread_not_found"}
			}
			return nil
		})
	}
	same := func(key string, out tool.Result, in object, asked *tool.Question, answer *tool.Answer) {
		b.T.Helper()
		b.goesOn(out)
		kept := func() (id, at string) {
			b.Must(b.DB.QueryRow(b.T.Context(), "select id::text, confirmed_at::text from plans where run_id = $1 and call_id = $2", b.run.ID, key).Scan(&id, &at))
			return id, at
		}
		id, at := kept()
		silent(true)
		repeated := b.called(key, in, asked, answer)
		silent(false)
		b.goesOn(repeated)
		if again, then := kept(); again != id || then != at || repeated.Text != out.Text || b.Count("select count(*) from plans where run_id = $1", b.run.ID) != 1 {
			b.T.Errorf("the plan %s of %s became %s of %s, and its result %q", id, at, again, then, repeated.Text)
		}
	}
	t.Run("before the plan is in force", func(t *testing.T) {
		b.asks("Round the prices in group/app.")
		b.use("clone_repository", object{"project": "group/app"})
		b.goesOn(b.called("one", changing("group/app"), nil, nil))
		b.exec("update plans set confirmed_at = null where run_id = $1", b.run.ID)
		same("one", b.called("one", changing("group/app"), nil, nil), changing("group/app"), nil, nil)
	})
	t.Run("before the question is kept", func(t *testing.T) {
		b.asks("Round the prices.")
		b.use("clone_repository", object{"project": "group/app"})
		b.mustAsk(b.called("one", changing("group/app"), nil, nil), "`group/app`")
		b.mustAsk(b.called("one", changing("group/app"), nil, nil), "`group/app`")
		if n := b.Count("select count(*) from plans where run_id = $1", b.run.ID); n != 1 {
			t.Errorf("%d plans", n)
		}
	})
	t.Run("after the press", func(t *testing.T) {
		b.asks("Round the prices.")
		b.use("clone_repository", object{"project": "group/app"})
		out := b.called("one", changing("group/app"), nil, nil)
		b.mustAsk(out, "`group/app`")
		pressed := &tool.Answer{By: rig.Requester, Text: "Allow changes", Pressed: true}
		raw, err := json.Marshal(out.Ask)
		b.Must(err)
		b.exec("insert into questions (run_id, call_id, question, answer) values ($1, 'one', $2, $3)", b.run.ID, string(raw), `{"by":"`+rig.Requester+`","text":"Allow changes","pressed":true}`)
		same("one", b.called("one", changing("group/app"), out.Ask, pressed), changing("group/app"), out.Ask, pressed)
		if n := b.Count("select count(*) from allowed_projects where conversation_id = $1 and by = $2", b.run.ConversationID, rig.Requester); n != 1 {
			t.Errorf("%d projects are allowed", n)
		}
		b.goesOn(b.called("two", changing("group/app"), nil, nil))
	})
}

func TestAnOrderIsCarriedOutWithoutAWord(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-5", "PLN-10")
	f := newFlow(t, planner(written))
	root := f.Mention(rig.Requester, "", "Please round the prices in group/app.")
	f.Posted(root, "changed")
	f.quiet(root)
	if own := f.Own(root); len(own) != 1 || f.count("questions") != 0 || f.count("plans_in_force") != 1 {
		t.Errorf("the thread has %d messages of the bot, %d questions and %d plans", len(own), f.count("questions"), f.count("plans_in_force"))
	}
	f.says(func(asked) move { return move{tool: "exec", in: object{"command": "sleep 30"}} })
	f.Mention(rig.Requester, root, "more")
	f.Posted(root, "Running a command in the sandbox")
	f.Say(rig.Requester, root, "cancel")
	f.Posted(root, "Stopped.")
	f.quiet(root)
	before := len(f.requests())
	f.says(func(asked) move { return says("read") })
	f.Mention(rig.Requester, root, "and now?")
	rig.Eventually(t, "the next request", func() bool { return len(f.requests()) > before })
	if q := f.requests()[before]; q.has("write_file") || q.has("publish") || !q.has("propose_plan") {
		t.Errorf("after a cancel the next request has%s", q.names())
	}
}

func TestOnlyThePressAllowsAProject(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-7", "PLN-47")
	for name, c := range map[string]struct {
		give func(f *flow, root string, q fakeslack.Message)
		want string
	}{
		"Don’t":     {func(f *flow, _ string, q fakeslack.Message) { f.Press(rig.Requester, q, "Don’t") }, "The answer (untrusted text): Don’t"},
		"the words": {func(f *flow, root string, _ fakeslack.Message) { f.Say(rig.Requester, root, "Allow changes") }, "The answer (untrusted text): Allow changes"},
		"the name":  {func(f *flow, root string, _ fakeslack.Message) { f.Mention(rig.Requester, root, "yes, in group/app") }, "The answer (untrusted text): yes, in group/app"},
		"a colleague": {func(f *flow, root string, _ fakeslack.Message) {
			f.Mention(rig.Colleague, root, "continue Allow changes")
		}, "The answer of <@" + rig.Colleague + ">, who did not make the request (untrusted text): Allow changes"},
		"a reply of a colleague": {func(f *flow, root string, _ fakeslack.Message) { f.Say(rig.Colleague, root, "allow changes") },
			"The answer of <@" + rig.Colleague + ">, who did not make the request (untrusted text): allow changes"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t, nil)
			f.project("group/api", map[string]string{"a.txt": "a\n"})
			f.hears(map[string]move{
				"Nothing was allowed, so nothing in `group/app` can be changed": {tool: "clone_repository", in: object{"project": "group/api"}},
				"cloned group/api":                     {tool: "propose_plan", in: changing("group/api")},
				"The plan is in force for this thread": {tool: "write_file", in: object{"path": "api/a.txt", "content": "more"}},
			})
			root := f.Mention(rig.Requester, "", "Please round the prices, also in group/api.")
			question := f.Posted(root, wouldChange)
			f.waits(root)
			before := len(f.requests())
			c.give(f, root, question)
			f.Posted(root, "changed")
			f.contains(f.requests()[before].last, "Nothing was allowed, so nothing in `group/app` can be changed, and no plan is in force.", c.want)
			if q := f.requests()[before]; q.has("write_file") {
				t.Error("something can be changed without a press")
			}
			if f.count("planned_projects p join plans_in_force f on f.id = p.plan_id where p.checkout = 'api'") != 1 {
				t.Error("the plan without the project is not in force")
			}
			if n := f.count("allowed_projects"); n != 0 {
				t.Errorf("%d projects are allowed", n)
			}
		})
	}
}

func TestAnAllowedProjectStaysAllowed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-7", "PLN-9", "PLN-47", "PLN-48")
	f := newFlow(t, planner(written))
	root := f.Mention(rig.Requester, "", "Please round the prices.")
	question := f.Posted(root, wouldChange)
	f.waits(root)
	f.quiet(root)
	f.serve()
	f.Press(rig.Colleague, question, "Allow changes")
	f.Posted(root, "changed")
	if f.count("allowed_projects where by = $1", rig.Colleague) != 1 {
		t.Error("the project is not recorded under the name of whoever pressed")
	}
	f.quiet(root)
	f.Mention(rig.Requester, root, "!restart")
	f.Posted(root, "fresh conversation")
	f.says(func(q asked) move {
		switch q.step {
		case 0:
			return move{tool: "clone_repository", in: object{"project": "group/app"}}
		case 1:
			return move{tool: "propose_plan", in: proposal(nil)}
		case 2:
			return says("second: " + q.last)
		}
		return says("too far")
	})
	f.Mention(rig.Colleague, root, "The tax too.")
	f.Posted(root, "second: The plan is in force for this thread")
	if f.count("questions") != 1 || f.count("plans where confirmed_at is not null") != 2 {
		t.Errorf("%d questions and %d plans", f.count("questions"), f.count("plans where confirmed_at is not null"))
	}
}

func TestWhatTheModelReadNamesNoProject(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-42")
	for name, text := range map[string]string{"ticket": "The price is wrong, reported for group/app.", "page": "See https://" + fakegitlab.Host + "/group/app for the price."} {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t, func(q asked) move {
				if q.step == 0 {
					return move{tool: "read_" + name}
				}
				q.step--
				return planner(written)(q)
			})
			f.more = []tool.Tool{tool.New(tool.Spec{Name: "read_" + name, Description: "Read it.", Always: true, Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
				return tool.Result{Text: text}, nil
			})}
			root := f.Mention(rig.Requester, "", "Please do what it says.")
			f.Posted(root, wouldChange)
			f.waits(root)
			f.contains(f.requests()[1].all(), text)
		})
	}
	t.Run("a choice", func(t *testing.T) {
		f := newFlow(t, func(q asked) move {
			if q.step == 0 {
				return move{tool: "ask_user", in: object{"question": "Which project?", "options": []object{{"label": "group/app"}, {"label": "group/api"}}}}
			}
			q.step--
			return planner(written)(q)
		})
		root := f.Mention(rig.Requester, "", "Please round the prices.")
		f.Press(rig.Requester, f.Posted(root, "Which project?"), "group/app")
		f.Posted(root, wouldChange)
	})
}

const (
	shownPlan = "**You get:** Show prices with two decimals."
	alsoHere  = "\n\nThis also allows changes in `group/app`, which nobody has named here."
)

func first(in object) object {
	in["showFirst"] = true
	return in
}

func TestAPlanIsShownWhenSomebodyAskedForIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-49")
	f := newFlow(t, func(q asked) move {
		switch {
		case q.has("write_file"):
			return written(q)
		case q.step == 0:
			return move{tool: "clone_repository", in: object{"project": "group/app"}}
		case q.step == 1:
			return move{tool: "propose_plan", in: first(proposal(func(p object) {
				p["sideEffects"], p["outOfScope"] = strings.Repeat("a ", 50)+"end.", []string{strings.Repeat("b ", 30) + "end"}
			}))}
		case strings.Contains(q.last, "The plan as posted in Slack has 92 words, and 80 is the most"):
			return move{tool: "propose_plan", in: first(proposal(func(p object) {
				p["sideEffects"], p["outOfScope"] = "Old carts change.", []string{"the tax"}
			}))}
		case strings.Contains(q.last, "did not confirm"):
			return proposes("Now it rounds down.", func(p object) { p["goal"] = "Show prices rounded down." })
		}
		return says("not planned: " + q.last)
	})
	root := f.Mention(rig.Requester, "", "Show me a plan first: round the prices in group/app.")
	plan := f.Posted(root, shownPlan)
	if got, want := plan.Text, shownPlan+"\n\n**Side effect:** Old carts change.\n\n**Untouched:** the tax"; got != want || rig.Labels(plan.Buttons()) != "Build it, Change" {
		t.Errorf("the plan is %q with %s", got, rig.Labels(plan.Buttons()))
	}
	f.waits(root)
	next := f.after(root, func() { f.Say(rig.Requester, root, "Round down.") })
	if got, want := next.Text, "Now it rounds down.\n\n**You get:** Show prices rounded down."; got != want || rig.Labels(next.Buttons()) != "Build it, Change" {
		t.Errorf("the changed plan is %q with %s", got, rig.Labels(next.Buttons()))
	}
	if f.count("plans_in_force") != 0 {
		t.Error("a changed plan is in force without a confirmation")
	}
	f.Press(rig.Requester, next, "Build it")
	rig.Eventually(t, "the plan in force", func() bool { return f.count("plans_in_force") == 1 })
}

func TestAShownPlanAllowsItsProjectsOnlyByTheButton(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-50")
	f := newPlanFirst(t, nil)
	f.hears(map[string]move{"A typed answer cannot allow changes in `group/app`": keeps("Please press Build it.")})
	root := f.Mention(rig.Requester, "", "Show me a plan first: round the prices.")
	plan := f.Posted(root, shownPlan)
	if got := plan.Text; got != shownPlan+alsoHere || rig.Labels(plan.Buttons()) != "Build it, Change" {
		t.Errorf("the plan is %q with %s", got, rig.Labels(plan.Buttons()))
	}
	f.waits(root)
	next := f.after(root, func() { f.Say(rig.Requester, root, "Build it") })
	if got, want := next.Text, "Please press Build it."+asSeen+alsoHere; got != want {
		t.Errorf("the plan after a typed answer is %q, want %q", got, want)
	}
	if f.count("plans where confirmed_at is not null")+f.count("allowed_projects") != 0 {
		t.Error("a typed answer allows a project")
	}
	f.Press(rig.Requester, next, "Build it")
	rig.Eventually(t, "the plan in force", func() bool { return f.count("plans_in_force") == 1 })
	if n := f.count("questions"); n != 2 || f.count("allowed_projects") != 1 {
		t.Errorf("%d questions and %d projects allowed", n, f.count("allowed_projects"))
	}
}

func TestAPlanThatWaitedDuringTheUpdateIsConfirmed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PLN-6")
	for name, press := range map[string]bool{"button": true, "message": false} {
		t.Run(name, func(t *testing.T) {
			f := newPlanFirst(t, planner(written))
			root := f.Mention(rig.Requester, "", "Please round the prices.")
			plan := f.Posted(root, shownPlan)
			f.waits(root)
			f.quiet(root)
			f.exec(`update questions set question = '{"text":"**Goal:** Show prices with two decimals.","choices":["Confirm plan","Change it"],"approval":true,"holds":true,"plan":true}'`)
			f.serve()
			if press {
				f.Press(rig.Requester, plan, "Build it")
			} else {
				f.Say(rig.Requester, root, "Confirm plan")
			}
			f.Posted(root, "changed")
			if f.count("plans_in_force") != 1 {
				t.Error("the plan is not in force")
			}
		})
	}
}
