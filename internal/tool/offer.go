package tool

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"lumi/internal/llm"
	"lumi/internal/redact"
	"lumi/internal/settings"
)

const unavailable = "These assigned tools are unavailable in this run: %s. If the request needs one of them, say that it is temporarily unavailable and answer what you can without it."

func (b *Toolbox) Offer(ctx context.Context, team, channel, run string, history []llm.Message) (Offered, error) {
	usable, err := b.Settings.UsableIn(ctx, team, channel, run)
	if err != nil {
		return Offered{}, err
	}
	all := slices.Clone(b.Own)
	var missing []string
	for _, one := range usable {
		kind, its, err := b.toolsOf(ctx, one)
		if err != nil {
			b.Log.Warn("connection left out", "run", run, "connection", one.ID, "kind", one.Kind, "error", redact.Secrets(err.Error()))
			missing = append(missing, kind.Title)
			continue
		}
		all = append(all, its...)
	}
	offered := Discover(all, history)
	if len(missing) > 0 {
		offered.System = append(offered.System, fmt.Sprintf(unavailable, strings.Join(missing, ", ")))
	}
	return offered, nil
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
	if err != nil {
		return kind, nil, err
	}
	tools, err := safely(func() ([]Tool, error) { return kind.Tools(ctx, one, credential) })
	if one.Note != "" {
		tools = slices.Clone(tools)
		for i := range tools {
			tools[i].Description += "\n\nWorkspace admin note: " + one.Note
		}
	}
	return kind, tools, err
}
