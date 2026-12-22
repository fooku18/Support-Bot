package tool

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"lumi/internal/redact"
	"lumi/internal/settings"
)

type Integration struct {
	settings.Kind
	Tools func(ctx context.Context, c settings.Connection, credential settings.Credential) ([]Tool, error)
	Probe func(ctx context.Context, c settings.Connection, credential settings.Credential) error
}

type refused struct{ text string }

func (r *refused) Error() string { return r.text }

func Refused(format string, args ...any) error { return &refused{fmt.Sprintf(format, args...)} }

const (
	CheckEvery   = 5 * time.Minute
	longestProbe = 20 * time.Second
	probesAtOnce = 4
	unavailable  = "These assigned tools are unavailable in this run: %s. If the request needs one of them, say that it is temporarily unavailable and answer what you can without it."
)

type Connections struct {
	Settings *settings.Store
	Kinds    []Integration
	Log      *slog.Logger
}

func (c *Connections) kind(name string) (Integration, bool) {
	i := slices.IndexFunc(c.Kinds, func(k Integration) bool { return k.Name == name })
	if i < 0 {
		return Integration{Kind: settings.Kind{Name: name, Title: name}}, false
	}
	return c.Kinds[i], true
}

func (c *Connections) Tools(ctx context.Context, team, channel, run string) (tools []Tool, notice string, err error) {
	usable, err := c.Settings.UsableIn(ctx, team, channel, run)
	if err != nil {
		return nil, "", err
	}
	var missing []string
	for _, one := range usable {
		kind, known := c.kind(one.Kind)
		var its []Tool
		err := errors.New("this version of the bot has no such kind")
		if known {
			its, err = c.toolsOf(ctx, kind, one)
		}
		if err != nil {
			c.Log.Warn("connection left out", "run", run, "connection", one.ID, "kind", one.Kind, "error", redact.Secrets(err.Error()))
			missing = append(missing, kind.Title)
			continue
		}
		tools = append(tools, its...)
	}
	if len(missing) > 0 {
		notice = fmt.Sprintf(unavailable, strings.Join(missing, ", "))
	}
	return tools, notice, nil
}

func (c *Connections) toolsOf(ctx context.Context, kind Integration, one settings.Connection) ([]Tool, error) {
	if one.Problem != "" {
		return nil, errors.New(one.Problem)
	}
	credential, err := c.open(kind, one)
	if err != nil {
		return nil, err
	}
	tools, err := safely(func() ([]Tool, error) { return kind.Tools(ctx, one, credential) })
	if one.Note != "" {
		tools = slices.Clone(tools)
		for i := range tools {
			tools[i].Description += "\n\nWorkspace admin note: " + one.Note
		}
	}
	return tools, err
}

func (c *Connections) open(kind Integration, one settings.Connection) (settings.Credential, error) {
	credential, err := c.Settings.Open(one)
	if err != nil {
		return nil, err
	}
	if missing := kind.Missing(credential); missing != "" {
		return nil, fmt.Errorf("%s is missing", missing)
	}
	return credential, nil
}

func (c *Connections) Check(ctx context.Context, one settings.Connection) error {
	kind, known := c.kind(one.Kind)
	if !known {
		return nil
	}
	credential, err := c.open(kind, one)
	if err != nil {
		return c.Settings.RecordCheck(ctx, one, err.Error())
	}
	if kind.Probe == nil {
		return nil
	}
	limited, cancel := context.WithTimeout(ctx, longestProbe)
	defer cancel()
	_, err = safely(func() (any, error) { return nil, kind.Probe(limited, one, credential) })
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if no, ok := errors.AsType[*refused](err); ok {
		c.Log.Warn("connection refused by its service", "connection", one.ID, "kind", one.Kind, "reason", redact.Secrets(no.text))
		return c.Settings.RecordCheck(ctx, one, no.text)
	}
	if err != nil {
		return fmt.Errorf("the check of %s got no answer: %w", kind.Title, err)
	}
	return c.Settings.RecordCheck(ctx, one, "")
}

func (c *Connections) Watch(ctx context.Context, every time.Duration) {
	for {
		c.checkAll(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}

func (c *Connections) checkAll(ctx context.Context) {
	all, err := c.Settings.EnabledConnections(ctx)
	if err != nil {
		if ctx.Err() == nil {
			c.Log.Error("connections not checked", "error", err)
		}
		return
	}
	var checks sync.WaitGroup
	slots := make(chan struct{}, probesAtOnce)
	for _, one := range all {
		slots <- struct{}{}
		checks.Go(func() {
			defer func() { <-slots }()
			if err := c.Check(ctx, one); err != nil && ctx.Err() == nil {
				c.Log.Warn("connection not checked", "connection", one.ID, "kind", one.Kind, "error", redact.Secrets(err.Error()))
			}
		})
	}
	checks.Wait()
}
