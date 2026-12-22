package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

type Kind string

const (
	Text     Kind = "text"
	Call     Kind = "call"
	Result   Kind = "result"
	Image    Kind = "image"
	Document Kind = "document"
	Native   Kind = "native"
)

type Block struct {
	Kind   Kind            `json:"kind"`
	Text   string          `json:"text,omitempty"`
	ID     string          `json:"id,omitempty"`
	Name   string          `json:"name,omitempty"`
	Input  json.RawMessage `json:"input,omitempty"`
	Error  bool            `json:"error,omitempty"`
	MIME   string          `json:"mime,omitempty"`
	Data   []byte          `json:"data,omitempty"`
	Native json.RawMessage `json:"native,omitempty"`
	Route  string          `json:"route,omitempty"`
}

type Role string

const (
	User      Role = "user"
	Assistant Role = "assistant"
)

type Message struct {
	Role   Role
	Blocks []Block
}

type ToolDef struct {
	Name        string
	Description string
	Input       any
}

type Request struct {
	System   []string
	Messages []Message
	Tools    []ToolDef
	NoTools  bool
	Effort   string
}

type Stop string

const (
	StopEnd    Stop = "end"
	StopCalls  Stop = "calls"
	StopLength Stop = "length"
	StopPause  Stop = "pause"
	StopRefuse Stop = "refuse"
)

type Usage struct {
	Input      int `json:"input"`
	Output     int `json:"output"`
	CacheRead  int `json:"cache_read"`
	CacheWrite int `json:"cache_write"`
}

type Reply struct {
	Blocks []Block
	Stop   Stop
	Usage  Usage
}

func (r Reply) Text() string { return JoinText(r.Blocks) }

func JoinText(blocks []Block) string {
	var out string
	for _, b := range blocks {
		if b.Kind == Text {
			out += b.Text
		}
	}
	return out
}

type Model struct {
	Key           string `json:"key"`
	Route         string `json:"route"`
	ID            string `json:"model"`
	Label         string `json:"label"`
	WebSearch     bool   `json:"webSearch"`
	ContextTokens int    `json:"contextTokens"`
	MaxOutput     int    `json:"maxOutputTokens"`
}

func (m Model) Name() string {
	if m.Label != "" {
		return m.Label
	}
	return m.Key
}

type Provider interface {
	Send(ctx context.Context, m Model, r Request) (Reply, error)
}

type Failure struct {
	Status     int
	Reason     string
	Retry      bool
	RetryAfter time.Duration
	Started    bool
}

func (f *Failure) Error() string {
	if f.Status > 0 {
		return fmt.Sprintf("the model answered HTTP %d: %s", f.Status, f.Reason)
	}
	return "the model did not answer: " + f.Reason
}

type Catalog struct {
	models    []Model
	fallback  string
	providers map[string]Provider
	sleep     func(ctx context.Context, d time.Duration) error
	report    func(m Model, attempt int, f *Failure, wait time.Duration)
}

func NewCatalog(raw, fallback string, providers map[string]Provider, report func(Model, int, *Failure, time.Duration)) (*Catalog, error) {
	c := &Catalog{fallback: fallback, providers: providers, report: report, sleep: sleep}
	if err := json.Unmarshal([]byte(raw), &c.models); err != nil {
		return nil, errors.New(`MODEL_CATALOG must be a JSON array such as [{"key":"opus","route":"anthropic","model":"claude-opus-5-6"}]`)
	}
	seen := map[string]bool{}
	for i, m := range c.models {
		if m.Key == "" || m.ID == "" || seen[m.Key] {
			return nil, fmt.Errorf("MODEL_CATALOG entry %d needs its own key and a model", i+1)
		}
		if providers[m.Route] == nil {
			return nil, fmt.Errorf("MODEL_CATALOG entry %q uses the route %q, which has no credentials configured", m.Key, m.Route)
		}
		seen[m.Key] = true
	}
	if !seen[fallback] {
		return nil, fmt.Errorf("MODEL_DEFAULT_KEY %q names no entry of MODEL_CATALOG", fallback)
	}
	return c, nil
}

func (c *Catalog) Model(key string) Model {
	var standard Model
	for _, m := range c.models {
		if m.Key == key {
			return m
		}
		if m.Key == c.fallback {
			standard = m
		}
	}
	return standard
}

var (
	networkWaits = []time.Duration{250 * time.Millisecond, time.Second, 3 * time.Second}
	busyWaits    = []time.Duration{2 * time.Second, 5 * time.Second, 15 * time.Second}
)

const (
	longestWait = 30 * time.Second
	retryWindow = 2 * time.Minute
)

func (c *Catalog) Send(ctx context.Context, m Model, r Request) (Reply, error) {
	start := time.Now()
	for attempt := 0; ; attempt++ {
		reply, err := c.providers[m.Route].Send(ctx, m, r)
		if err == nil || ctx.Err() != nil {
			return reply, errors.Join(err, ctx.Err())
		}
		f, ok := errors.AsType[*Failure](err)
		if !ok {
			return Reply{}, err
		}
		wait := time.Duration(-1)
		if f.Retry && !f.Started && attempt < len(networkWaits) {
			wait = networkWaits[attempt]
			if f.Status > 0 {
				wait = max(busyWaits[attempt], f.RetryAfter)
			}
			if wait > longestWait || time.Since(start)+wait > retryWindow {
				wait = -1
			}
		}
		c.report(m, attempt+1, f, wait)
		if wait < 0 {
			return Reply{}, err
		}
		if err := c.sleep(ctx, wait); err != nil {
			return Reply{}, err
		}
	}
}

func sleep(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}
