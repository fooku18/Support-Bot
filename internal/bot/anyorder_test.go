package bot_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type problems struct {
	mu    sync.Mutex
	lines []string
}

func (p *problems) Write(line []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lines = append(p.lines, string(line))
	return len(line), nil
}

func (p *problems) all() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Join(p.lines, "")
}

func TestAnyOrderOfMessagesAndClicks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-33")
	for seed := range uint64(12) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			anyOrder(t, seed)
		})
	}
}

func (b *bench) voteAndPress(who, root string, roll func(int) int) {
	soon := func(happened func() bool) {
		for range 30 {
			if happened() {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	soon(func() bool { return b.count("select count(*) from runs where state <> 'done'") == 0 })
	own := b.Own(root)
	if len(own) == 0 || len(own[len(own)-1].Buttons()) < 2 {
		return
	}
	buttons, forms, notes := own[len(own)-1].Buttons(), len(b.Slack.Views()), len(b.Slack.Ephemerals(who))
	b.Slack.Click(who, rig.Channel, own[len(own)-1].TS, buttons[len(buttons)-1])
	soon(func() bool { return len(b.Slack.Views()) > forms })
	views := b.Slack.Views()
	if len(views) == forms {
		return
	}
	b.Slack.Submit(who, views[forms].View, views[forms].State().Pick("reason", "wrong"))
	soon(func() bool { return len(b.Slack.Ephemerals(who)) > notes })
	for _, note := range b.Slack.Ephemerals(who)[notes:] {
		for range 1 + roll(2) {
			if offered := note.Buttons(); len(offered) > 0 {
				b.Slack.Click(who, rig.Channel, note.TS, offered[roll(len(offered))])
			}
		}
	}
}

func anyOrder(t *testing.T, seed uint64) {
	dice := rand.New(rand.NewPCG(seed, 1))
	var mu sync.Mutex
	roll := func(n int) int {
		mu.Lock()
		defer mu.Unlock()
		return dice.IntN(n)
	}
	written := map[string]int{}
	change := tool.New(tool.Spec{Name: "change", Input: schema.Object(), Writes: true}, func(_ context.Context, r tool.Request, _ struct{}) (tool.Result, error) {
		time.Sleep(time.Duration(roll(10)) * time.Millisecond)
		mu.Lock()
		defer mu.Unlock()
		written[r.Run+r.Call]++
		return tool.Result{Text: "changed"}, nil
	})
	b := &bench{Rig: rig.New(t), model: fakemodel.New(1), tools: []tool.Tool{lookup(), change}, add: func(*bot.Bot) {}}
	bad := &problems{}
	b.Log = slog.New(slog.NewTextHandler(bad, &slog.HandlerOptions{Level: slog.LevelError}))
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		reply := fakemodel.Text("final")
		switch roll(8) {
		case 0:
			reply = fakemodel.Tool("lookup", struct{}{})
		case 1, 2:
			if r.HasTool("change") {
				reply = fakemodel.Tool("change", struct{}{})
			}
		case 3, 4:
			if r.HasTool("ask_user") {
				reply = fakemodel.Tool("ask_user", map[string]any{"question": "Which?", "options": []map[string]string{{"label": "one"}, {"label": "two"}}})
			}
		case 5:
			reply = &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "cut"}}, StopReason: "max_tokens"}
		case 6:
			reply = &fakemodel.Reply{StopReason: "refusal"}
		}
		reply.Hold = time.Duration(roll(30)) * time.Millisecond
		return reply
	})
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && roll(8) == 0 {
			return &fakeslack.Fault{Status: 503, AfterEffect: roll(2) == 0}
		}
		return nil
	})
	b.start(run.Standard)
	people := []string{rig.Requester, rig.Colleague}
	root := b.mention(people[0], "", "begin")
	typed := []string{root}
	var story []string
	t.Cleanup(func() {
		if !t.Failed() {
			return
		}
		var runs string
		b.DB.QueryRow(context.Background(), "select string_agg(concat_ws(' ', kind, event_key, user_id, state, outcome), E'\\n' order by created_at) from runs").Scan(&runs)
		t.Logf("what happened\n%s\nthe runs\n%s\nerrors\n%s", strings.Join(story, "\n"), runs, bad.all())
	})
	for range 40 {
		who := people[roll(2)]
		text := []string{"go", "go", "go", "one", "one", "one", "two", "two", "continue", "continue one", "retry", "status", "cancel", "stop"}[roll(14)]
		what := roll(14)
		story = append(story, fmt.Sprint(who, " ", what, " ", text))
		switch what {
		case 0, 1, 2:
			typed = append(typed, b.mention(who, root, text))
		case 3, 4, 5:
			typed = append(typed, b.say(who, root, text))
		case 6:
			typed = append(typed, b.Slack.Send(fakeslack.Draft{User: who, Channel: rig.Channel, Thread: root, Text: "see", Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}}))
		case 7:
			if len(typed) > 1 && roll(2) == 0 {
				b.Slack.Delete(rig.Channel, typed[1+roll(len(typed)-1)])
			}
		case 8:
			if roll(4) == 0 {
				rig.Eventually(t, "the acknowledgements", func() bool { return b.Slack.Unacknowledged() == 0 })
				b.stop()
				b.start(run.Standard)
				b.Slack.Redeliver()
			}
		case 9, 10:
			b.voteAndPress(who, root, roll)
		default:
			for range 1 + roll(2) {
				if own := b.Own(root); len(own) > 0 {
					if buttons := own[len(own)-1].Buttons(); len(buttons) > 0 {
						b.Slack.Click(who, rig.Channel, own[len(own)-1].TS, buttons[roll(len(buttons))])
					}
				}
			}
		}
		time.Sleep(time.Duration(roll(60)) * time.Millisecond)
	}
	b.handled()
	rig.Eventually(t, "the end of every run: "+strings.Join(story, "; "), func() bool {
		var open int
		b.Must(b.DB.QueryRow(context.Background(), "select count(*) from runs where state not in ('done', 'waiting')").Scan(&open))
		return open == 0
	})
	b.Slack.SetFault(nil)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		const question = "Which one at last?"
		if strings.Contains(string(r.Raw), question) {
			return fakemodel.Text("final")
		}
		return fakemodel.Tool("ask_user", map[string]any{"question": question, "options": []map[string]string{{"label": "one"}, {"label": "two"}}})
	})
	last := b.mention(people[0], root, "go")
	b.until(last, "waiting")
	b.say(people[0], root, "one")
	b.until(last, "done")
	answers := map[string]int{}
	for _, m := range b.Own(root) {
		var payload struct {
			RunID string `json:"run_id"`
		}
		var metadata struct {
			EventType    string          `json:"event_type"`
			EventPayload json.RawMessage `json:"event_payload"`
		}
		json.Unmarshal(m.Metadata, &metadata)
		json.Unmarshal(metadata.EventPayload, &payload)
		if metadata.EventType == "lumi_answer" {
			answers[payload.RunID]++
		}
	}
	rows, err := b.DB.Query(context.Background(), "select id::text, event_key, outcome, state from runs order by created_at")
	b.Must(err)
	defer rows.Close()
	for rows.Next() {
		var id, key, outcome, state string
		b.Must(rows.Scan(&id, &key, &outcome, &state))
		posted := outcome == "answer" || outcome == "stopped"
		if posted && answers[id] == 0 || answers[id] > 1 || outcome == "failed" {
			t.Errorf("%s ended as %q with %d answers", key, outcome, answers[id])
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for call, n := range written {
		if n > 1 {
			t.Errorf("%s was written %d times", call, n)
		}
	}
	if text := bad.all(); text != "" {
		t.Errorf("errors: %s", text)
	}
}
