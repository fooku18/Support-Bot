package request

import (
	"context"

	"lumi/internal/run"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

const (
	noBackground = "\n\nBackground from the earlier thread is unavailable."
	notCarried   = reason("files of the earlier thread are not carried over; share it again in this thread to include it")
)

func (c *Composer) forked(ctx context.Context, read reader, r run.Run, after string) (background string, files leftOuts, complete bool, err error) {
	var root, before string
	if err := c.DB.QueryRow(ctx, "select forked_thread, forked_ts from conversations where id = $1", r.ConversationID).Scan(&root, &before); err != nil {
		return "", nil, false, err
	}
	startsLate := r.ReadTo() == r.ThreadTS && after > r.SourceTS
	if root == "" || (after != "" && !startsLate) {
		return "", nil, true, nil
	}
	if read.known, err = c.known(ctx, r, root); err != nil {
		return "", nil, false, err
	}
	all, complete, err := read.slack.Replies(ctx, r.ChannelID, root, root, before, mostPages)
	if ctx.Err() != nil {
		return "", nil, false, ctx.Err()
	}
	if err != nil {
		c.Log.Warn("earlier thread not read; the request runs without it", "run", r.ID, "error", err)
		return noBackground, nil, slacktransport.Code(err) == "thread_not_found", nil
	}
	t := thread{Truncated: !complete}
	until := "before"
	if r.SourceTS != r.ThreadTS {
		until = "up to"
	}
	var earlier []slackapi.Message
	for _, m := range all {
		if m.TS < before && !read.leavesOut(m) || m.TS == before && until == "up to" {
			earlier = append(earlier, m)
		}
	}
	if err := c.seen(ctx, r, read.bot, earlier); err != nil {
		return "", nil, false, err
	}
	t.choose(earlier, read.bot)
	for _, f := range read.filesOf(earlier, root) {
		files = append(files, leftOut{Name: cleanName(f.Name), MIME: f.MIME, Bytes: f.Size, MessageTS: f.ts, Reason: string(notCarried)})
	}
	if len(t.Messages) > 0 {
		t.Names = c.People.Names(ctx, read.slack, r.TeamID, t.Messages)
		background = "\n\nThe request continues an earlier Slack thread. Below are that thread's messages " + until + " the request to continue it: the first one and the most recent ones" + t.asData()
	}
	return background, files, true, nil
}
