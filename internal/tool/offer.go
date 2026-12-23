package tool

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"lumi/internal/crash"
	"lumi/internal/settings"
)

const unavailable = "These assigned tools are unavailable in this run: %s. If the request needs one of them, say that it is temporarily unavailable and answer what you can without it."

type Without func(t Tool) bool

func (w Without) from(tools []Tool) []Tool {
	if w == nil {
		return tools
	}
	return slices.DeleteFunc(slices.Clone(tools), w)
}

func (b *Toolbox) Offer(ctx context.Context, team, channel, run string, without Without) (Offered, error) {
	now, err := b.assigned(ctx, team, channel, run, without)
	if err != nil {
		return Offered{}, err
	}
	offered := Offered{Tools: append(slices.Clone(without.from(b.Own)), now.tools...), System: now.system}
	if now.searching != nil {
		offered.Searches = 1
		offered.Searched = func(ctx context.Context) { b.used(ctx, *now.searching, channel) }
	}
	for _, one := range now.combining {
		reads := b.reads(now, team, channel, run, without, one)
		if len(reads.Tools) > 0 {
			kind, _ := b.kind(one.Kind)
			offered.Tools = append(offered.Tools, b.recorded(one, noted(one, kind.Combine(reads)))...)
		}
	}
	var missing []string
	for _, m := range now.missing {
		b.Log.Warn("connection left out", "run", run, "connection", m.one.ID, "kind", m.kind.Name, "error", m.why)
		missing = append(missing, m.one.Called(m.kind.Title))
	}
	if len(missing) > 0 {
		offered.System = append(offered.System, fmt.Sprintf(unavailable, strings.Join(missing, ", ")))
	}
	return offered, nil
}

type assigned struct {
	tools     []Tool
	system    []string
	searching *settings.Connection
	combining []settings.Connection
	missing   []missing
}

type missing struct {
	one  settings.Connection
	kind Integration
	why  error
}

func (b *Toolbox) assigned(ctx context.Context, team, channel, run string, without Without) (assigned, error) {
	usable, err := b.Settings.UsableIn(ctx, team, channel, run)
	var now assigned
	together := map[string][]Opened{}
	for _, one := range usable {
		kind, credential, err := b.ready(one)
		var its []Tool
		if err == nil && kind.Tools != nil {
			its, err = crash.Safely(func() ([]Tool, error) { return kind.Tools(ctx, one, credential) })
		}
		switch {
		case err != nil:
			now.missing = append(now.missing, missing{one, kind, err})
		case kind.Combine != nil:
			now.combining = append(now.combining, one)
		case kind.Together != nil:
			together[kind.Name] = append(together[kind.Name], Opened{one, credential})
		default:
			now.tools = append(now.tools, b.recorded(one, noted(one, without.from(its)...))...)
			if kind.Searches {
				now.searching = &one
			}
		}
	}
	for _, kind := range b.Kinds {
		all := together[kind.Name]
		if len(all) == 0 {
			continue
		}
		shared, err := crash.Safely(func() (Shared, error) { return kind.Together(ctx, all) })
		if err != nil {
			for _, one := range all {
				now.missing = append(now.missing, missing{one.Connection, kind, err})
			}
			continue
		}
		now.tools = append(now.tools, without.from(shared.Tools)...)
		if shared.System != "" {
			now.system = append(now.system, shared.System)
		}
	}
	return now, err
}

func (b *Toolbox) ready(one settings.Connection) (Integration, settings.Credential, error) {
	kind, known := b.kind(one.Kind)
	if !known {
		return kind, nil, errors.New("this version of the bot has no such kind")
	}
	if one.Problem != "" {
		return kind, nil, errors.New(one.Problem)
	}
	credential, err := b.open(kind, one)
	return kind, credential, err
}

func (b *Toolbox) recorded(one settings.Connection, tools []Tool) []Tool {
	out := slices.Clone(tools)
	for i, t := range out {
		out[i].run = func(ctx context.Context, r Request) (Result, error) {
			b.used(ctx, one, r.Channel)
			return t.run(ctx, r)
		}
	}
	return out
}

func (b *Toolbox) used(ctx context.Context, one settings.Connection, channel string) {
	if err := b.Settings.Used(ctx, one.ID, channel); err != nil {
		b.Log.Warn("use of a connection not stored", "connection", one.ID, "kind", one.Kind, "error", err)
	}
}

func noted(one settings.Connection, tools ...Tool) []Tool {
	if one.Note == "" {
		return tools
	}
	out := slices.Clone(tools)
	for i := range out {
		note := "\n\nWorkspace admin note: " + one.Note
		out[i].Description += note
		if out[i].Short != "" {
			out[i].Short += note
		}
	}
	return out
}
