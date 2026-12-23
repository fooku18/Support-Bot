package chaos

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/settings"
)

func Run(t testing.TB, plan Plan) {
	t.Logf("seed %d", plan.Seed)
	w := world.New(t)
	w.Quiet = true
	s := &Storm{Plan: plan, w: w, dice: NewDice(plan.Seed), ledger: ledger{hooks: map[string]string{}, planned: map[string]int{}}, began: time.Now()}
	address, err := url.Parse(w.Env["DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	s.wire = newWire(t, address.Host, s.onWire)
	address.Host = s.wire.address()
	w.Env["DATABASE_URL"], w.Env["ADMIN_PUBLIC_URL"], w.Env["GOTRACEBACK"] = address.String(), "https://lumi.example.com", "all"
	w.Env["REANSWER_LADDER"] = `{"claude":["sonnet","opus"]}`
	if _, err := w.Settings.SetCrossPost(t.Context(), rig.Actor, fakeslack.TeamID, true); err != nil {
		t.Fatal(err)
	}
	lives := s.settle(t)
	w.Slack.SetFault(s.onSlack)
	w.Slack.Disorder(s.scatter)
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return s.onModel("answer") })
	w.Model.Judge(func(fakemodel.Request) *fakemodel.Reply { return s.onModel("decide") })
	storm, end := context.WithTimeout(t.Context(), plan.Storm)
	defer end()
	s.launch()
	s.rough.Store(breeze)
	var busy sync.WaitGroup
	for _, one := range lives {
		busy.Go(func() { one.live(storm) })
	}
	for _, channel := range s.channels[:2] {
		hook := s.trigger(t.Context(), channel, lives[0].people[0], settings.Webhook, "Repeat it.")
		clock := s.trigger(t.Context(), channel, lives[0].people[0], settings.Schedule, "Say something.")
		busy.Go(func() { s.hook(storm, hook) })
		busy.Go(func() { s.clock(storm, clock) })
	}
	busy.Go(func() { s.hurry(storm) })
	s.weather(storm)
	busy.Wait()
	s.calm()
	calm, still := time.Now(), ""
	for ; time.Since(calm) < plan.Calm; time.Sleep(100 * time.Millisecond) {
		s.revive()
		if still = s.open(t.Context()); still == "" {
			break
		}
	}
	s.note("settled after %s: %s", time.Since(calm), still)
	verdict := s.judge(t.Context())
	if still != "" {
		verdict.wrong("weather", "after %s %s", plan.Calm, still)
	}
	for _, log := range s.ends {
		verdict.wrong("weather", "the process ended without a reason: %.3000s", log[max(0, len(log)-3000):])
	}
	t.Logf("seed %d: %d runs, %d messages, settled in %s", plan.Seed, len(verdict.runs), len(verdict.posts), time.Since(calm).Round(time.Second))
	if len(verdict.bad) > 0 {
		t.Error(verdict.report())
	}
	s.keep(verdict)
}

func (s *Storm) settle(t testing.TB) []*life {
	for i := range max(2, s.Lives/4) {
		channel, _ := s.w.Channel(fmt.Sprintf("alerts-%d", i))
		s.channels = append(s.channels, channel)
	}
	members := map[string][]string{}
	var out []*life
	for i := range s.Lives {
		one := &life{Storm: s, number: i, roll: s.dice.Roll(fmt.Sprint("life ", i)), channel: s.channels[i%len(s.channels)], other: s.channels[(i+1)%len(s.channels)]}
		for j := range one.people {
			one.people[j] = fmt.Sprintf("U0E2EL%02d%02d", i, j)
			s.w.Slack.AddUser(fakeslack.User{ID: one.people[j], Name: fmt.Sprintf("person %d %d", i, j)})
		}
		members[one.channel] = append(members[one.channel], one.people[:]...)
		out = append(out, one)
	}
	for channel, people := range members {
		s.w.Slack.SetMembers(channel, append([]string{fakeslack.BotUser}, people...)...)
	}
	return out
}

func (s *Storm) keep(v *verdict) {
	dir := os.Getenv("LUMI_CHAOS_OUT")
	if dir == "" {
		return
	}
	name := filepath.Join(dir, fmt.Sprintf("seed-%d", s.Seed))
	os.WriteFile(name+".story", []byte(s.log()+"\n"), 0o644)
	os.WriteFile(name+".report", []byte(v.report()), 0o644)
	var log []byte
	for i, p := range s.w.Processes() {
		log = append(log, fmt.Sprintf("===== process %d\n%s\n", i, p.Log())...)
	}
	os.WriteFile(name+".log", log, 0o644)
}
