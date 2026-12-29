package follow

import (
	"context"
	"fmt"

	"lumi/internal/access"
	"lumi/internal/render"
	"lumi/internal/slacktransport"
)

const statusEvent = "lumi_merge_request"

func forms(text string) (all []access.Message) {
	for _, one := range render.Show(text) {
		all = append(all, access.Message{Text: one.Text, Blocks: one.Blocks})
	}
	return all
}

func (f *Follower) show(ctx context.Context, r *request, text string) error {
	if r.Message == "" {
		if r.Muted {
			return nil
		}
		sent, err := f.Guard.PostOnce(ctx, access.Post{Subject: r.subject(), After: r.Thread, Event: statusEvent, Forms: forms(text),
			Key: fmt.Sprintf("merge-request:%s:%s:%d", r.Conversation, r.ProjectID, r.Messages)})
		if err != nil {
			return err
		}
		r.Message, r.Shown = sent.ID, ""
		if sent.Fresh {
			r.Shown = text
		}
		if err := f.keep(ctx, f.DB, r, "message_ts = $3, shown = $4", r.Message, r.Shown); err != nil {
			return err
		}
	}
	if r.Shown == text {
		return nil
	}
	err := f.Guard.Update(ctx, r.subject(), r.Message, forms(text)...)
	switch {
	case err == nil:
		return f.keep(ctx, f.DB, r, "shown = $3", text)
	case slacktransport.Code(err) != "message_not_found":
		return err
	}
	r.Message, r.Messages = "", r.Messages+1
	if err := f.keep(ctx, f.DB, r, "message_ts = '', messages = $3", r.Messages); err != nil {
		return err
	}
	return f.show(ctx, r, text)
}
