package decide

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lumi/internal/llm"
)

const (
	forThread  = "thread"
	forMessage = "message"
	forAlert   = "alert"
	atOnce     = 8
	pace       = 2 * time.Second
)

var Prompts = []string{forThread, forMessage, forAlert}

var nobody llm.Caller

type Set struct {
	Prompts map[string]string
	Cases   []Case
}

type Case struct {
	Prompt, Name, Expected string
	ask                    func(context.Context, *Decider) (bool, error)
}

type known struct {
	Name     string `json:"name"`
	Expected string `json:"expected"`
}

type threadCase struct {
	known
	Bot     string `json:"bot"`
	Earlier []struct {
		By   string `json:"by"`
		Own  bool   `json:"own"`
		App  bool   `json:"app"`
		Text string `json:"text"`
	} `json:"earlier"`
	Newest struct {
		By   string `json:"by"`
		Text string `json:"text"`
	} `json:"newest"`
}

type newCase struct {
	known
	Channel      string `json:"channel"`
	Instructions string `json:"instructions"`
	Text         string `json:"text"`
	Files        int    `json:"files"`
}

func ReadCases(in io.Reader) (Set, error) {
	raw, err := io.ReadAll(in)
	if err != nil {
		return Set{}, err
	}
	var document struct {
		Prompts map[string]string            `json:"prompts"`
		Cases   map[string][]json.RawMessage `json:"cases"`
	}
	if err := strictly(raw, &document); err != nil {
		return Set{}, fmt.Errorf("the standard input is no valid document: %w", err)
	}
	set := Set{Prompts: document.Prompts}
	for _, prompt := range slices.Concat(slices.Sorted(maps.Keys(document.Prompts)), slices.Sorted(maps.Keys(document.Cases))) {
		if !slices.Contains(Prompts, prompt) {
			return Set{}, fmt.Errorf("there is no prompt %q; use %s", prompt, strings.Join(Prompts, ", "))
		}
	}
	for _, prompt := range Prompts {
		text, replaced := document.Prompts[prompt]
		switch {
		case replaced && strings.TrimSpace(text) == "":
			return Set{}, fmt.Errorf("the text for the prompt %s is empty", prompt)
		case replaced && len(document.Cases[prompt]) == 0:
			return Set{}, fmt.Errorf("the prompt %s is replaced, but has no case", prompt)
		}
		names := map[string]bool{}
		for i, raw := range document.Cases[prompt] {
			c, err := readCase(prompt, raw)
			if err == nil && names[c.Name] {
				err = errors.New("another one has this name")
			}
			if err != nil {
				return Set{}, fmt.Errorf("%s case %d %q: %w", prompt, i+1, c.Name, err)
			}
			names[c.Name] = true
			set.Cases = append(set.Cases, c)
		}
	}
	if len(set.Cases) == 0 {
		return Set{}, errors.New("there is no case")
	}
	return set, nil
}

func strictly(raw []byte, into any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(into); err != nil {
		return errors.New(strings.TrimPrefix(err.Error(), "json: "))
	}
	if _, err := d.Token(); err != io.EOF {
		return errors.New("more follows after the document")
	}
	return nil
}

func readCase(prompt string, raw json.RawMessage) (Case, error) {
	var about known
	var ask func(context.Context, *Decider) (bool, error)
	var err error
	if prompt == forThread {
		about, ask, err = readThread(raw)
	} else {
		about, ask, err = readNew(raw, prompt == forAlert)
	}
	c := Case{Prompt: prompt, Name: about.Name, Expected: about.Expected, ask: ask}
	switch {
	case err != nil:
		return c, err
	case strings.TrimSpace(c.Name) == "":
		return c, errors.New(`it needs "name"`)
	case c.Expected != "reply" && c.Expected != "silent":
		return c, errors.New(`"expected" must be reply or silent`)
	}
	return c, nil
}

func readThread(raw json.RawMessage) (known, func(context.Context, *Decider) (bool, error), error) {
	var c threadCase
	if err := strictly(raw, &c); err != nil {
		return c.known, nil, err
	}
	t := Thread{Bot: c.Bot, Newest: Said{By: c.Newest.By, Text: c.Newest.Text}}
	for i, s := range c.Earlier {
		if (s.By == "") != s.Own || s.Own && s.App {
			return c.known, nil, fmt.Errorf(`message %d of "earlier" needs either "by" or "own"`, i+1)
		}
		t.Earlier = append(t.Earlier, Said(s))
	}
	if t.Newest.By == "" || strings.TrimSpace(t.Newest.Text) == "" {
		return c.known, nil, errors.New(`"newest" needs "by" and "text"`)
	}
	return c.known, func(ctx context.Context, d *Decider) (bool, error) { return d.InThread(ctx, nobody, t) }, nil
}

func readNew(raw json.RawMessage, app bool) (known, func(context.Context, *Decider) (bool, error), error) {
	var c newCase
	if err := strictly(raw, &c); err != nil {
		return c.known, nil, err
	}
	switch {
	case c.Channel == "":
		return c.known, nil, errors.New(`it needs "channel"`)
	case strings.TrimSpace(c.Text) == "" && (app || c.Files < 1):
		return c.known, nil, errors.New(`it needs "text"`)
	}
	n := New{App: app, Channel: c.Channel, Instructions: c.Instructions, Text: c.Text, Files: c.Files}
	return c.known, func(ctx context.Context, d *Decider) (bool, error) { return d.NewMessage(ctx, nobody, n) }, nil
}

type Result struct {
	Case
	Right, Wrong, Failed, NotMade int
	Err                           error
}

func (s Set) Try(ctx context.Context, d *Decider, times int) (results []Result, limited bool) {
	starting, stop := context.WithCancel(ctx)
	defer stop()
	var refused atomic.Bool
	models := *d.Models
	models.Record = func(_ context.Context, a llm.Attempt) {
		if a.Status == http.StatusTooManyRequests {
			refused.Store(true)
			stop()
		}
	}
	asked := &Decider{Models: &models, Model: d.Model, Prompts: s.Prompts}
	for _, c := range s.Cases {
		results = append(results, Result{Case: c, NotMade: times})
	}
	next := time.NewTimer(0)
	defer next.Stop()
	places := make(chan struct{}, atOnce)
	var lock sync.Mutex
	var wait sync.WaitGroup
calls:
	for i, c := range s.Cases {
		for range times {
			select {
			case <-starting.Done():
			case places <- struct{}{}:
			}
			select {
			case <-starting.Done():
			case <-next.C:
			}
			if starting.Err() != nil {
				break calls
			}
			next.Reset(pace)
			wait.Go(func() {
				defer func() { <-places }()
				reply, err := c.ask(ctx, asked)
				lock.Lock()
				defer lock.Unlock()
				r := &results[i]
				r.NotMade--
				switch {
				case err != nil:
					r.Failed, r.Err = r.Failed+1, err
					f, ok := errors.AsType[*llm.Failure](err)
					limited = limited || ok && f.Status == http.StatusTooManyRequests
				case reply == (c.Expected == "reply"):
					r.Right++
				default:
					r.Wrong++
				}
			})
		}
	}
	wait.Wait()
	leftOut := slices.ContainsFunc(results, func(r Result) bool { return r.NotMade > 0 })
	return results, limited || refused.Load() && leftOut
}
