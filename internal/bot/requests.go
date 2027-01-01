package bot

import (
	"cmp"
	"context"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/render"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	noticeRefused   = "I can’t take this request right now."
	noticeDirect    = "I can’t answer direct messages from you at the moment. Mention me in a channel instead."
	noticeMention   = "Mention me to continue: at this point I act in this thread only on messages that mention me."
	noticeActive    = "A run is active in this thread. Mention me to add to it, or reply `stop` to stop it."
	noticeNotToStop = "There’s nothing here to stop."
	noticeNoRetry   = "There’s nothing here to try again."
	noticeCancel    = "Only the person who asked can cancel this."
	noticeRetry     = "Only the person who asked can try this again."
	noticeAnswer    = "Only the person who asked can answer this question."
	noticeFaster    = "Somebody answered this question before your reply counted, so your reply changed nothing. Write again if it still matters."
	noticeOld       = "These buttons no longer work. If a question is still open, answer it in this thread, or ask again."
	textStopped     = "Stopped."
	textStoppedBy   = "Stopped by %s."
	textCanceledBy  = "%s canceled the scheduled follow-ups in this thread."
)

func refusedDirect(s access.Subject, why error) string {
	if s.Direct() && (access.NotEnabled(why) || access.NotFullMember(why)) {
		return noticeDirect
	}
	return ""
}

func says(notice string) (Then, error) { return Then{Tell: notice}, nil }

func (b *Bot) message(ctx context.Context, m message) (Work, error) {
	if !m.mentioned && m.control != controlStop {
		channel, err := b.Settings.Channel(ctx, m.Team, m.Channel)
		var unsure error
		if m.control != "" {
			_, unsure = b.Guard.DuringRun(ctx, m.Subject)
		}
		return func(ctx context.Context, tx pgx.Tx) (Then, error) {
			return b.reply(ctx, tx, m, channel.Enabled && channel.AutoReplies, unsure)
		}, err
	}
	_, unsure := b.Guard.DuringRun(ctx, m.Subject)
	m.unsure = unsure != nil
	if access.IsDenied(unsure) {
		b.Log.Info("message refused", "event", m.key, "reason", unsure)
		return func(context.Context, pgx.Tx) (Then, error) {
			if !m.mentioned || access.NotMember(unsure) {
				return Then{}, nil
			}
			if access.SharedUnconfirmed(unsure) {
				return says(sharedNote)
			}
			return says(cmp.Or(refusedDirect(m.Subject, unsure), noticeRefused))
		}, nil
	}
	if unsure != nil {
		unsure = fmt.Errorf("slack does not confirm who may use the bot: %w", unsure)
	}
	if m.command != "" {
		if unsure != nil {
			return nil, unsure
		}
		return b.command(ctx, m)
	}
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		var err error
		if m.dropped, err = drop(ctx, tx, m); err != nil {
			return Then{}, err
		}
		if m.dropped && unsure != nil {
			return Then{}, unsure
		}
		if m.IsBot() {
			if _, err := settings.LockChannel(ctx, tx, m.Team, m.Channel); err != nil {
				return Then{}, err
			}
		}
		t, err := run.Lock(ctx, tx, m.Subject)
		if err != nil {
			return Then{}, err
		}
		if t != nil {
			if unsure != nil {
				if others, err := m.endsOthers(ctx, t); others || err != nil {
					return Then{}, cmp.Or(err, unsure)
				}
			}
			halted, err := b.halt(ctx, tx, m, unsure == nil)
			if err != nil {
				return Then{}, err
			}
			if then, done, err := b.controlled(ctx, tx, t, m); done || err != nil {
				if halted && len(then.Interrupt) == 0 && then.Say == nil {
					then.Tell = textStopped
				}
				return then, err
			}
			if m.Direct() && t.Asked() != nil {
				if m.files > 0 || m.text == "" {
					return says(run.OpenQuestion)
				}
				return b.answer(ctx, t, m, m.text)
			}
			if _, q, err := t.Question(ctx); err != nil {
				return Then{}, err
			} else if q.Holds && m.mentioned {
				if m.files > 0 || m.text == "" || !q.Takes(m.User, t.Asked().UserID) {
					return says(run.OpenQuestion)
				}
				return b.answer(ctx, t, m, m.text)
			}
			if r := m.corrects(t); r != nil && r.SourceTS != m.Source && m.files == 0 && m.text != "" {
				return Then{Seen: true}, t.Correct(ctx, r, m.User, m.Source, m.text)
			}
		}
		if m.dropped {
			return says(textStopped)
		}
		if !m.mentioned {
			return Then{}, nil
		}
		return b.accept(ctx, tx, t, m, m.mentionKind())
	}, nil
}

func (m message) unaffordable(notice string) (Then, error) {
	if m.IsBot() && m.Thread != m.Source {
		return Then{}, nil
	}
	return Then{Say: []Reply{{Subject: m.Subject, After: m.Source, Text: notice}}}, nil
}

func (m message) mentionKind() string {
	if m.IsBot() {
		return run.BotMention
	}
	return run.Mention
}

func (m message) endsOthers(ctx context.Context, t *run.Thread) (bool, error) {
	if m.control == "" {
		r := cmp.Or(t.Asked(), m.corrects(t))
		return r != nil && r.UserID != m.User, nil
	}
	if m.control != controlStop || t.Others(m.User) {
		return m.control != controlStatus && t.Others(m.User), nil
	}
	planned, err := t.Planned(ctx)
	return notOnly(planned, m.User), err
}

func notOnly(users []string, user string) bool {
	return slices.ContainsFunc(users, func(one string) bool { return one != user })
}

func (b *Bot) accept(ctx context.Context, tx pgx.Tx, t *run.Thread, m message, kind string) (Then, error) {
	if over, err := b.overLimit(ctx, tx, m); over != "" || err != nil {
		return b.skipped(m, over), err
	}
	if err := unmute(ctx, t, m); err != nil {
		return Then{}, err
	}
	conversation, created, err := run.Accept(ctx, tx, run.Start{Subject: m.Subject, EventKey: m.key, Kind: kind, Text: m.raw})
	if err != nil || !created {
		return Then{}, err
	}
	b.Log.Info("run accepted", "event", m.key, "kind", kind, "conversation", conversation)
	then := Then{Wake: []string{conversation}}
	if t == nil || !m.mentioned {
		return then, nil
	}
	if t.Asked() != nil {
		then.Interrupt = append(then.Interrupt, *t.Asked())
	}
	return overtake(ctx, t, m, then)
}

func overtake(ctx context.Context, t *run.Thread, m message, then Then) (Then, error) {
	if !m.mentioned || m.IsBot() || m.unsure {
		return then, nil
	}
	replaced, err := t.GiveWay(ctx)
	then.Interrupt = append(then.Interrupt, replaced...)
	then.Seen = t.Asked() == nil && t.Busy()
	return then, err
}

func unmute(ctx context.Context, t *run.Thread, m message) error {
	if t == nil || !t.Muted || !m.mentioned || m.IsBot() {
		return nil
	}
	return t.Mute(ctx, false)
}

func (b *Bot) controlled(ctx context.Context, tx pgx.Tx, t *run.Thread, m message) (then Then, done bool, err error) {
	if m.control == "" {
		return Then{}, false, nil
	}
	asked, stopped := t.Asked(), t.Stopped(m.User)
	switch m.control {
	case controlStatus:
		then, err = says(t.Status())
		return then, true, err
	case controlStop:
		planned, err := t.Planned(ctx)
		if err != nil {
			return Then{}, true, err
		}
		if err := t.CancelPlanned(ctx); err != nil {
			return Then{}, true, err
		}
		steered := t.Steered
		ended, public, err := t.Stop(ctx, fmt.Sprintf(textStoppedBy, render.Person(m.User)))
		switch {
		case public:
			return Then{Interrupt: ended}, true, err
		case notOnly(planned, m.User):
			return Then{Interrupt: ended, Say: []Reply{{Subject: m.Subject.OfThread(), After: m.Source, Text: fmt.Sprintf(textCanceledBy, render.Person(m.User))}}}, true, err
		case len(ended) > 0 || stopped != nil || len(planned) > 0 || m.dropped || steered:
			return Then{Interrupt: ended, Tell: textStopped}, true, err
		case m.mentioned || t.Newest().UserID == m.User:
			return Then{Tell: noticeNotToStop}, true, err
		}
		return Then{}, true, err
	case controlCancel:
		if r := t.Unfinished(m.User); r != nil && (r.UserID == m.User || m.mentioned && !m.dropped) {
			public, err := t.Cancel(ctx, r, textStopped)
			then := Then{Interrupt: []run.Run{*r}}
			if !public {
				then.Tell = textStopped
			}
			return then, true, err
		}
		switch {
		case stopped != nil && stopped.Belongs(m.User):
			return Then{Tell: textStopped}, true, t.Drop(ctx, stopped)
		case m.dropped:
			return Then{Tell: textStopped}, true, nil
		case stopped == nil:
			return Then{Tell: noticeNotToStop}, true, nil
		}
		return Then{Tell: noticeCancel}, true, nil
	}
	if asked != nil {
		_, q, err := t.Question(ctx)
		if err != nil {
			return Then{}, true, err
		}
		if q.Anyone && m.IsBot() || asked.UserID != m.User && (m.argument == "" || !m.mentioned) {
			return Then{Tell: run.OpenQuestion}, true, nil
		}
		then, err = b.answer(ctx, t, m, cmp.Or(m.argument, m.text))
		return then, true, err
	}
	if stopped != nil && m.control != controlAnswer {
		if over, err := b.overLimit(ctx, tx, m); over != "" || err != nil {
			return b.skipped(m, over), true, err
		}
		if err := unmute(ctx, t, m); err != nil {
			return Then{}, true, err
		}
		if then, err = b.again(ctx, t, stopped, m.User); err == nil && len(then.Wake) > 0 {
			then, err = overtake(ctx, t, m, then)
		}
		return then, true, err
	}
	return Then{}, false, nil
}

func (b *Bot) answer(ctx context.Context, t *run.Thread, m message, text string) (Then, error) {
	_, err := t.Answer(ctx, t.Asked(), "", tool.Answer{By: m.User, Text: text})
	return Then{Interrupt: []run.Run{*t.Asked()}}, err
}

func (b *Bot) again(ctx context.Context, t *run.Thread, r *run.Run, user string) (Then, error) {
	if !r.Belongs(user) {
		return says(noticeRetry)
	}
	return Then{Wake: []string{r.ConversationID}}, t.Again(ctx, r)
}

func (b *Bot) reply(ctx context.Context, tx pgx.Tx, m message, automatic bool, unsure error) (Then, error) {
	dropped, err := drop(ctx, tx, m)
	if err != nil {
		return Then{}, err
	}
	m.dropped = dropped
	first, err := undecidedStart(ctx, tx, m.Subject)
	if err != nil {
		return Then{}, err
	}
	t, err := run.Lock(ctx, tx, m.Subject)
	if err != nil || m.ignored() {
		return Then{}, err
	}
	if t == nil {
		if m.dropped {
			return says(textStopped)
		}
		return Then{Lane: first}, nil
	}
	asked := t.Asked()
	mine := t.Newest().UserID == m.User || t.Correctable(m.User, false) != nil
	if asked != nil {
		mine = asked.UserID == m.User
	}
	concerned := t.Concerns(m.User)
	ofBot := m.control != "" && asked == nil && t.StoppedOfBot(m.User) && (m.triesAgain() || !concerned)
	switch {
	case ofBot && access.IsDenied(unsure):
		return Then{}, nil
	case ofBot && unsure != nil:
		return Then{}, unsure
	}
	if asked != nil && !mine && automatic && !t.Muted {
		if then, done, err := b.answerOfColleague(ctx, t, m); done || err != nil {
			return then, err
		}
	}
	if mine || ofBot || m.dropped || concerned {
		if then, done, err := b.controlled(ctx, tx, t, m); done || err != nil {
			return then, err
		}
	}
	switch {
	case t.Muted || asked != nil && !mine:
		return Then{}, nil
	case asked != nil && m.files == 0:
		return b.answerTyped(ctx, t, m)
	case !automatic:
		return Then{}, nil
	case asked != nil:
		return says(run.OpenQuestion)
	case !mine && (m.text == "" || m.control != "" && m.control != controlAnswer || t.Newest().Retry && !t.Newest().Belongs(m.User)):
		return Then{}, nil
	}
	return Then{Lane: m.event}, nil
}

func (b *Bot) answerTyped(ctx context.Context, t *run.Thread, m message) (Then, error) {
	_, q, err := t.Question(ctx)
	switch {
	case err != nil:
		return Then{}, err
	case !q.Takes(m.User, t.Asked().UserID):
		return b.skipped(m, "answer_of_an_app"), nil
	case q.Approval && m.toSomebodyElse():
		return b.skipped(m, "addressed_elsewhere"), nil
	}
	return b.answer(ctx, t, m, m.text)
}

func (b *Bot) deleted(ctx context.Context, tx pgx.Tx, m message) (Then, error) {
	if err := dropDeleted(ctx, tx, m.Subject); err != nil {
		return Then{}, err
	}
	withdrawn, err := run.Withdraw(ctx, tx, m.Subject)
	if err != nil {
		return Then{}, err
	}
	if err := forgetAlert(ctx, tx, m.Subject); err != nil {
		return Then{}, err
	}
	then := Then{Interrupt: withdrawn}
	for _, r := range withdrawn {
		if r.SourceTS != m.Source && r.Unshown() {
			then.Say = append(then.Say, Reply{Subject: r.Subject(), Private: true, Notice: true, Text: run.NoticeWithheld})
		}
	}
	return then, nil
}
