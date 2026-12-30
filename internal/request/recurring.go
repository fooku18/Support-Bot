package request

import (
	"context"
	"fmt"
	"strings"

	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/slackapi"
)

const (
	mostEarlier  = 3
	alertCame    = "\nThis alert came %d times in this channel since %s."
	alertEarlier = " Earlier analyses: %s. Leads to test, not findings to repeat."
)

func (c *Composer) recurring(ctx context.Context, slack *slackapi.Client, r run.Run) (string, error) {
	often, recurs, err := r.Recurs(ctx, c.DB)
	if err != nil || !recurs {
		return "", err
	}
	text := fmt.Sprintf(alertCame, often.Times, often.Since.UTC().Format("2006-01-02 15:04 UTC"))
	answers, err := db.Strings(ctx, c.DB, `select r.answer_ts from alerts own
			join alerts a on a.team_id = own.team_id and a.channel_id = own.channel_id and a.key = own.key and a.source_ts <> own.source_ts and a.created_at between own.since and own.created_at
			join conversations t on t.team_id = a.team_id and t.channel_id = a.channel_id and t.thread_ts = a.source_ts
			join runs r on r.conversation_id = t.id and r.kind = $4 and r.outcome = 'answer' and r.answer_ts <> ''
		where own.team_id = $1 and own.channel_id = $2 and own.source_ts = $3
		order by a.created_at desc, a.source_ts desc limit $5`, r.TeamID, r.ChannelID, r.SourceTS, run.Alert, mostEarlier)
	if err != nil {
		return "", err
	}
	var links []string
	for _, ts := range answers {
		link, err := slack.Permalink(ctx, r.ChannelID, ts)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if err != nil || !strings.HasPrefix(link, "https://") {
			c.Log.Warn("slack gives no link to an earlier answer; the request runs without it", "run", r.ID, "error", err)
			continue
		}
		links = append(links, "<"+link+">")
	}
	if len(links) > 0 {
		text += fmt.Sprintf(alertEarlier, strings.Join(links, ", "))
	}
	return text, nil
}
