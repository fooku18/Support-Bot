package app

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/run"
)

const (
	answered   = "answer"
	questioned = "question"
)

type trace struct {
	Question     string      `json:"question"`
	Channel      string      `json:"channel,omitempty"`
	Model        string      `json:"model"`
	ModelID      string      `json:"model_id"`
	Effort       string      `json:"effort,omitempty"`
	Outcome      string      `json:"outcome"`
	Answer       string      `json:"answer"`
	Seconds      float64     `json:"seconds"`
	Total        spent       `json:"total"`
	Steps        []traceStep `json:"steps"`
	Requests     []spent     `json:"model_requests"`
	Instructions []string    `json:"instructions"`
	Request      string      `json:"request"`
	Tools        []string    `json:"tools"`

	models *llm.Catalog
	began  time.Time
	took   []timed
}

type timed struct {
	id      string
	at      time.Time
	seconds float64
}

type traceStep struct {
	Text     string      `json:"text,omitempty"`
	Thinking string      `json:"thinking,omitempty"`
	Loaded   []string    `json:"tools_loaded,omitempty"`
	Calls    []traceCall `json:"calls,omitempty"`
	Stop     string      `json:"stop"`
}

type traceCall struct {
	Tool    string          `json:"tool"`
	Input   json.RawMessage `json:"input"`
	Result  string          `json:"result"`
	Error   bool            `json:"error,omitempty"`
	Seconds float64         `json:"seconds"`
	id      string
}

type spent struct {
	Outcome    string   `json:"outcome,omitempty" db:"outcome"`
	Input      int64    `json:"input" db:"input"`
	Output     int64    `json:"output" db:"output"`
	CacheRead  int64    `json:"cache_read" db:"cache_read"`
	CacheWrite int64    `json:"cache_write" db:"cache_write"`
	USD        *float64 `json:"usd" db:"usd"`
	Seconds    float64  `json:"seconds" db:"seconds"`
}

func newTrace(a asked, models *llm.Catalog) *trace {
	return &trace{Question: a.question, Channel: a.channel, models: models, began: time.Now()}
}

func (t *trace) Working(context.Context, run.Run) {}

func (t *trace) Ended(context.Context, run.Run) { t.called() }

func (t *trace) Calling(_ context.Context, _ run.Run, call llm.Block) {
	t.called()
	t.took = append(t.took, timed{id: call.ID, at: time.Now()})
}

func (t *trace) called() {
	if n := len(t.took); n > 0 && t.took[n-1].seconds == 0 {
		t.took[n-1].seconds = max(since(t.took[n-1].at), 0.01)
	}
}

func since(at time.Time) float64 { return time.Since(at).Round(10 * time.Millisecond).Seconds() }

func (t *trace) step(request llm.Request, reply llm.Reply) {
	t.called()
	if t.Instructions == nil {
		t.Instructions, t.Request = request.System, llm.JoinText(request.Messages[0].Blocks)
	}
	if reply.Stop == "" {
		return
	}
	now := traceStep{Stop: string(reply.Stop)}
	for _, one := range request.Tools {
		if !slices.Contains(t.Tools, one.Name) {
			t.Tools = append(t.Tools, one.Name)
			if len(t.Steps) > 0 {
				now.Loaded = append(now.Loaded, one.Name)
			}
		}
	}
	for _, b := range reply.Blocks {
		switch b.Kind {
		case llm.Text:
			now.Text += b.Text
		case llm.Reasoning:
			now.Thinking += b.Text
		case llm.Call:
			now.Calls = append(now.Calls, traceCall{Tool: b.Name, Input: b.Input, id: b.ID})
		}
	}
	t.Steps = append(t.Steps, now)
}

func (t *trace) complete(ctx context.Context, tried run.Tried, d *db.DB) error {
	t.called()
	model := t.models.Model(tried.Model)
	t.Model, t.ModelID, t.Effort, t.Outcome, t.Answer, t.Seconds = model.Key, model.ID, tried.Effort, tried.Outcome, tried.Answer, since(t.began)
	if q := tried.Question; q != nil {
		t.Outcome, t.Answer = questioned, q.Text
		if len(q.Choices) > 0 {
			t.Answer += "\n\n- " + strings.Join(q.Choices, "\n- ")
		}
	}
	t.results(tried.Messages)
	var err error
	t.Requests, err = db.All[spent](ctx, d, `select outcome, input_tokens as input, output_tokens as output, cache_read_tokens as cache_read, cache_write_tokens as cache_write, usd,
		round(duration_ms / 1000.0, 2)::float8 as seconds from model_requests where run_id = $1 order by id`, tried.ID)
	for _, one := range t.Requests {
		t.Total.add(one)
	}
	return err
}

func (t *trace) results(messages []llm.Message) {
	var results []llm.Block
	for _, m := range messages {
		for _, b := range m.Blocks {
			if b.Kind == llm.Result {
				results = append(results, b)
			}
		}
	}
	took := t.took
	for i := range t.Steps {
		for j := range t.Steps[i].Calls {
			call := &t.Steps[i].Calls[j]
			if len(took) > 0 && took[0].id == call.id {
				call.Seconds, took = took[0].seconds, took[1:]
			}
			if len(results) > 0 && results[0].ID == call.id {
				call.Result, call.Error, results = results[0].Text, results[0].Error, results[1:]
			}
		}
	}
}

func (s *spent) add(one spent) {
	s.Input, s.Output, s.CacheRead, s.CacheWrite, s.Seconds = s.Input+one.Input, s.Output+one.Output, s.CacheRead+one.CacheRead, s.CacheWrite+one.CacheWrite, s.Seconds+one.Seconds
	if one.USD != nil {
		sum := *one.USD
		if s.USD != nil {
			sum += *s.USD
		}
		s.USD = &sum
	}
}

func (s spent) row(name string) string {
	usd := "unknown"
	if s.USD != nil {
		usd = fmt.Sprintf("%.4f", *s.USD)
	}
	return fmt.Sprintf("| %s | %d | %d | %d | %d | %s | %.1f |\n", name, s.Input, s.CacheRead, s.CacheWrite, s.Output, usd, s.Seconds)
}

func (t *trace) markdown() string {
	var b strings.Builder
	part := func(title, text string) { fmt.Fprintf(&b, "# %s\n\n%s\n\n", title, strings.TrimSpace(text)) }
	part("Question", t.Question)
	part(cmp.Or(map[string]string{answered: "Answer", questioned: "The model asks"}[t.Outcome], "No answer"), t.Answer)
	model := fmt.Sprintf("%s (%s)", t.Model, t.ModelID)
	if t.Effort != "" {
		model += ", effort " + t.Effort
	}
	fmt.Fprintf(&b, "# Cost\n\n%s, %d steps, %.1f seconds\n\n| Request | Input | Cache read | Cache write | Output | USD | Seconds |\n| --- | --- | --- | --- | --- | --- | --- |\n", model, len(t.Steps), t.Seconds)
	for i, one := range t.Requests {
		name := fmt.Sprint(i + 1)
		if one.Outcome != llm.Completed {
			name += ", " + one.Outcome
		}
		b.WriteString(one.row(name))
	}
	b.WriteString(t.Total.row("together") + "\n# Steps\n\n")
	for i, s := range t.Steps {
		fmt.Fprintf(&b, "## Step %d\n\n", i+1)
		if len(s.Loaded) > 0 {
			fmt.Fprintf(&b, "Loaded: %s\n\n", strings.Join(s.Loaded, ", "))
		}
		for _, one := range []struct{ name, text string }{{"Thinking", s.Thinking}, {"Text", s.Text}} {
			if strings.TrimSpace(one.text) != "" {
				fmt.Fprintf(&b, "%s:\n\n%s\n", one.name, fenced(one.text))
			}
		}
		for _, c := range s.Calls {
			state := ""
			if c.Error {
				state = ", an error"
			}
			fmt.Fprintf(&b, "Call of `%s`, %.1f seconds%s:\n\n%s\n%s\n", c.Tool, c.Seconds, state, fenced(string(c.Input)), fenced(c.Result))
		}
	}
	b.WriteString("# What the model read\n\n")
	for _, text := range append(slices.Clone(t.Instructions), t.Request) {
		b.WriteString(fenced(text) + "\n")
	}
	fmt.Fprintf(&b, "Tools: %s\n", strings.Join(t.Tools, ", "))
	return b.String()
}

func fenced(text string) string {
	fence := "```"
	for strings.Contains(text, fence) {
		fence += "`"
	}
	return fence + "\n" + strings.TrimSpace(text) + "\n" + fence + "\n"
}
