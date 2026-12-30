package bot

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/run"
)

const (
	repeatsWithin = time.Hour
	alertsKept    = 30 * 24 * time.Hour
	wordsOfATitle = 2
	linesToATitle = 2

	textRepeated = "Same alert as at %s. "
	textAnswered = "The analysis is %s. Mention me here for a fresh one."
	textAtWork   = "I’m looking into it %s."
	textNoAnswer = "Mention me here for an analysis."
	thatThread   = "in that thread"
)

const itsRuns = `
		join conversations t on t.team_id = a.team_id and t.channel_id = a.channel_id and t.thread_ts = a.source_ts
		join runs r on r.conversation_id = t.id and r.kind = '` + run.Alert + "'"

var (
	alarming    = regexp.MustCompile(`\[(?:P[1-5]\]|Triggered|Re-Triggered|Warn|No data)`)
	stated      = regexp.MustCompile(`^[\s*_~]*(?:Triggered|Re-Triggered|Warn|No [dD]ata):`)
	links       = regexp.MustCompile(`\(https?://\S+\)|<?https?://[^\s<>|]+[|>]?`)
	uuids       = regexp.MustCompile(`(?i)\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b`)
	alertNumber = regexp.MustCompile(`^[\s*_~]*#\d+:`)
	partition   = regexp.MustCompile(`\bpartition:\d+\b`)
	bracketed   = regexp.MustCompile(`\[[^\[\]]*(?:\]|$)`)
)

func alertKey(bot, text string) []byte {
	read, lines := bot, 0
	for line := range strings.Lines(text) {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if lines++; lines > linesToATitle {
			break
		}
		line = withoutWhatChanges(line)
		read += "\n" + withoutItsEnd(line)
		if isTitle(line) {
			key := sha256.Sum256([]byte(read))
			return key[:]
		}
	}
	return nil
}

func withoutWhatChanges(line string) string {
	line = uuids.ReplaceAllString(links.ReplaceAllString(line, ""), "")
	return partition.ReplaceAllString(alertNumber.ReplaceAllString(line, ""), "partition:")
}

func withoutItsEnd(line string) string {
	return strings.TrimRightFunc(strings.Join(strings.Fields(line), " "), func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsPunct(r) || r == '>'
	})
}

func isTitle(line string) bool {
	return (alarming.MatchString(line) || stated.MatchString(line)) && wordsOutsideBrackets(stated.ReplaceAllString(line, "")) >= wordsOfATitle
}

func wordsOutsideBrackets(title string) (n int) {
	for bracketed.MatchString(title) {
		title = bracketed.ReplaceAllString(title, " ")
	}
	for _, word := range strings.Fields(title) {
		if strings.ContainsFunc(word, unicode.IsLetter) {
			n++
		}
	}
	return n
}

func (b *Bot) acceptAlert(ctx context.Context, tx pgx.Tx, t *run.Thread, m message) (Then, error) {
	first, key, err := b.repeats(ctx, tx, m)
	if err != nil {
		return Then{}, err
	}
	if key == nil {
		return b.accept(ctx, tx, t, m, run.Alert)
	}
	if first != "" {
		b.skipped(m, "repeated_alert")
		line := Reply{Subject: m.Subject, Repeats: first, Text: sameAlertAs(first) + textNoAnswer}
		return Then{Say: []Reply{line}}, b.keepAlert(ctx, tx, m, key, "")
	}
	then, err := b.accept(ctx, tx, t, m, run.Alert)
	if err != nil || len(then.Wake) == 0 {
		return then, err
	}
	return then, b.keepAlert(ctx, tx, m, key, m.key)
}

func (b *Bot) repeats(ctx context.Context, q db.Querier, m message) (first string, key []byte, err error) {
	if !m.alert() {
		return "", nil, nil
	}
	if key = alertKey(m.User, m.text); key == nil {
		return "", nil, nil
	}
	err = q.QueryRow(ctx, `select a.source_ts from alerts a`+itsRuns+`
		where a.team_id = $1 and a.channel_id = $2 and a.key = $3 and r.created_at > $4
			and (r.state in ('queued', 'working', 'asking', 'waiting') or r.outcome = 'answer')
		order by r.created_at desc limit 1`, m.Team, m.Channel, key, b.Now().Add(-repeatsWithin)).Scan(&first)
	if errors.Is(err, db.ErrNotFound) {
		return "", key, nil
	}
	return first, key, err
}

func (b *Bot) keepAlert(ctx context.Context, tx pgx.Tx, m message, key []byte, event string) error {
	now := b.Now()
	if _, err := tx.Exec(ctx, "delete from alerts where team_id = $1 and channel_id = $2 and created_at < $3", m.Team, m.Channel, now.Add(-alertsKept)); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `insert into alerts (team_id, channel_id, source_ts, key, event_key, created_at, times, since)
		select $1::text, $2::text, $3::text, $4::bytea, $5::text, $6::timestamptz, count(*) + 1, least(min(created_at), $6::timestamptz)
			from alerts where team_id = $1 and channel_id = $2 and key = $4 and source_ts <> $3
		on conflict do nothing`, m.Team, m.Channel, m.Source, key, event, now)
	return err
}

func forgetAlert(ctx context.Context, tx pgx.Tx, s access.Subject) error {
	_, err := tx.Exec(ctx, "delete from alerts where team_id = $1 and channel_id = $2 and source_ts = $3", s.Team, s.Channel, s.Source)
	return err
}

func (b *Bot) knowsAlert(ctx context.Context, s access.Subject) (known bool, err error) {
	err = b.DB.QueryRow(ctx, "select exists (select 1 from alerts where team_id = $1 and channel_id = $2 and source_ts = $3)", s.Team, s.Channel, s.Source).Scan(&known)
	return known, err
}

func sameAlertAs(first string) string {
	at := sentAt(first)
	return fmt.Sprintf(textRepeated, fmt.Sprintf("<!date^%d^{time}|%s UTC>", at.Unix(), at.UTC().Format("15:04")))
}

func (b *Bot) repeated(ctx context.Context, r Reply) (string, error) {
	slack, err := b.Guard.Slack(ctx, r.Team)
	if err != nil {
		return "", err
	}
	where := thatThread
	if link := b.permalink(ctx, slack, r.Channel, r.Repeats); link != "" {
		where = render.Link(link, thatThread)
	}
	var going, answered bool
	err = b.DB.QueryRow(ctx, `select r.state in ('queued', 'working', 'asking', 'waiting') or r.outcome = 'answer', r.outcome = 'answer' and r.answer_ts <> ''
		from alerts a`+itsRuns+` where a.team_id = $1 and a.channel_id = $2 and a.source_ts = $3 order by r.created_at desc limit 1`, r.Team, r.Channel, r.Repeats).Scan(&going, &answered)
	if err != nil && !errors.Is(err, db.ErrNotFound) {
		return "", err
	}
	if !going {
		return sameAlertAs(r.Repeats) + textNoAnswer, nil
	}
	if answered {
		return sameAlertAs(r.Repeats) + fmt.Sprintf(textAnswered, where), nil
	}
	return sameAlertAs(r.Repeats) + fmt.Sprintf(textAtWork, where), nil
}
