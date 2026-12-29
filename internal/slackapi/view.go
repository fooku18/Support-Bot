package slackapi

import (
	"cmp"
	"context"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type View struct {
	TS      string  `json:"ts"`
	Date    string  `json:"date"`
	UserID  *string `json:"userId"`
	BotName *string `json:"botName"`
	Own     bool    `json:"own,omitempty"`
	Text    string  `json:"text"`
}

const mostNamed = 30

var unprintable = regexp.MustCompile(`[\x00-\x08\x0b-\x1f\x7f]+`)

func (m Message) Read(own bool) string {
	text := m.Content()
	if own {
		text = m.Answer()
	}
	return strings.TrimSpace(unprintable.ReplaceAllString(text, " "))
}

const beforeWord = 40

func (m Message) Around(word string, own bool, limit int) View {
	v, shortened := m.View(own, limit)
	search := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(word))
	if !shortened || search.MatchString(v.Text) {
		return v
	}
	text := m.Read(own)
	if at := search.FindStringIndex(text); at != nil {
		start := len(cut(text, max(0, at[0]-beforeWord)))
		v.Text = cut(text, limit/2) + " …" + cut(text[start:], limit/2) + "…"
	}
	return v
}

func (m Message) View(own bool, limit int) (v View, shortened bool) {
	text := m.Read(own)
	v = View{TS: m.TS, Date: Date(m.TS), Own: own, Text: cut(text, limit)}
	if shortened = len(v.Text) < len(text); shortened {
		v.Text += "…"
	}
	if m.User != "" {
		v.UserID = &m.User
	}
	if m.BotID != "" {
		name := cmp.Or(m.BotProfile.Name, m.Username, m.BotID)
		v.BotName = &name
	}
	return v, shortened
}

func Date(ts string) string {
	seconds, fraction, _ := strings.Cut(ts, ".")
	s, _ := strconv.ParseInt(seconds, 10, 64)
	micro, _ := strconv.ParseInt(fraction, 10, 64)
	return time.Unix(s, micro*1000).UTC().Format("2006-01-02T15:04:05.000Z")
}

func Timestamp(at time.Time) string {
	return fmt.Sprintf("%d.%06d", at.Unix(), at.Nanosecond()/1000)
}

func (p *People) Names(ctx context.Context, c *Client, team string, views []View) map[string]string {
	var ids []string
	for _, v := range views {
		if v.UserID != nil && v.BotName == nil {
			ids = append(ids, *v.UserID)
		}
		ids = append(ids, mentionedIn(v.Text)...)
	}
	ids = first(ids, mostNamed)
	names := map[string]string{}
	for id, u := range p.Of(ctx, c, team, ids) {
		if name := u.Shown(); name != "" {
			names[id] = name
		}
	}
	return names
}

func first(ids []string, most int) []string {
	var out []string
	for _, id := range ids {
		if len(out) < most && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}
