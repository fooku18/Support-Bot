package tool

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"lumi/internal/crash"
	"lumi/internal/settings"
)

type Integration struct {
	settings.Kind
	Tools    func(ctx context.Context, c settings.Connection, credential settings.Credential) ([]Tool, error)
	Together func(ctx context.Context, all []Opened) (Shared, error)
	Combine  func(reads Reads) Tool
	Searches bool
	Probe    func(ctx context.Context, c settings.Connection, credential settings.Credential) error
}

type Opened struct {
	settings.Connection
	Credential settings.Credential
}

type Shared struct {
	Tools  []Tool
	System string
}

type refused struct {
	text   string
	partly bool
}

func (r *refused) Error() string { return r.text }

func Refused(format string, args ...any) error {
	return &refused{text: fmt.Sprintf(format, args...)}
}

func PartlyRefused(format string, args ...any) error {
	return &refused{text: fmt.Sprintf(format, args...), partly: true}
}

const (
	CheckEvery   = 5 * time.Minute
	longestProbe = 20 * time.Second
	probesAtOnce = 4
)

type Toolbox struct {
	Settings *settings.Store
	Kinds    []Integration
	Own      []Tool
	Log      *slog.Logger
}

func (b *Toolbox) kind(name string) (Integration, bool) {
	i := slices.IndexFunc(b.Kinds, func(k Integration) bool { return k.Name == name })
	if i < 0 {
		return Integration{Kind: settings.Kind{Name: name, Title: name}}, false
	}
	return b.Kinds[i], true
}

func (b *Toolbox) open(kind Integration, one settings.Connection) (settings.Credential, error) {
	credential, err := b.Settings.Open(one)
	if err != nil {
		return nil, err
	}
	if missing := kind.Missing(credential); missing != "" {
		return nil, fmt.Errorf("%s is missing", missing)
	}
	return credential, nil
}

func (b *Toolbox) Check(ctx context.Context, one settings.Connection) error {
	kind, known := b.kind(one.Kind)
	if !known {
		return nil
	}
	credential, err := b.open(kind, one)
	if err != nil {
		return b.Settings.RecordCheck(ctx, one, err.Error())
	}
	if kind.Probe == nil {
		return b.Settings.RecordCheck(ctx, one, "")
	}
	limited, cancel := context.WithTimeout(ctx, longestProbe)
	defer cancel()
	_, err = crash.Safely(func() (any, error) { return nil, kind.Probe(limited, one, credential) })
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if no, ok := errors.AsType[*refused](err); ok {
		b.Log.Warn("connection refused by its service", "connection", one.ID, "kind", one.Kind, "reason", no, "partly", no.partly)
		if no.partly {
			return b.Settings.RecordWarning(ctx, one, no.text)
		}
		return b.Settings.RecordCheck(ctx, one, no.text)
	}
	if err != nil {
		return fmt.Errorf("the check of %s got no answer: %w", kind.Title, err)
	}
	return b.Settings.RecordCheck(ctx, one, "")
}

func (b *Toolbox) Watch(ctx context.Context, every time.Duration) {
	for {
		b.checkAll(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}

func (b *Toolbox) checkAll(ctx context.Context) {
	all, err := b.Settings.EnabledConnections(ctx)
	if err != nil {
		if ctx.Err() == nil {
			b.Log.Error("connections not checked", "error", err)
		}
		return
	}
	var checks crash.Group
	slots := make(chan struct{}, probesAtOnce)
	for _, one := range all {
		slots <- struct{}{}
		checks.Go(func() {
			defer func() { <-slots }()
			if err := b.Check(ctx, one); err != nil && ctx.Err() == nil {
				b.Log.Warn("connection not checked", "connection", one.ID, "kind", one.Kind, "error", err)
			}
		})
	}
	checks.Wait()
}
