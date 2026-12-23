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
	offered := Offered{Tools: append(slices.Clone(without.from(b.Own)), now.tools...)}
	for _, one := range now.combining {
		reads := b.reads(now, team, channel, run, without, one)
		if len(reads.Tools) > 0 {
			kind, _ := b.kind(one.Kind)
			offered.Tools = append(offered.Tools, noted(one, kind.Combine(reads))...)
		}
	}
	var missing []string
	for _, m := range now.missing {
		b.Log.Warn("connection left out", "run", run, "connection", m.id, "kind", m.kind.Name, "error", m.why)
		missing = append(missing, m.kind.Title)
	}
	if len(missing) > 0 {
		offered.System = []string{fmt.Sprintf(unavailable, strings.Join(missing, ", "))}
	}
	return offered, nil
}

type assigned struct {
	tools     []Tool
	combining []settings.Connection
	missing   []missing
}

type missing struct {
	id   string
	kind Integration
	why  error
}

func (b *Toolbox) assigned(ctx context.Context, team, channel, run string, without Without) (assigned, error) {
	usable, err := b.Settings.UsableIn(ctx, team, channel, run)
	var now assigned
	for _, one := range usable {
		kind, its, err := b.toolsOf(ctx, one)
		switch {
		case err != nil:
			now.missing = append(now.missing, missing{one.ID, kind, err})
		case kind.Combine != nil:
			now.combining = append(now.combining, one)
		default:
			now.tools = append(now.tools, noted(one, without.from(its)...)...)
		}
	}
	return now, err
}

func (b *Toolbox) toolsOf(ctx context.Context, one settings.Connection) (Integration, []Tool, error) {
	kind, known := b.kind(one.Kind)
	if !known {
		return kind, nil, errors.New("this version of the bot has no such kind")
	}
	if one.Problem != "" {
		return kind, nil, errors.New(one.Problem)
	}
	credential, err := b.open(kind, one)
	if err != nil || kind.Combine != nil {
		return kind, nil, err
	}
	tools, err := crash.Safely(func() ([]Tool, error) { return kind.Tools(ctx, one, credential) })
	return kind, tools, err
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
