package bot_test

import (
	"context"
	"fmt"
	"math/rand/v2"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestAnyOrderInAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-33")
	for seed := range uint64(3) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			anyOrderInAChannel(t, seed)
		})
	}
}

func anyOrderInAChannel(t *testing.T, seed uint64) {
	dice := rand.New(rand.NewPCG(seed, 2))
	var mu sync.Mutex
	roll := func(n int) int {
		mu.Lock()
		defer mu.Unlock()
		return dice.IntN(n)
	}
	b := &bench{Rig: rig.New(t), model: fakemodel.New(1), tools: []tool.Tool{lookup(), change(func() {})}, add: func(*bot.Bot) {}}
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		reply := fakemodel.Text("final")
		switch roll(8) {
		case 0:
			reply = fakemodel.Tool("lookup", struct{}{})
		case 1:
			if r.HasTool("ask_user") {
				reply = fakemodel.Tool("ask_user", map[string]any{"question": "Which?"})
			}
		case 2:
			reply = &fakemodel.Reply{Content: fakemodel.Text("cut").Content, StopReason: "max_tokens"}
		}
		reply.Hold = time.Duration(roll(50)) * time.Millisecond
		return reply
	})
	b.model.Judge(func(fakemodel.Request) *fakemodel.Reply {
		reply := fakemodel.Verdict(roll(4) != 0)
		reply.Hold = time.Duration(roll(120)) * time.Millisecond
		return reply
	})
	b.start(run.Standard)
	b.answersNewMessages("")
	b.trust(alerts)
	people := []string{rig.Requester, rig.Colleague}
	roots := []string{b.Mention(people[0], "", "one"), b.Mention(people[1], "", "two"), b.app(alerts, "", "Checkout is down")}
	act := func() {
		who, root := people[roll(2)], roots[roll(3)]
		switch roll(11) {
		case 0:
			b.Mention(who, root, []string{"go", "go", "stop", "cancel", "retry", "!mute", "!unmute", "!fork go on"}[roll(8)])
		case 1, 2:
			b.Say(who, root, []string{"and this?", "and this?", "and this?", "stop", "cancel", "retry"}[roll(6)])
		case 3:
			b.Say(who, "", "a new one")
		case 4:
			b.app(alerts, "", "Something is down")
		case 5, 6:
			b.app(alerts, root, []string{"why?", "stop", "<@" + fakeslack.BotUser + "> look", "<@" + fakeslack.BotUser + "> retry"}[roll(4)])
		case 7:
			ts := b.Say(who, root, "never mind")
			time.Sleep(time.Duration(roll(60)) * time.Millisecond)
			b.Slack.Delete(rig.Channel, ts)
		case 8:
			rig.Choose(context.Background(), b.Settings, rig.Channel, func(c *settings.Choices) { c.Effort = []string{"", "low", "high"}[roll(3)] })
		default:
			b.voteAndPress(who, root, roll)
		}
	}
	var all sync.WaitGroup
	for range 8 {
		all.Go(func() {
			for end := time.Now().Add(6 * time.Second); time.Now().Before(end); time.Sleep(time.Duration(roll(40)) * time.Millisecond) {
				act()
			}
		})
	}
	all.Wait()
	b.handled()
	rig.Eventually(t, "the end of every run that waits for nobody", func() bool {
		return b.Count(`select count(*) from runs r where state not in ('waiting', 'done')
			and not (state = 'queued' and exists (select 1 from runs w where w.conversation_id = r.conversation_id and w.state = 'waiting'))`) == 0
	})
	if text := b.Errors(); text != "" {
		t.Errorf("errors: %s", text)
	}
	answers := map[string]int{}
	for _, m := range b.Slack.Channel(rig.Channel) {
		if _, id, found := strings.Cut(string(m.Metadata), `"run_id":"`); found && strings.Contains(string(m.Metadata), "lumi_answer") {
			answers[id[:36]]++
		}
	}
	for id, n := range answers {
		if n > 1 {
			t.Errorf("the run %s posted %d answers", id, n)
		}
	}
	if len(answers) == 0 {
		t.Error("no answer")
	}
}
