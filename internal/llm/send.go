package llm

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"time"
)

type Attempt struct {
	For      Caller
	Model    Model
	Effort   string
	At       time.Time
	Duration time.Duration
	Status   int
	Outcome  string
	Usage    Usage
}

const (
	Completed   = "completed"
	failed      = "failed"
	interrupted = "interrupted"
)

type Report func(m Model, attempt int, f *Failure, wait time.Duration)

type Catalog struct {
	Record    func(ctx context.Context, a Attempt)
	models    []Model
	fallback  string
	providers map[string]Provider
	report    Report
}

func NewCatalog(raw, fallback string, providers map[string]Provider, report func(Model, int, *Failure, time.Duration)) (*Catalog, error) {
	models, err := parse(raw)
	if err != nil {
		return nil, err
	}
	for _, m := range models {
		if providers[m.Route] == nil {
			return nil, fmt.Errorf("MODEL_CATALOG entry %q: there is no route %q; use anthropic, openai, vertex-claude or vertex-gemini", m.Key, m.Route)
		}
	}
	if !slices.ContainsFunc(models, func(m Model) bool { return m.Key == fallback }) {
		return nil, fmt.Errorf("MODEL_DEFAULT_KEY %q names no entry of MODEL_CATALOG", fallback)
	}
	return &Catalog{models: models, fallback: fallback, providers: providers, report: report}, nil
}

var aboutTool = regexp.MustCompile(`(?i)\btools?\b|tool_reference|defer`)

var waits = []time.Duration{2 * time.Second, 5 * time.Second, 15 * time.Second}

const (
	longestWait = 30 * time.Second
	retryWindow = 2 * time.Minute
)

func (c *Catalog) Send(ctx context.Context, m Model, r Request) (Reply, error) {
	start, whole, neutral := time.Now(), r, false
	r, own, err := prepare(m, whole, neutral)
	if err != nil {
		return Reply{}, err
	}
	for attempt := 0; ; attempt++ {
		reply, err := c.try(ctx, m, r)
		if err == nil || ctx.Err() != nil {
			return reply, errors.Join(err, ctx.Err())
		}
		f, ok := errors.AsType[*Failure](err)
		if !ok {
			return Reply{}, err
		}
		wait := time.Duration(-1)
		if f.Retry && attempt < len(waits) {
			wait = max(waits[attempt], f.RetryAfter)
			if wait > longestWait || f.Status > 0 && time.Since(start)+wait > retryWindow {
				wait = -1
			}
		}
		if deferred := m.defers() && len(whole.Findable) > 0; f.Status == http.StatusBadRequest && (own || deferred) {
			if wait = 0; deferred && (!own || aboutTool.MatchString(f.Reason)) {
				whole.Findable = nil
			} else {
				neutral = true
			}
			if r, own, err = prepare(m, whole, neutral); err != nil {
				return Reply{}, err
			}
		}
		c.report(m, attempt+1, f, wait)
		if wait < 0 {
			return Reply{}, f
		}
		if err := sleep(ctx, wait); err != nil {
			return Reply{}, err
		}
	}
}

func (c *Catalog) try(ctx context.Context, m Model, r Request) (Reply, error) {
	a := Attempt{For: r.For, Model: m, Effort: r.Effort, At: time.Now(), Status: http.StatusOK, Outcome: Completed}
	reply, err := c.providers[m.Route].Send(ctx, m, r)
	if err != nil {
		a.Status, a.Outcome = 0, failed
		if f, ok := errors.AsType[*Failure](err); ok {
			a.Status = f.Status
		}
		if ctx.Err() != nil {
			a.Outcome = interrupted
		}
	}
	if c.Record != nil {
		a.Duration, a.Usage = time.Since(a.At), reply.Usage
		c.Record(context.WithoutCancel(ctx), a)
	}
	if err != nil {
		return Reply{}, err
	}
	return reply, nil
}

func sleep(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

const (
	askTime   = 5 * time.Second
	askOutput = 2_048
)

func (c *Catalog) Ask(ctx context.Context, m Model, r Request) (json.RawMessage, error) {
	m.MaxOutput = min(m.MaxOutput, askOutput)
	r.Effort = cmp.Or(r.Effort, "low")
	r, _, err := prepare(m, r, false)
	if err != nil {
		return nil, err
	}
	for attempt := 0; ; attempt++ {
		answer, again, err := c.ask(ctx, m, r)
		if err == nil || !again || attempt > 0 || ctx.Err() != nil {
			return answer, err
		}
		if err := sleep(ctx, waits[0]); err != nil {
			return nil, err
		}
	}
}

func (c *Catalog) ask(ctx context.Context, m Model, r Request) (json.RawMessage, bool, error) {
	limited, cancel := context.WithTimeout(ctx, askTime)
	defer cancel()
	reply, err := c.try(limited, m, r)
	if err != nil {
		if limited.Err() != nil {
			return nil, true, fmt.Errorf("the model gave no short answer within %s", askTime)
		}
		f, ok := errors.AsType[*Failure](err)
		return nil, ok && f.Retry, err
	}
	answer := json.RawMessage(reply.Text())
	var object map[string]json.RawMessage
	if reply.Stop != StopEnd || json.Unmarshal(answer, &object) != nil || object == nil {
		return nil, reply.Stop != StopRefuse, fmt.Errorf("the model gave no complete short answer (it ended with %q)", reply.Stop)
	}
	return answer, false, nil
}
