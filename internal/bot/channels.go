package bot

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"

	"lumi/internal/integrations/crosspost"
	"lumi/internal/render"
	"lumi/internal/run"
	"lumi/internal/tool"
)

const (
	channelsForm = "cross_post_channels"
	ticksInGroup = 10
	outdatedCard = "The card showed other channels than the saved ones, so nothing was posted. Check the channels on the card and press Post again."
	cardClosed   = "This card is closed, so nothing was saved."
	noChannel    = "Select at least one channel."
	saveAgain    = "I’m busy right now. Save again in a moment."
)

func (b *Bot) addChannels() {
	b.OnClick(run.ChangeAction, b.changeChannels)
	b.OnForm(channelsForm, Form{Field: ticks(0), Failed: saveAgain, Do: b.saveChannels})
}

func ticks(group int) string { return fmt.Sprint("channels_", group) }

func (b *Bot) changeChannels(ctx context.Context, tx pgx.Tx, c Click) (Then, error) {
	t, notice, err := waiting(ctx, tx, c.Subject, c.Value)
	if err != nil || notice != "" {
		return Then{Tell: notice}, err
	}
	call, q, err := t.Question(ctx)
	if err != nil || call != c.Block {
		return Then{Tell: noticeOld}, err
	}
	at := place{Channel: c.Channel, Thread: c.Thread, Run: c.Value, Call: call}
	return b.open(c, func(context.Context) (any, error) { return channelsView(at, q), nil })
}

func channelsView(at place, q tool.Question) render.Block {
	all, chosen := crosspost.Channels(q)
	var fields []any
	for group := range slices.Chunk(all, ticksInGroup) {
		var options, ticked []any
		for _, id := range group {
			option := render.Block{"text": render.Mrkdwn("<#" + id + ">"), "value": id}
			if options = append(options, option); slices.Contains(chosen, id) {
				ticked = append(ticked, option)
			}
		}
		boxes := render.Block{"type": "checkboxes", "options": options}
		if len(ticked) > 0 {
			boxes["initial_options"] = ticked
		}
		label, first := "Post in these channels", len(fields)*ticksInGroup+1
		if len(all) > ticksInGroup {
			label = fmt.Sprintf("Channels %d to %d", first, first+len(group)-1)
		}
		fields = append(fields, field{id: ticks(len(fields)), label: label, optional: true, element: boxes}.block())
	}
	form := modal(channelsForm, "Change channels", "Save", at, fields...)
	form["close"] = render.Plain("Close")
	return form
}

func (b *Bot) saveChannels(ctx context.Context, s Submission) (*Reply, error) {
	var ticked []string
	for _, group := range s.Values {
		for _, one := range group[valueOf].Checked {
			ticked = append(ticked, one.Value)
		}
	}
	conversation := ""
	err := b.DB.Tx(ctx, func(tx pgx.Tx) error {
		t, notice, err := waiting(ctx, tx, s.Subject, s.at.Run)
		if err != nil {
			return err
		}
		if notice != "" {
			return Mistake{ticks(0), cardClosed}
		}
		call, q, err := t.Question(ctx)
		if err != nil {
			return err
		}
		if call != s.at.Call {
			return Mistake{ticks(0), cardClosed}
		}
		q, err = crosspost.Choose(q, ticked)
		if errors.Is(err, crosspost.ErrNothingChosen) {
			return Mistake{ticks(0), noChannel}
		}
		if err != nil {
			return err
		}
		conversation = t.Asked().ConversationID
		return t.Change(ctx, q)
	})
	if err == nil {
		b.Log.Info("cross-post", "outcome", "channels_saved", "run", s.at.Run, "source", s.Channel, "requester", s.User, "channels", len(ticked))
		b.Engine.Wake(conversation)
	}
	return nil, err
}
