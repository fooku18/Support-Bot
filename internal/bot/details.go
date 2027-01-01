package bot

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"lumi/internal/render"
	"lumi/internal/run"
)

const (
	mostParts     = 95
	mostOfDetails = 200_000
	mostOfPart    = 3000
	restCut       = "_The rest of this text is cut, because Slack shows no more here._"
	noDetails     = "The details could not be opened. Press the button again; the message itself did not change."
	oldText       = "Details"
)

func (b *Bot) details(ctx context.Context, tx pgx.Tx, c Click) (Then, error) {
	d, err := run.DetailsOf(ctx, tx, c.Subject, c.Value)
	if err != nil {
		return Then{}, err
	}
	if d == nil {
		return says(noticeRefused)
	}
	return b.openOr(c, func(context.Context) (any, error) { return detailsForm(d), nil }, func(err error) string {
		if notice := refusal(c.Subject, err); notice != "" {
			return notice
		}
		return noDetails
	})
}

func detailsForm(d *run.Details) render.Block {
	parts := render.Sections(d.Text)
	if d.Answer != nil {
		answer := render.Sections(d.Answer.Text)
		who := "✓ " + render.Person(d.Answer.By) + ":"
		if len(answer) > 0 && utf8.RuneCountInString(who+" "+answer[0]) < mostOfPart/2 && !strings.HasPrefix(answer[0], "```") {
			answer[0] = who + " " + answer[0]
		} else {
			answer = append([]string{who}, answer...)
		}
		parts = append(parts, answer...)
	}
	var blocks []any
	size := 0
	for _, part := range parts {
		raw, _ := json.Marshal(part)
		if size += len(raw); len(blocks) == mostParts || size > mostOfDetails {
			blocks = append(blocks, render.Section(render.Mrkdwn(restCut)))
			break
		}
		blocks = append(blocks, render.Section(render.Mrkdwn(part)))
	}
	if links := requestLinks(d.Requests); links != "" {
		blocks = append(blocks, render.Section(render.Mrkdwn(links)))
	}
	return render.Block{"type": "modal", "callback_id": run.FoldAction, "title": render.Plain(oldText), "close": render.Plain("Close"), "blocks": blocks}
}

func requestLinks(all []run.MergeRequest) string {
	text := ""
	for _, one := range all {
		name := fmt.Sprintf("%s!%d", one.Project, one.Number)
		link := render.Escape(name)
		if strings.HasPrefix(one.URL, "https://") {
			link = render.Link(one.URL, name)
		}
		if line := "Merge request " + link + "\n"; utf8.RuneCountInString(text+line) <= mostOfPart {
			text += line
		}
	}
	return strings.TrimSuffix(text, "\n")
}
