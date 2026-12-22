package bot

import (
	"context"

	"github.com/jackc/pgx/v5"

	"lumi/internal/render"
	"lumi/internal/request"
	"lumi/internal/settings"
)

const (
	sendFeedback = "send_feedback"
	feedbackForm = "feedback"
	aboutReports = "Your feedback is stored in this bot's settings, where its admins and everyone with access to the settings can read it. A report contains your Slack user, this channel, a link to the thread if you sent the command in one, and the text below. Messages of the thread are not attached."
)

func (b *Bot) addFeedback() {
	b.OnCommand(Command{Name: "feedback", Args: "[text]", Short: "to the people who run me", Long: "send written feedback to the operators of this bot", Do: offerFeedback})
	b.OnClick(sendFeedback, b.writeFeedback)
	b.OnForm(feedbackForm, b.storeFeedback)
}

func offerFeedback(_ context.Context, c Call) (Work, error) {
	return answers(Reply{Subject: c.Subject, Private: true, Text: "Send feedback to the people who run this bot.", Blocks: []any{
		render.Section(render.Plain("Send feedback to the people who run this bot.")),
		render.Buttons("feedback", render.Button{Action: sendFeedback, Text: "Send feedback", Value: c.Thread + ":" + c.Source}),
	}}), nil
}

func (b *Bot) writeFeedback(_ context.Context, _ pgx.Tx, c Click) (Then, error) {
	return b.open(c, func(ctx context.Context) (any, error) {
		at := placeOf(c)
		draft, err := b.draft(ctx, c, at)
		if err != nil {
			return nil, err
		}
		about, text := aboutReports, render.Head(draft, boxHolds)
		if text != draft {
			about += " Your text was cut to 3,000 characters."
		}
		return modal(feedbackForm, "Send feedback", "Send", at,
			render.Section(render.Plain(about)), field{id: "feedback", label: "Feedback", element: box(text)}.block()), nil
	})
}

func (b *Bot) draft(ctx context.Context, c Click, at place) (string, error) {
	workspace, err := b.Settings.Workspace(ctx, c.Team)
	if err != nil {
		return "", err
	}
	slack, err := b.Guard.Slack(ctx, c.Team)
	if err != nil {
		return "", err
	}
	m, found, err := slack.Message(ctx, c.Channel, at.Thread, at.Source)
	if err != nil || !found || m.User != c.User {
		return "", err
	}
	command, text, _ := b.find(request.Command(m.Text, workspace.BotUserID))
	if command.Name != "feedback" {
		return "", nil
	}
	return text, nil
}

func (b *Bot) storeFeedback(ctx context.Context, s Submission) (any, error) {
	at, who, err := s.place()
	if err != nil {
		return nil, err
	}
	if _, err := b.Guard.DuringRun(ctx, who); err != nil {
		if no := refusal(err); no != "" {
			return wrong("feedback", no), nil
		}
		return nil, err
	}
	if at.Thread == at.Source {
		who.Thread = ""
	}
	thanks := Reply{Subject: who, Private: true, Text: "Thanks, your feedback was sent."}
	err = b.DB.Tx(ctx, func(tx pgx.Tx) error {
		report := settings.Report{TeamID: s.Team, ChannelID: at.Channel, ThreadTS: who.Thread, SourceTS: at.Source, UserID: s.User, Text: s.text("feedback")}
		if err := settings.SaveReport(ctx, tx, report); err != nil {
			return err
		}
		return thanks.queue(ctx, tx)
	})
	if no := refusal(err); no != "" {
		return wrong("feedback", no), nil
	}
	if err == nil {
		b.lanes.Wake(thanks.lane())
	}
	return nil, err
}
