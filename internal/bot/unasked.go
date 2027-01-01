package bot

import (
	"cmp"
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/decide"
	"lumi/internal/llm"
	"lumi/internal/request"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

const (
	decisionsAtOnce   = 8
	oldest            = 15 * time.Minute
	mostJudged        = 200
	mostNewRuns       = 30
	mostBotRuns       = 100
	mostBotRunsInARow = 10
	requestsToRead    = 4
	pagesOfThread     = 10
)

func (m message) wanted(c settings.Channel) bool {
	return c.Enabled && (m.isNew() && c.NewThreads || !m.isNew() && c.AutoReplies)
}

func (b *Bot) skipped(m message, reason string) Then {
	if reason != "" {
		b.Log.Info("automatic reply skipped", "reason", reason, "channel", m.Channel, "message_ts", m.Source, "thread_ts", m.Thread)
	}
	return Then{}
}

func (b *Bot) judge(ctx context.Context, m message) (Work, error) {
	places := b.replies
	if m.isNew() {
		places = b.starts
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case places <- struct{}{}:
	}
	defer func() { <-places }()
	reason, err := b.unwanted(ctx, m)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		b.skipped(m, reason)
		return nothing, nil
	}
	yes, reason, err := b.verdict(ctx, m)
	if err != nil {
		return nil, err
	}
	if !yes {
		b.skipped(m, reason)
		return nothing, nil
	}
	denied, err := b.denied(ctx, m)
	if err != nil {
		return nil, err
	}
	if denied != "" {
		b.skipped(m, denied)
		return nothing, nil
	}
	return func(ctx context.Context, tx pgx.Tx) (Then, error) {
		channel, err := settings.LockChannel(ctx, tx, m.Team, m.Channel)
		if err != nil {
			return Then{}, err
		}
		if !m.wanted(channel) {
			return b.skipped(m, "turned_off"), nil
		}
		then, err := b.act(ctx, tx, m)
		if len(then.Wake) > 0 || len(then.Interrupt) > 0 || then.Seen || then.Tell != "" {
			b.Log.Info("automatic reply accepted", "reason", reason, "channel", m.Channel, "message_ts", m.Source, "thread_ts", m.Thread)
		}
		return then, err
	}, nil
}

func (b *Bot) unwanted(ctx context.Context, m message) (reason string, err error) {
	channel, err := b.Settings.Channel(ctx, m.Team, m.Channel)
	switch {
	case err != nil:
		return "", err
	case !m.wanted(channel):
		return "turned_off", nil
	case m.ignored():
		return "empty_or_command", nil
	case m.isNew() && m.opensWithSomebodyElse():
		return "addressed_elsewhere", nil
	case b.Now().Sub(sentAt(m.Source)) > oldest:
		return "too_old", nil
	}
	if reason, err = b.overLimit(ctx, b.DB, m); err != nil {
		return "", err
	}
	if reason != "" {
		first, _, err := b.repeats(ctx, b.DB, m)
		if first == "" || err != nil {
			return reason, err
		}
	}
	var judged int
	if err := b.DB.QueryRow(ctx, "select count(*) from model_requests where team_id = $1 and channel_id = $2 and at > $3 and purpose = $4", m.Team, m.Channel, b.Now().Add(-time.Hour), decide.Purpose).Scan(&judged); err != nil {
		return "", err
	}
	if judged >= mostJudged {
		return "too_many_decisions", nil
	}
	if m.isNew() && judged >= mostNewRuns {
		err := settings.WithinBudget(ctx, b.DB, m.Team, m.Channel)
		if used, over := errors.AsType[*settings.UsedUp](err); over {
			return used.Scope() + "_budget_used_up", nil
		}
		if err != nil {
			return "", err
		}
	}
	return b.denied(ctx, m)
}

func (b *Bot) denied(ctx context.Context, m message) (reason string, err error) {
	_, err = b.Guard.DuringRun(ctx, m.Subject)
	if denied, ok := errors.AsType[*access.Denied](err); ok {
		return denied.Reason, nil
	}
	if err != nil && ctx.Err() == nil && m.alert() {
		b.Log.Warn("slack does not confirm the access; the run checks it again", "event", m.key, "error", err)
		return "", nil
	}
	return "", err
}

func (m message) alert() bool { return m.isNew() && m.IsBot() }

func sentAt(ts string) time.Time {
	seconds, _, _ := strings.Cut(ts, ".")
	n, _ := strconv.ParseInt(seconds, 10, 64)
	return time.Unix(n, 0)
}

func (b *Bot) verdict(ctx context.Context, m message) (yes bool, reason string, err error) {
	if !m.isNew() && m.text == "" {
		return true, "files_only", nil
	}
	yes, err = b.ask(ctx, m)
	if ctx.Err() != nil {
		return false, "", ctx.Err()
	}
	if err != nil {
		b.Log.Warn("no verdict about a message", "event", m.key, "error", err)
		return m.alert(), "decider_unavailable", nil
	}
	return yes, "decider", nil
}

func (b *Bot) ask(ctx context.Context, m message) (bool, error) {
	who := llm.Caller{Team: m.Team, Channel: m.Channel, Thread: m.Thread, User: m.User}
	if m.isNew() {
		channel, err := b.Settings.Channel(ctx, m.Team, m.Channel)
		if err != nil {
			return false, err
		}
		return b.Decider.NewMessage(ctx, who, decide.New{App: m.IsBot(), Channel: channel.Name, Instructions: channel.Instructions, Text: m.text, Files: m.files})
	}
	earlier, err := b.before(ctx, m)
	if err != nil {
		return false, err
	}
	return b.Decider.InThread(ctx, who, decide.Thread{Bot: m.bot, Earlier: earlier, Newest: decide.Said{By: m.User, Text: m.raw}})
}

func (b *Bot) before(ctx context.Context, m message) ([]decide.Said, error) {
	var from string
	err := b.DB.QueryRow(ctx, `select case when count(*) < $4 then $3 else min(source_ts) end from (select distinct source_ts from runs where team_id = $1 and channel_id = $2 and thread_ts = $3
		order by source_ts desc limit $4) newest`, m.Team, m.Channel, m.Thread, requestsToRead).Scan(&from)
	if err != nil {
		return nil, err
	}
	slack, err := b.Guard.Slack(ctx, m.Team)
	if err != nil {
		return nil, err
	}
	all, complete, err := slack.Replies(ctx, m.Channel, m.Thread, from, m.Source, pagesOfThread)
	if err != nil {
		return nil, err
	}
	if !complete {
		return nil, errors.New("too much was said in the thread since its latest requests")
	}
	self, err := b.Settings.Workspace(ctx, m.Team)
	if err != nil {
		return nil, err
	}
	folded, err := run.Folded(ctx, b.DB, m.Team, m.Channel, m.Thread)
	if err != nil {
		return nil, err
	}
	slackapi.Unfold(all, self.BotID, folded)
	var out []decide.Said
	for _, one := range all {
		own := one.BotID != "" && one.BotID == self.BotID
		kind := one.Metadata.EventType
		switch {
		case one.Deleted(), one.TS < from, one.TS >= m.Source, own && (kind == request.ReplyEvent || kind == run.StatusEvent), !own && request.Command(one.Text, m.bot, false) != "":
		case own:
			out = append(out, decide.Said{Own: true, Text: one.Answer()})
		case one.User == m.User:
			out = append(out, decide.Said{By: m.User, Text: one.Content()})
		default:
			out = append(out, decide.Said{By: sender(one), App: one.BotID != "", Text: one.Content()})
		}
	}
	return out, nil
}

func (b *Bot) act(ctx context.Context, tx pgx.Tx, m message) (Then, error) {
	t, err := run.Lock(ctx, tx, m.Subject)
	if err != nil {
		return Then{}, err
	}
	if t != nil {
		if then, done, err := b.joinIn(ctx, tx, t, m); done || err != nil {
			return then, err
		}
	}
	kind := run.Reply
	switch {
	case m.isNew():
		kind = run.NewMessage
	case m.steers(t):
		kind = run.Steer
	}
	if m.alert() {
		return b.acceptAlert(ctx, tx, t, m)
	}
	return b.accept(ctx, tx, t, m, kind)
}

func (b *Bot) joinIn(ctx context.Context, tx pgx.Tx, t *run.Thread, m message) (then Then, done bool, err error) {
	unread := func(r *run.Run) *run.Run {
		if r == nil || r.Read(m.Source) {
			return nil
		}
		return r
	}
	asked, own, steers := t.Asked(), unread(t.Correctable(m.User, false)), m.steers(t)
	if own == nil && steers {
		own = unread(t.Changing(m.User))
	}
	switch {
	case t.Muted:
		return b.skipped(m, "muted"), true, nil
	case m.waited.run != "":
		then, err := b.answerDecided(ctx, t, m)
		return then, true, err
	case asked != nil && asked.UserID != m.User:
		_, q, err := t.Question(ctx)
		if err == nil && unread(asked) != nil && q.Takes(m.User, asked.UserID) && !m.toSomebodyElse() {
			return Then{Tell: run.OpenQuestion}, true, nil
		}
		return b.skipped(m, "question_open"), true, err
	}
	asked = unread(asked)
	switch {
	case asked != nil && (m.files > 0 || asked.MayChange()):
		return Then{Tell: run.OpenQuestion}, true, nil
	case own != nil && m.files == 0 && own.MayChange() && !steers:
		return Then{Tell: noticeActive}, true, nil
	}
	if own = cmp.Or(own, asked); own != nil && m.files == 0 {
		return Then{Seen: true}, true, t.Correct(ctx, own, m.User, m.Source, m.text)
	}
	read, err := t.Read(ctx, m.Source)
	switch {
	case err != nil:
		return Then{}, true, err
	case read:
		return b.skipped(m, "later_request"), true, nil
	case t.Newest().Retry && t.Newest().Belongs(m.User):
		return Then{Tell: noticeMention}, true, nil
	case t.Newest().Retry:
		return b.skipped(m, "stopped_request"), true, nil
	}
	return Then{}, false, nil
}

func (b *Bot) overLimit(ctx context.Context, q db.Querier, m message) (reason string, err error) {
	if !m.IsBot() && !m.isNew() {
		return "", nil
	}
	var fresh, ofBots, inARow int
	err = q.QueryRow(ctx, `select count(*) filter (where kind in ($5, $6)), count(*) filter (where user_id like 'B%'),
			count(*) filter (where user_id like 'B%' and thread_ts = $4 and created_at > coalesce((select max(created_at) from runs
				where team_id = $1 and channel_id = $2 and thread_ts = $4 and user_id not like 'B%' and kind <> $7), '-infinity'))
		from runs where team_id = $1 and channel_id = $2 and created_at > $3`, m.Team, m.Channel, b.Now().Add(-time.Hour), m.Thread, run.NewMessage, run.Alert, run.FollowUp).Scan(&fresh, &ofBots, &inARow)
	switch {
	case err != nil:
		return "", err
	case m.isNew() && fresh >= mostNewRuns:
		return "too_many_new_messages", nil
	case m.IsBot() && ofBots >= mostBotRuns:
		return "too_many_requests_of_bots", nil
	case m.IsBot() && inARow >= mostBotRunsInARow:
		return "bots_among_themselves", nil
	}
	return "", nil
}

const (
	undecided = `handled_at is null and (id like 'reply:%' or id like 'new:%') and lane <> $1
		and payload->>'team_id' = $2 and payload->'event'->>'channel' = $3`
	ofThread = "coalesce(payload->'event'->>'thread_ts', payload->'event'->>'ts') = $4"
	ofSender = "$5 in ('', coalesce(payload->'event'->>'user', ''), coalesce(payload->'event'->>'bot_id', ''))"
)

func drop(ctx context.Context, tx pgx.Tx, m message) (dropped bool, err error) {
	whose := ""
	switch m.control {
	case controlStop:
	case controlCancel:
		whose = m.User
	default:
		return false, nil
	}
	tag, err := tx.Exec(ctx, "update slack_events set "+closed+" where "+undecided+" and "+ofThread+" and "+ofSender, laneOf(m.Subject), m.Team, m.Channel, m.Thread, whose)
	return tag.RowsAffected() > 0, err
}

func dropDeleted(ctx context.Context, tx pgx.Tx, s access.Subject) error {
	_, err := tx.Exec(ctx, "update slack_events set "+closed+" where "+undecided+" and $4 in (payload->'event'->>'ts', payload->'event'->>'thread_ts')", laneOf(s), s.Team, s.Channel, s.Source)
	return err
}

func startOf(s access.Subject) string {
	return strings.Join([]string{kindNew, s.Team, s.Channel, s.Thread}, ":")
}

func undecidedStart(ctx context.Context, q db.Querier, s access.Subject) (lane string, err error) {
	err = q.QueryRow(ctx, "select id from slack_events where id = $1 and handled_at is null", startOf(s)).Scan(&lane)
	if errors.Is(err, db.ErrNotFound) {
		return "", nil
	}
	return lane, err
}
