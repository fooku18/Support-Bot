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
	if !plan.Kills {
		w.Env["GODEBUG"] = "gctrace=1"
	}
	if _, err := w.Settings.SetCrossPost(t.Context(), rig.Actor, fakeslack.TeamID, true); err != nil {
		t.Fatal(err)
	}
	if plan.Coding && openWorkshop != nil {
		s.shop = openWorkshop(t.Context(), s)
	}
	lives := s.settle(t)
	s.watch(t.Context())
	w.Slack.SetFault(s.onSlack)
	w.Slack.Disorder(s.scatter)
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if broken := s.onModel("answer"); broken != nil || s.shop == nil {
			return broken
		}
		return s.shop.model(r)
	})
	w.Model.Judge(func(fakemodel.Request) *fakemodel.Reply { return s.onModel("decide") })
	storm, end := context.WithTimeout(t.Context(), plan.Storm)
	defer end()
	s.launch()
	s.rough.Store(breeze)
	var busy sync.WaitGroup
	for _, one := range lives {
		busy.Go(func() { one.live(storm) })
	}
	for i, channel := range s.channels[:2] {
		owner := lives[min(i, len(lives)-1)].people[0]
		hook := s.trigger(t.Context(), channel, owner, settings.Webhook, "Repeat it.")
		clock := s.trigger(t.Context(), channel, owner, settings.Schedule, "Say something.")
		busy.Go(func() { s.hook(storm, hook) })
		busy.Go(func() { s.clock(storm, clock) })
	}
	busy.Go(func() { s.hurry(storm) })
	busy.Go(func() { s.alarm(storm) })
	if s.shop != nil {
		one := s.person(len(lives))
		busy.Go(func() { s.shop.live(t.Context(), storm, one) })
	}
	s.weather(storm)
	s.calm()
	calm, still := time.Now(), ""
	busy.Wait()
	for ; time.Since(calm) < plan.Calm; time.Sleep(100 * time.Millisecond) {
		s.revive()
		if still = s.open(t.Context()); still == "" {
			break
		}
	}
	s.note("settled after %s: %s", time.Since(calm), still)
	verdict := s.judge(t.Context())
	verdict.ofTheProcess()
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
	for i := range 2 {
		far := fakeslack.Channel{ID: fmt.Sprintf("C0E2EF%04d", i), Name: fmt.Sprintf("far-%d", i)}
		s.w.Slack.AddChannel(far)
		s.far = append(s.far, far.ID)
	}
	for i := range max(2, s.Lives/4) {
		channel, _ := s.w.Channel(fmt.Sprintf("alerts-%d", i))
		s.channels = append(s.channels, channel)
	}
	var out []*life
	for i := range s.Lives {
		out = append(out, s.person(i))
	}
	for i, channel := range s.channels {
		people := []string{fakeslack.BotUser}
		for j := i; j <= s.Lives; j += len(s.channels) {
			people = append(people, member(j, 0), member(j, 1))
		}
		s.w.Slack.SetMembers(channel, people...)
	}
	return out
}

func member(life, n int) string { return fmt.Sprintf("U0E2EL%02d%02d", life, n) }

func (s *Storm) person(i int) *life {
	one := &life{Storm: s, number: i, roll: s.dice.Roll(fmt.Sprint("life ", i)), channel: s.channels[i%len(s.channels)], other: s.channels[(i+1)%len(s.channels)]}
	for j := range one.people {
		one.people[j] = member(i, j)
		s.w.Slack.AddUser(fakeslack.User{ID: one.people[j], Name: fmt.Sprintf("person %d %d", i, j)})
	}
	return one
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
