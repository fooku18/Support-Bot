package conversations

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
)

const (
	Alerts   = "B0E2EALERT"
	Stranger = "B0E2EOTHER"

	hourglass = "hourglass_flowing_sand"
	status    = "support_agent_run_status"

	checkedBeforeAPost = 6 * time.Second
	betweenStatuses    = 4 * time.Second
)

type Stage struct {
	Slack    *fakeslack.Slack
	Model    *fakemodel.Model
	Admin    world.Admin
	TurnOn   func(channel, name string) error
	Handled  func(channel string) bool
	Idle     func(channel string) bool
	Held     func(channel string) bool
	Due      func(channel string) error
	Ago      func(channel string) error
	Ignored  func(channel, bot string) bool
	Publish  func(channel string) error
	Code     func(channel string) error
	Deliver  func(path, body string) (int, error)
	Silence  time.Duration
	Patience time.Duration
	mu       sync.Mutex
	faults   map[string]func(method string) *fakeslack.Fault
}

type Play struct {
	testing.TB
	*Stage
	Name     string
	Channel  string
	Other    string
	Prompts  bool
	Statuses bool
	Quietly  bool
	asks     string
	thread   string
	sent     []string
	waiting  []string
	people   map[string]string
	pressed  map[string][]string
}

var cast = []string{"ada", "ben", "cleo"}

func (s *Stage) cast(t testing.TB, n int, name string) *Play {
	p := &Play{TB: t, Stage: s, Name: name, Channel: fmt.Sprintf("C0PLAY%03dA", n), Other: fmt.Sprintf("C0PLAY%03dB", n), people: map[string]string{}, pressed: map[string][]string{}}
	members := []string{fakeslack.BotUser}
	for i, who := range cast {
		p.people[who] = fmt.Sprintf("U0PLAY%03d%c", n, 'A'+i)
		s.Slack.AddUser(fakeslack.User{ID: p.people[who], Name: who, Email: who + "." + name + "@example.com", Guest: who == "cleo"})
		members = append(members, p.people[who])
	}
	s.Slack.AddChannel(fakeslack.Channel{ID: p.Channel, Name: name, Members: members})
	s.Slack.AddChannel(fakeslack.Channel{ID: p.Other, Name: name + "-other", Members: members})
	return p
}

func (p *Play) Directly(who string) {
	p.Channel, p.asks = "D"+p.people[who][1:], p.people[who]
	p.Slack.OpenDirect(p.Channel, p.people[who])
}

func (p *Play) must(err error) {
	p.Helper()
	if err != nil {
		p.Fatal(err)
	}
}

type act struct{ who, does, text string }

func (p *Play) remark(who, does, text string) {
	p.Slack.Remark(p.Channel, act{who, does, text})
}

func (p *Play) At(who string) string { return "<@" + p.people[who] + ">" }

func (p *Play) Say(who, text string) { p.Helper(); p.Send(who, fakeslack.Draft{Text: text}) }

func (p *Play) Mention(who, text string) {
	p.Helper()
	p.Say(who, "<@"+fakeslack.BotUser+"> "+text)
}

func (p *Play) New() { p.thread = "" }

func (p *Play) Send(who string, d fakeslack.Draft) {
	p.Helper()
	d.Channel, d.Thread = p.Channel, p.thread
	if d.User = p.people[who]; d.User == "" {
		d.BotID, d.BotName = who, "bot "+who
	}
	what := d.Text
	for _, f := range d.Files {
		what += "\n[file " + f.Name + "]"
	}
	if len(d.Attachments) > 0 {
		what += "\n[an attachment]"
	}
	if d.Broadcast {
		what += "\n[also sent to the channel]"
	}
	does := "says"
	if p.thread == "" {
		does = "says in the channel"
		if p.asks != "" {
			does = "says in the direct message"
		}
	}
	p.remark(who, does, what)
	for line := range strings.Lines(d.Text) {
		if _, name, ok := strings.Cut(strings.TrimSpace(line), "STUB_WAIT "); ok {
			name, _, _ = strings.Cut(name, " ")
			p.waiting = append(p.waiting, name)
		}
	}
	ts := p.Slack.Send(d)
	p.sent = append(p.sent, ts)
	if p.thread == "" {
		p.thread = ts
	}
	p.settle()
}

func (p *Play) GoOn(name string) {
	p.Helper()
	p.remark("the model", "goes on with", name)
	p.Model.Open(name)
	p.settle()
}

func (p *Play) Folds(messages int) {
	p.Helper()
	p.until(fmt.Sprintf("%d folded messages", messages), func() bool {
		folded := 0
		for _, m := range p.Slack.Channel(p.Channel) {
			if slices.ContainsFunc(m.Buttons(), func(b fakeslack.Button) bool { return b.Text == "Details" }) {
				folded++
			}
		}
		return folded == messages
	})
	p.settle()
}

func (p *Play) Edit(who string, n int, text string) {
	p.Helper()
	p.remark(who, fmt.Sprintf("edits #%d to", n), text)
	before := p.text(n)
	p.Slack.Edit(p.Channel, p.sent[n-1], text)
	if bot := "<@" + fakeslack.BotUser + ">"; strings.Contains(text, bot) && !strings.Contains(before, bot) {
		p.Slack.RepeatMention(p.Channel, p.sent[n-1])
	}
	p.settle()
}

func (p *Play) text(n int) string {
	m, _ := p.Slack.Message(p.Channel, p.sent[n-1])
	return m.Text
}

func (p *Play) Delete(who string, n int) {
	p.Helper()
	p.remark(who, fmt.Sprintf("deletes #%d", n), "")
	p.Slack.Delete(p.Channel, p.sent[n-1])
	p.settle()
}

func (p *Play) Leave(who string) {
	p.Helper()
	p.remark(who, "leaves the channel", "")
	members := []string{fakeslack.BotUser}
	for _, one := range cast {
		if one != who {
			members = append(members, p.people[one])
		}
	}
	p.Slack.SetMembers(p.Channel, members...)
	time.Sleep(checkedBeforeAPost)
}

func (p *Play) Invite(who string) {
	p.Helper()
	p.remark(who, "invites lumi", "")
	p.Slack.Join(p.Channel, fakeslack.BotUser, p.people[who])
	p.settle()
}

func (p *Play) Set(what string, change func() error) {
	p.Helper()
	p.remark("an administrator", "sets", what)
	p.must(change())
}

func (p *Play) Ignores(bot string) {
	p.Helper()
	p.until("the record of an ignored bot", func() bool { return p.Ignored(p.Channel, bot) })
}

func (p *Play) Refuse(channel string, methods ...string) {
	p.remark("Slack", "refuses in "+channel, strings.Join(methods, ", "))
	left := slices.Clone(methods)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.faults == nil {
		p.faults = map[string]func(string) *fakeslack.Fault{}
	}
	p.faults[channel] = func(method string) *fakeslack.Fault {
		if len(left) == 0 {
			return nil
		}
		name, code, _ := strings.Cut(left[0], " ")
		if name != method {
			return nil
		}
		left = left[1:]
		return &fakeslack.Fault{Error: code}
	}
}

func (s *Stage) Fault(method string, params url.Values) *fakeslack.Fault {
	s.mu.Lock()
	defer s.mu.Unlock()
	if one := s.faults[params.Get("channel")]; one != nil && !strings.Contains(params.Get("metadata"), status) {
		if fault := one(method); fault != nil {
			return fault
		}
	}
	if method == "views.open" || method == "chat.postEphemeral" {
		return &fakeslack.Fault{Hold: closedAfter(2 * s.Silence)}
	}
	return nil
}

func closedAfter(d time.Duration) <-chan struct{} {
	c := make(chan struct{})
	time.AfterFunc(d, func() { close(c) })
	return c
}

func (p *Play) requests() (n int) {
	w := writer{play: p}
	for _, r := range p.Model.Requests() {
		if w.mine(r) {
			n++
		}
	}
	return n
}

func (p *Play) ComesDue() {
	p.Helper()
	p.remark("time", "passes", "")
	posts, requests := len(p.Slack.Journal(p.Channel)), p.requests()
	p.must(p.Due(p.Channel))
	p.until("what is due", func() bool { return len(p.Slack.Journal(p.Channel)) > posts || p.requests() > requests })
	p.settle()
}

func (p *Play) AnHourPasses() {
	p.Helper()
	p.remark("time", "passes", "61 minutes")
	p.must(p.Ago(p.Channel))
}

func (p *Play) Hook(body string) {
	p.Helper()
	path := p.Found(`hooks/channel/[A-Za-z0-9_.~-]+`)
	p.remark("another system", "sends to the webhook", body)
	answers := func(what string) act { return act{"the webhook", "answers", what} }
	remark := p.Slack.KeepPlace(p.Channel, answers("nothing yet"))
	requests := p.requests()
	code, err := p.Deliver("/"+path, body)
	p.must(err)
	remark(answers(fmt.Sprint(code)))
	if code == 202 {
		p.until("the run of the webhook", func() bool { return p.requests() > requests })
	}
	p.settle()
}

func (p *Play) Found(pattern string) string {
	p.Helper()
	is := regexp.MustCompile(pattern)
	var last string
	look := func(text string) {
		for _, found := range is.FindAllStringSubmatch(text, -1) {
			last = found[len(found)-1]
		}
	}
	w := writer{play: p}
	for _, r := range p.Model.Requests() {
		if w.mine(r) {
			look(r.AllText())
		}
	}
	for _, h := range p.Slack.Journal(p.Channel) {
		look(h.Params.Get("text") + h.Params.Get("blocks"))
	}
	if last == "" {
		p.Fatalf("%s holds nothing like %s:\n%s", p.Name, pattern, p.Transcript())
	}
	return last
}

func (p *Play) settle() {
	p.Helper()
	settled := func() bool {
		if p.Slack.Unhandled(p.Channel) > 0 || !p.Handled(p.Channel) {
			return false
		}
		if slices.ContainsFunc(p.waiting, p.Model.Waits) {
			return p.Held(p.Channel) && (p.working() || p.Quietly)
		}
		return !p.working() && p.Idle(p.Channel)
	}
	silence := p.Silence
	if p.Statuses {
		silence = max(silence, betweenStatuses)
	}
	before, since := 0, time.Now()
	p.until("the end of the work", func() bool {
		if now := len(p.Slack.Journal(p.Channel)); now != before || !settled() {
			before, since = now, time.Now()
		}
		return time.Since(since) > silence
	})
}

func (p *Play) working() bool {
	for _, m := range p.Slack.Channel(p.Channel) {
		if !m.Deleted && (len(m.Reactions[hourglass]) > 0 || m.FromApp() && m.MetadataType() == status) {
			return true
		}
	}
	return false
}

func (p *Play) until(what string, ok func() bool) {
	p.Helper()
	deadline := time.Now().Add(p.Patience)
	for !ok() {
		if time.Now().After(deadline) {
			p.Fatalf("%s waited in vain for %s:\n%s", p.Name, what, p.Transcript())
		}
		time.Sleep(25 * time.Millisecond)
	}
}
