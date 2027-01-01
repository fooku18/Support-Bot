package follow

import (
	"context"
	"fmt"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/slacktransport"
)

const statusEvent = "lumi_merge_request"

func forms(text string, below ...any) (all []access.Message) {
	for _, one := range render.Show(text) {
		m := access.Message{Text: one.Text, Blocks: one.Blocks}
		if m.Blocks != nil {
			m.Blocks = append(m.Blocks, below...)
		}
		all = append(all, m)
	}
	return all
}

func isGone(err error) bool { return slacktransport.Code(err) == "message_not_found" }

func (f *Follower) show(ctx context.Context, r *request, s state) error {
	wanted := s.String()
	if r.Wanted != wanted {
		if err := f.keep(ctx, f.DB, r, "wanted = $3", wanted); err != nil {
			return err
		}
		r.Wanted = wanted
	}
	if r.Place == r.ShownRun && r.Shown == wanted {
		return nil
	}
	inPlace, err := f.showInPlace(ctx, r)
	if err != nil {
		return err
	}
	shown := wanted
	if !inPlace {
		visible, err := f.showApart(ctx, r, s)
		if err != nil {
			return err
		}
		if !visible {
			shown = ""
		}
	}
	if r.Place != r.ShownRun {
		if err := f.clearOthers(ctx, r); err != nil {
			return err
		}
	}
	message, messages := r.Message, r.Messages
	if inPlace && message != "" {
		if err := f.Guard.RemoveOwn(ctx, r.subject(), message); err != nil {
			return err
		}
		message, messages = "", messages+1
	}
	if err := f.keep(ctx, f.DB, r, "shown_run = nullif($3, '')::uuid, shown = $4, message_ts = $5, messages = $6", r.Place, shown, message, messages); err != nil {
		return err
	}
	r.ShownRun, r.Shown, r.Message, r.Messages = r.Place, shown, message, messages
	return nil
}

func (f *Follower) showInPlace(ctx context.Context, r *request) (bool, error) {
	if r.Place == "" {
		return false, nil
	}
	err := f.Reshow(ctx, r.Place, r.subject())
	if isGone(err) {
		return false, nil
	}
	return err == nil, err
}

func (f *Follower) showApart(ctx context.Context, r *request, s state) (visible bool, err error) {
	all := forms(s.Text, r.placed().buttons(s.Ready, false)...)
	for {
		if r.Message == "" {
			if r.Muted {
				return false, nil
			}
			sent, err := f.Guard.PostOnce(ctx, access.Post{Subject: r.subject(), After: r.Thread, Event: statusEvent, Forms: all,
				Key: fmt.Sprintf("merge-request:%s:%s:%d", r.Conversation, r.ProjectID, r.Messages)})
			if err != nil {
				return false, err
			}
			r.Message = sent.ID
			if err := f.keep(ctx, f.DB, r, "message_ts = $3", r.Message); err != nil || sent.Fresh {
				return err == nil, err
			}
		}
		err := f.Guard.Update(ctx, r.subject(), r.Message, all...)
		if !isGone(err) {
			return err == nil, err
		}
		r.Message, r.Messages = "", r.Messages+1
		if err := f.keep(ctx, f.DB, r, "message_ts = '', messages = $3", r.Messages); err != nil {
			return false, err
		}
	}
}

func (f *Follower) clearOthers(ctx context.Context, r *request) error {
	others, err := db.Strings(ctx, f.DB, "select o.id::text from runs o join publications p on "+delivered+" where p.conversation_id = $1 and p.project_id = $2 and o.id::text <> $3 order by o.created_at",
		r.Conversation, r.ProjectID, r.Place)
	if err != nil {
		return err
	}
	for _, other := range others {
		if err := f.Reshow(ctx, other, r.subject()); err != nil && !isGone(err) {
			return err
		}
	}
	return nil
}
