package scenario

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
)

type Scenario struct {
	Name      string `json:"name"`
	Model     string `json:"model"`
	Steps     []Step `json:"steps"`
	Isolation *Step  `json:"isolation"`
}

type Step struct {
	Prompt        string          `json:"prompt"`
	Mention       *bool           `json:"mention"`
	Contains      []string        `json:"contains"`
	Excludes      []string        `json:"excludes"`
	Wait          *bool           `json:"wait"`
	Working       bool            `json:"working"`
	Question      bool            `json:"question"`
	Resume        bool            `json:"resume"`
	Cancel        bool            `json:"cancel"`
	Stopped       bool            `json:"stopped"`
	Refused       bool            `json:"refused"`
	Steer         bool            `json:"steer"`
	Fork          bool            `json:"fork"`
	Command       bool            `json:"command"`
	Table         bool            `json:"table"`
	Checklist     bool            `json:"statusChecklist"`
	SettleSeconds float64         `json:"settleSeconds"`
	Edit          *Change         `json:"edit"`
	Delete        *Change         `json:"delete"`
	Long          *LongAnswer     `json:"longAnswer"`
	Files         []Attachment    `json:"attachments"`
	Attachments   json.RawMessage `json:"messageAttachments"`
	Settings      *Settings       `json:"channelSettings"`
}

type Change struct {
	Step   int    `json:"step"`
	Prompt string `json:"prompt"`
}

type LongAnswer struct {
	PreviewContains []string `json:"previewContains"`
	PreviewExcludes []string `json:"previewExcludes"`
}

type Attachment struct {
	Name string `json:"name"`
	Data string `json:"data"`
}

type Settings struct {
	Enabled json.RawMessage `json:"enabled"`
	Model   string          `json:"model"`
	Prompt  string          `json:"prompt"`
	Budget  string          `json:"budget"`
}

type Admin interface {
	Enable(channel string, on bool) error
	Model(channel, key string) error
	Prompt(channel, text string) error
	Budget(channel, usd string) error
	ModelID(key string) string
	DefaultModel() string
	AlternateModel() string
}

type Runner struct {
	Slack  *fakeslack.Slack
	Admin  Admin
	Asked  func(prompt string) bool
	Settle float64
	Wait   time.Duration
}

const statusType = "support_agent_run_status"

func Load(t testing.TB, dir string) map[string]Scenario {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no scenarios in %s: %v", dir, err)
	}
	out := map[string]Scenario{}
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		var s Scenario
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&s); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		out[strings.TrimSuffix(filepath.Base(f), ".json")] = s
	}
	return out
}

type play struct {
	t       testing.TB
	r       *Runner
	channel string
	user    string
	root    string
	sent    []string
	model   string
	held    []string
}

func (r *Runner) Run(t testing.TB, channel, user string, s Scenario) {
	p := &play{t: t, r: r, channel: channel, user: user, model: r.Admin.DefaultModel()}
	for i, step := range s.Steps {
		p.t.Logf("step %d: %s", i, first(step.Prompt))
		p.step(step)
	}
	if s.Isolation != nil {
		p.t.Logf("isolation: %s", first(s.Isolation.Prompt))
		p.root = ""
		p.step(*s.Isolation)
	}
}

func first(s string) string {
	line, _, _ := strings.Cut(s, "\n")
	return line
}

func (p *play) step(s Step) {
	p.t.Helper()
	if s.Settings != nil {
		p.settings(*s.Settings)
	}
	for i := range s.Contains {
		s.Contains[i] = strings.ReplaceAll(s.Contains[i], "{{channel.modelId}}", p.r.Admin.ModelID(p.model))
	}
	if s.Edit != nil || s.Delete != nil {
		p.change(s)
		return
	}
	text := s.Prompt
	if s.Mention == nil || *s.Mention {
		text = "<@" + fakeslack.BotUser + "> " + text
	}
	draft := fakeslack.Draft{User: p.user, Channel: p.channel, Thread: p.root, Text: text, Attachments: s.Attachments}
	for _, f := range s.Files {
		data, err := base64.StdEncoding.DecodeString(f.Data)
		if err != nil {
			p.t.Fatal(err)
		}
		draft.Files = append(draft.Files, fakeslack.File{Name: f.Name, Data: data, MIME: mime(f.Name)})
	}
	ts := p.r.Slack.Send(draft)
	if p.root == "" {
		p.root = ts
	}
	p.sent = append(p.sent, ts)
	switch {
	case s.Wait != nil && !*s.Wait:
		if s.Working {
			p.until("a working indication", func() bool { return p.working(ts) })
			if p.r.Asked != nil {
				p.until("the model request", func() bool { return p.r.Asked(s.Prompt) })
			}
		}
		p.held = append(p.held, s.Excludes...)
	case s.Refused:
		if len(s.Contains) > 0 {
			p.until("the refusal", func() bool { return containsAll(p.app(ts), s.Contains) })
		}
		p.settle(s.SettleSeconds)
		if got := p.app(ts); len(s.Contains) == 0 && len(got) > 0 {
			p.t.Fatalf("expected no answer, got:\n%s", plain(got))
		}
		p.excludes(ts, s.Excludes)
	case s.Command:
		p.until("the confirmation", func() bool { return containsAll(p.app(ts), s.Contains) })
		p.settle(s.SettleSeconds)
		if got := p.app(ts); len(got) != 1 {
			p.t.Fatalf("a command answers with one message, got %d:\n%s", len(got), plain(got))
		}
	case s.Cancel:
		p.until("the cancellation", func() bool { return containsAll(p.app(ts), s.Contains) })
		p.excludes(p.root, p.held)
	case s.Steer:
		p.until("the eyes reaction", func() bool {
			m, _ := p.r.Slack.Message(p.channel, ts)
			return len(m.Reactions["eyes"]) > 0
		})
		p.until("the answer of the corrected run", func() bool { return containsAll(p.app(p.root), s.Contains) })
		p.excludes(p.root, s.Excludes)
	case s.Question:
		p.until("the question", func() bool { return containsAll(p.app(ts), s.Contains) })
		p.excludes(ts, s.Excludes)
	case s.Fork:
		p.fork(ts)
		p.answer(p.root, s)
	default:
		if s.Working {
			p.until("a working indication", func() bool { return p.working(ts) })
		}
		p.answer(ts, s)
	}
}

func (p *play) answer(ts string, s Step) {
	p.t.Helper()
	footer := "✅ Done"
	if s.Stopped {
		footer = "⚠️ Stopped"
	}
	p.until("an answer with the footer "+footer, func() bool {
		got := p.app(ts)
		return len(got) > 0 && strings.Contains(plain(got), footer)
	})
	p.until("the end of the working indication", func() bool { return !p.working(ts) })
	got := p.app(ts)
	text := plain(got)
	if s.Long != nil {
		for _, want := range s.Long.PreviewContains {
			if !strings.Contains(text, want) {
				p.t.Fatalf("the preview lacks %q:\n%s", want, text)
			}
		}
		for _, bad := range s.Long.PreviewExcludes {
			if strings.Contains(text, bad) {
				p.t.Fatalf("the preview holds %q", bad)
			}
		}
		text = ""
		for _, m := range got {
			for _, f := range m.Files {
				if f.Name == "answer.md" {
					text = string(f.Data)
				}
			}
		}
	}
	for _, want := range s.Contains {
		if !strings.Contains(text, want) {
			p.t.Fatalf("the answer lacks %q:\n%s", want, text)
		}
	}
	for _, bad := range s.Excludes {
		if strings.Contains(text, bad) {
			p.t.Fatalf("the answer holds %q:\n%s", bad, text)
		}
	}
	if s.Table && !hasTable(got) {
		p.t.Fatalf("the answer has no table block:\n%s", blocks(got))
	}
	if s.Checklist {
		p.checklist(ts)
	}
}

func (p *play) fork(ts string) {
	p.t.Helper()
	link := regexp.MustCompile(`https://e2e\.slack\.com/archives/` + p.channel + `/p(\d{10})(\d{6})`)
	var root string
	p.until("the link to the new thread", func() bool {
		if m := link.FindStringSubmatch(plain(p.app(ts))); m != nil {
			root = m[1] + "." + m[2]
		}
		return root != ""
	})
	m, ok := p.r.Slack.Message(p.channel, root)
	if !ok || !m.FromApp() || m.ThreadTS != "" {
		p.t.Fatalf("the link does not name a top-level message of the app: %+v", m)
	}
	p.root = root
}

func (p *play) change(s Step) {
	p.t.Helper()
	before := len(p.app(p.root))
	if s.Edit != nil {
		p.r.Slack.Edit(p.channel, p.sent[s.Edit.Step], "<@"+fakeslack.BotUser+"> "+s.Edit.Prompt)
	} else {
		p.until("work on the message to delete", func() bool { return p.working(p.sent[s.Delete.Step]) || len(p.app(p.sent[s.Delete.Step])) > 0 })
		p.r.Slack.Delete(p.channel, p.sent[s.Delete.Step])
	}
	p.sent = append(p.sent, "")
	p.settle(s.SettleSeconds)
	if after := p.app(p.root); len(after) != before {
		p.t.Fatalf("a changed message must not be answered:\n%s", plain(after))
	}
	p.excludes(p.root, append(s.Excludes, p.held...))
}

func (p *play) settings(s Settings) {
	p.t.Helper()
	must := func(err error) {
		p.t.Helper()
		if err != nil {
			p.t.Fatal(err)
		}
	}
	if len(s.Enabled) > 0 {
		must(p.r.Admin.Enable(p.channel, string(s.Enabled) != "false"))
	}
	if s.Model != "" {
		if s.Model == "alternate" {
			p.model = p.r.Admin.AlternateModel()
			must(p.r.Admin.Model(p.channel, p.model))
		} else {
			p.model = p.r.Admin.DefaultModel()
			must(p.r.Admin.Model(p.channel, ""))
		}
	}
	if s.Prompt != "" {
		must(p.r.Admin.Prompt(p.channel, strings.TrimSuffix(s.Prompt, "restore")))
	}
	if s.Budget != "" {
		must(p.r.Admin.Budget(p.channel, strings.TrimSuffix(s.Budget, "restore")))
	}
}

func (p *play) working(ts string) bool {
	for _, m := range p.r.Slack.Thread(p.channel, p.root) {
		if m.FromApp() && m.MetadataType() == statusType && !m.Deleted {
			return true
		}
		if m.TS == ts && len(m.Reactions["hourglass_flowing_sand"]) > 0 {
			return true
		}
	}
	return false
}

func (p *play) app(after string) []fakeslack.Message {
	var out []fakeslack.Message
	for _, m := range p.r.Slack.Thread(p.channel, p.root) {
		if m.FromApp() && !m.Deleted && m.TS > after && m.MetadataType() != statusType {
			out = append(out, m)
		}
	}
	return out
}

func (p *play) checklist(ts string) {
	p.t.Helper()
	for _, m := range p.r.Slack.Thread(p.channel, p.root) {
		if m.TS <= ts || !m.FromApp() || m.MetadataType() != statusType {
			continue
		}
		line := slices.IndexFunc(m.Versions, func(v string) bool { return !strings.Contains(v, "*Working* · ") })
		card := slices.IndexFunc(m.Versions, func(v string) bool { return strings.Contains(v, "*Working* · ") })
		if line != 0 || card <= line {
			p.t.Fatalf("the status line must become a checklist in place, versions: %v", m.Versions)
		}
		if !m.Deleted {
			p.t.Fatal("the checklist stays after the answer")
		}
		return
	}
	p.t.Fatal("no status message was posted")
}

func (p *play) excludes(after string, bad []string) {
	p.t.Helper()
	text := plain(p.app(after))
	for _, b := range bad {
		if strings.Contains(text, b) {
			p.t.Fatalf("the thread holds %q:\n%s", b, text)
		}
	}
}

func (p *play) settle(seconds float64) {
	if seconds == 0 {
		seconds = 6
	}
	time.Sleep(time.Duration(seconds * p.r.Settle * float64(time.Second)))
}

func (p *play) until(what string, ok func() bool) {
	p.t.Helper()
	deadline := time.After(p.r.Wait)
	for {
		changed := p.r.Slack.Changed()
		if ok() {
			return
		}
		select {
		case <-changed:
		case <-time.After(200 * time.Millisecond):
		case <-deadline:
			p.t.Fatalf("waited %s for %s. Thread:\n%s\nPrivate:\n%s", p.r.Wait, what, dump(p.r.Slack.Thread(p.channel, p.root)), private(p.r.Slack.Ephemerals(p.user)))
		}
	}
}

func containsAll(messages []fakeslack.Message, want []string) bool {
	if len(messages) == 0 {
		return false
	}
	text := plain(messages)
	for _, w := range want {
		if !strings.Contains(text, w) {
			return false
		}
	}
	return true
}

func plain(messages []fakeslack.Message) string {
	var parts []string
	for _, m := range messages {
		parts = append(parts, m.Plain())
	}
	return strings.Join(parts, "\n---\n")
}

func blocks(messages []fakeslack.Message) string {
	var parts []string
	for _, m := range messages {
		parts = append(parts, string(m.Blocks))
	}
	return strings.Join(parts, "\n")
}

func hasTable(messages []fakeslack.Message) bool {
	raw := blocks(messages)
	return strings.Contains(raw, `"type":"table"`) || strings.Contains(raw, `| --- |`)
}

func dump(messages []fakeslack.Message) string {
	var b strings.Builder
	for _, m := range messages {
		fmt.Fprintf(&b, "[%s user=%s app=%v deleted=%v meta=%s reactions=%v] %s\n", m.TS, m.User, m.FromApp(), m.Deleted, m.MetadataType(), m.Reactions, cut(m.Plain(), 600))
	}
	return b.String()
}

func private(all []fakeslack.Ephemeral) string {
	var b strings.Builder
	for _, e := range all {
		fmt.Fprintf(&b, "%s\n", cut(e.Plain(), 300))
	}
	return b.String()
}

func cut(s string, n int) string {
	if len(s) > n {
		return s[:n] + "…"
	}
	return s
}

func mime(name string) string {
	switch filepath.Ext(name) {
	case ".csv":
		return "text/csv"
	case ".json":
		return "application/json"
	case ".pdf":
		return "application/pdf"
	case ".png":
		return "image/png"
	}
	return "text/plain"
}
