package request

import (
	"context"
	"encoding/json"
	"strings"

	"lumi/internal/run"
	"lumi/internal/slackapi"
	"lumi/internal/weblink"
)

func (c *Composer) keepRequest(ctx context.Context, r run.Run) error {
	if !r.SendsLinks() {
		return nil
	}
	return weblink.Keep(ctx, c.DB, r.ConversationID, r.Request)
}

func (c *Composer) seen(ctx context.Context, r run.Run, bot string, read []slackapi.Message) error {
	var links, posts, runs []string
	for _, m := range read {
		switch {
		case m.User != "" && m.BotID == "":
			links = append(links, m.Read(false))
		case m.BotID == bot && m.Metadata.EventType != ForkEvent && m.Metadata.EventType != GreetingEvent && strings.TrimSpace(m.Read(true)) != "":
			var from struct {
				Run string `json:"run_id"`
			}
			json.Unmarshal(m.Metadata.EventPayload, &from)
			posts, runs = append(posts, m.TS), append(runs, from.Run)
		}
	}
	if err := weblink.Keep(ctx, c.DB, r.ConversationID, links...); err != nil || len(posts) == 0 {
		return err
	}
	var private bool
	err := c.DB.QueryRow(ctx, `select exists (select 1 from unnest($3::text[], $4::text[]) as post (ts, run) where not exists (
		select 1 from runs r join conversations c on c.id = r.conversation_id where not c.private and r.team_id = $1
			and (r.id::text = post.run or r.channel_id = $2 and (r.answer_ts = post.ts or exists (select 1 from questions q where q.run_id = r.id and q.message_ts = post.ts)))))`,
		r.TeamID, r.ChannelID, posts, runs).Scan(&private)
	if err != nil || !private {
		return err
	}
	return run.Latch(c.DB)(ctx, r.ConversationID)
}
