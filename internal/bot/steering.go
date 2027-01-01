package bot

import (
	"cmp"
	"context"
	"strings"

	"lumi/internal/run"
)

type waited struct{ run, call string }

const betweenParts = "|"

func (w waited) lane(event string) string {
	return strings.Join([]string{event, w.run, w.call}, betweenParts)
}

func judging(event, lane string) (w waited, yes bool) {
	if lane == event {
		return w, true
	}
	rest, yes := strings.CutPrefix(lane, event+betweenParts)
	w.run, w.call, _ = strings.Cut(rest, betweenParts)
	return w, yes
}

func (m message) steers(t *run.Thread) bool {
	return t != nil && t.Steered && !m.IsBot() && !m.toSomebodyElse()
}

func (m message) corrects(t *run.Thread) *run.Run {
	return cmp.Or(t.Correctable(m.User, true), t.Changing(m.User))
}

func (b *Bot) answerOfColleague(ctx context.Context, t *run.Thread, m message) (then Then, done bool, err error) {
	call, q, err := t.Question(ctx)
	if err != nil || m.text == "" || !q.Takes(m.User, t.Asked().UserID) || m.control != "" && m.control != controlAnswer && !q.Offers(m.text) {
		return Then{}, false, err
	}
	if q.Approval && m.toSomebodyElse() {
		return b.skipped(m, "addressed_elsewhere"), true, nil
	}
	return Then{Lane: waited{t.Asked().ID, call}.lane(m.event)}, true, nil
}

func (b *Bot) answerDecided(ctx context.Context, t *run.Thread, m message) (Then, error) {
	call, _, err := t.Question(ctx)
	if err != nil {
		return Then{}, err
	}
	if asked := t.Asked(); asked == nil || asked.ID != m.waited.run || call != m.waited.call {
		answered, err := t.Settled(ctx, m.waited.run, m.waited.call)
		if answered {
			return Then{Tell: noticeFaster}, err
		}
		return b.skipped(m, "question_gone"), err
	}
	shown, err := t.Shown(ctx, m.Source)
	if err != nil {
		return Then{}, err
	}
	if !shown || m.files > 0 {
		return says(run.OpenQuestion)
	}
	return b.answer(ctx, t, m, cmp.Or(m.argument, m.text))
}
