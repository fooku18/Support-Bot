package access

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"maps"
	"strings"
	"sync"
	"time"

	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slackapi/write"
	"lumi/internal/slacktransport"
)

type Subject struct {
	Team, Channel, Thread, User, Source string
}

func (s Subject) OfThread() Subject {
	s.Source = s.Thread
	return s
}

func (s Subject) Direct() bool { return settings.IsDirect(s.Channel) }

func (s Subject) IsBot() bool { return IsBot(s.User) }

func IsBot(user string) bool { return strings.HasPrefix(user, "B") }

type Denied struct {
	Reason string
}

func (d *Denied) Error() string { return "access refused: " + d.Reason }

func IsDenied(err error) bool {
	_, ok := errors.AsType[*Denied](err)
	return ok
}

const (
	notMember     = "requester_not_in_channel"
	notFullMember = "requester_not_full_member"
	unconfirmed   = "shared_channel_not_confirmed"
	deleted       = "request_deleted"
	notEnabled    = "channel_not_enabled"
	notOwnDirect  = "direct_message_of_somebody_else"
)

func NotMember(err error) bool { return deniedFor(err, notMember) }

func NotFullMember(err error) bool { return deniedFor(err, notFullMember) }

func NotEnabled(err error) bool { return deniedFor(err, notEnabled) }

func Deleted(err error) bool { return deniedFor(err, deleted) }

func SharedUnconfirmed(err error) bool { return deniedFor(err, unconfirmed) }

func deniedFor(err error, reason string) bool { return IsDenied(err) && reasonOf(err) == reason }

func reasonOf(err error) string {
	if d, ok := errors.AsType[*Denied](err); ok {
		return d.Reason
	}
	return ""
}

type notPosted struct{ error }

func (n notPosted) Unwrap() error { return n.error }

func NothingPosted(err error) bool {
	_, checked := errors.AsType[notPosted](err)
	return checked || (err != nil && !slacktransport.Unknown(err))
}

func PostRefused(err error) bool {
	_, checked := errors.AsType[notPosted](err)
	return !checked && slacktransport.Refused(err)
}

const (
	duringRun  = 60 * time.Second
	beforePost = 5 * time.Second
)

type Guard struct {
	Effects   *effect.Store
	settings  *settings.Store
	transport *slacktransport.Transport
	operator  operator
	log       *slog.Logger
	now       func() time.Time
	mu        sync.Mutex
	confirmed map[string]time.Time
	topics    map[string]*string
	seen      map[string]Visibility
}

func NewGuard(s *settings.Store, e *effect.Store, t *slacktransport.Transport, log *slog.Logger, now func() time.Time) *Guard {
	return &Guard{Effects: e, settings: s, transport: t, log: log, now: now, confirmed: map[string]time.Time{}, topics: map[string]*string{}, seen: map[string]Visibility{}}
}

type operator func(ctx context.Context, team, channel string) (settings.Channel, error)

func ForOperator(s *settings.Store, e *effect.Store, t *slacktransport.Transport, log *slog.Logger, now func() time.Time, channel operator) *Guard {
	reading := *t
	reading.ReadOnly = true
	g := NewGuard(s, e, &reading, log, now)
	g.operator = channel
	return g
}

func (g *Guard) DuringRun(ctx context.Context, s Subject) (settings.Channel, error) {
	channel, _, err := g.check(ctx, s, duringRun)
	return channel, err
}

func (g *Guard) check(ctx context.Context, s Subject, reuse time.Duration) (settings.Channel, settings.Bot, error) {
	if g.operator != nil {
		channel, err := g.operator(ctx, s.Team, s.Channel)
		return channel, settings.Bot{}, err
	}
	channel, err := g.settings.Channel(ctx, s.Team, s.Channel)
	if err != nil {
		return channel, settings.Bot{}, err
	}
	if !channel.Enabled {
		return channel, settings.Bot{}, &Denied{notEnabled}
	}
	bot, err := g.settings.Bot(ctx, s.Team)
	if errors.Is(err, db.ErrNotFound) {
		return channel, settings.Bot{}, &Denied{"workspace_not_paired"}
	}
	if err != nil {
		return channel, settings.Bot{}, err
	}
	slack := slackapi.New(g.as(bot), bot.Token)
	if s.IsBot() && !s.Direct() {
		if trusted, err := g.settings.Trusts(ctx, s.Team, s.Channel, s.User); err != nil {
			return channel, settings.Bot{}, err
		} else if !trusted {
			return channel, settings.Bot{}, &Denied{"sender_not_trusted"}
		}
	}
	if s.Direct() {
		err = g.checkDirect(ctx, slack, s, reuse)
	} else {
		err = g.confirm("member "+s.Team+" "+s.Channel+" "+s.User, reuse, func() error { return g.isMember(ctx, slack, s, channel) })
	}
	if err != nil {
		return channel, settings.Bot{}, err
	}
	if s.Source == "" {
		return channel, bot, nil
	}
	return channel, bot, g.confirm(sourcesIn(s)+s.Source, reuse, func() error { return stands(ctx, slack, s) })
}

func sourcesIn(s Subject) string { return "source " + s.Team + " " + s.Channel + " " }

func (g *Guard) Forget(s Subject) {
	g.mu.Lock()
	defer g.mu.Unlock()
	maps.DeleteFunc(g.confirmed, func(key string, _ time.Time) bool { return strings.HasPrefix(key, sourcesIn(s)) })
}

func (g *Guard) confirm(key string, reuse time.Duration, ask func() error) error {
	g.mu.Lock()
	at, ok := g.confirmed[key]
	g.mu.Unlock()
	if ok && g.now().Sub(at) < reuse {
		return nil
	}
	asked := g.now()
	err := ask()
	g.mu.Lock()
	defer g.mu.Unlock()
	if err != nil {
		delete(g.confirmed, key)
		return err
	}
	g.confirmed[key] = asked
	for k, t := range g.confirmed {
		if asked.Sub(t) > duringRun {
			delete(g.confirmed, k)
		}
	}
	return nil
}

func present(ctx context.Context, slack *slackapi.Client, channel string) (slackapi.Channel, error) {
	info, err := slack.Channel(ctx, channel)
	if slacktransport.Code(err) == "channel_not_found" {
		return info, &Denied{"channel_not_found"}
	}
	if err != nil {
		return info, err
	}
	if info.IsArchived {
		return info, &Denied{"channel_archived"}
	}
	if !info.IsMember {
		return info, &Denied{"bot_not_in_channel"}
	}
	return info, nil
}

func (g *Guard) isMember(ctx context.Context, slack *slackapi.Client, s Subject, channel settings.Channel) error {
	info, err := present(ctx, slack, s.Channel)
	if err != nil {
		return err
	}
	g.mu.Lock()
	g.topics[s.Team+" "+s.Channel] = info.Topic.Value
	g.seen[s.Team+" "+s.Channel] = Visibility{Private: info.Private(), Shared: info.Shared()}
	g.mu.Unlock()
	if info.Shared() != channel.Shared {
		if err := g.settings.SeeShared(ctx, s.Team, s.Channel, info.Shared()); err != nil {
			return err
		}
	}
	if info.Shared() && !channel.SharedConfirmed {
		return &Denied{unconfirmed}
	}
	if s.IsBot() {
		return nil
	}
	in, err := slack.IsMember(ctx, s.Channel, s.User)
	if err != nil {
		return err
	}
	if !in {
		return &Denied{notMember}
	}
	return nil
}

func (g *Guard) Topic(team, channel string) (topic string, known bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if said := g.topics[team+" "+channel]; said != nil {
		return *said, true
	}
	return "", false
}

type Visibility struct{ Private, Shared bool }

func (g *Guard) Visibility(ctx context.Context, s Subject) (Visibility, error) {
	channel, err := g.DuringRun(ctx, s)
	if err != nil {
		return Visibility{Private: true, Shared: true}, err
	}
	if s.Direct() {
		return Visibility{Private: true}, nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	live, known := g.seen[s.Team+" "+s.Channel]
	if !known {
		return Visibility{Private: true, Shared: true}, nil
	}
	return Visibility{Private: live.Private || channel.Private, Shared: live.Shared || channel.Shared}, nil
}

func (g *Guard) FullMember(ctx context.Context, s Subject) error {
	return g.fullMember(ctx, s, duringRun)
}

func (g *Guard) fullMember(ctx context.Context, s Subject, reuse time.Duration) error {
	slack, err := g.Slack(ctx, s.Team)
	if err != nil {
		return err
	}
	return g.confirm("full member "+s.Team+" "+s.User, reuse, func() error {
		user, err := slack.User(ctx, s.User)
		if err != nil && slacktransport.Code(err) != "user_not_found" {
			return err
		}
		if !user.FullMember(s.Team) {
			return &Denied{notFullMember}
		}
		return nil
	})
}

func stands(ctx context.Context, slack *slackapi.Client, s Subject) error {
	_, found, err := slack.Message(ctx, s.Channel, s.Thread, s.Source)
	if err != nil {
		return err
	}
	if !found {
		return &Denied{deleted}
	}
	return nil
}

type Message struct {
	Text         string
	Blocks       []any
	Unshared     []any
	UnsharedText string
	Metadata     *slackapi.Metadata
	InThread     bool
}

func (m Message) saysMoreToOurs() bool { return len(m.Unshared) > 0 || m.UnsharedText != "" }

func (m Message) toOurs() Message {
	if len(m.Unshared) > 0 {
		m.Blocks = m.Unshared
	}
	m.Text = cmp.Or(m.UnsharedText, m.Text)
	return m
}

func (m Message) params(s Subject) slacktransport.Params {
	p := slacktransport.Params{"channel": s.Channel, "text": m.Text}
	if len(m.Blocks) > 0 {
		p["blocks"] = m.Blocks
	}
	if m.Metadata != nil {
		p["metadata"] = m.Metadata
	}
	return p
}

func (m Message) whisper(s Subject) slacktransport.Params {
	p := m.params(s)
	p["user"] = s.User
	if m.InThread || s.Thread != s.Source {
		p["thread_ts"] = s.Thread
	}
	return p
}

func (g *Guard) forPost(ctx context.Context, s Subject) (*write.Writer, error) {
	_, bot, err := g.check(ctx, s, beforePost)
	if err != nil {
		return nil, notPosted{err}
	}
	return write.New(g.as(bot), bot.Token), nil
}

func (g *Guard) applyUnshared(ctx context.Context, s Subject, m Message) (Message, *write.Writer, error) {
	w, err := g.forPost(ctx, s)
	if err != nil || !m.saysMoreToOurs() {
		return m, w, err
	}
	if s.Direct() {
		return m.toOurs(), w, nil
	}
	asked := g.now()
	info, err := g.Present(ctx, s.Team, s.Channel)
	if err != nil {
		return m, nil, notPosted{err}
	}
	if w, err = g.forPost(ctx, s); err != nil {
		return m, nil, err
	}
	if !info.Shared() && g.now().Sub(asked) < beforePost {
		m = m.toOurs()
	}
	return m, w, nil
}

func (g *Guard) Post(ctx context.Context, s Subject, m Message) (string, error) {
	m, w, err := g.applyUnshared(ctx, s, m)
	if err != nil {
		return "", err
	}
	p := m.params(s)
	p["thread_ts"] = s.Thread
	return w.Post(ctx, p)
}

func (g *Guard) PostNew(ctx context.Context, s Subject, m Message) (string, error) {
	w, err := g.forPost(ctx, s)
	if err != nil {
		return "", err
	}
	return w.Post(ctx, m.params(s))
}

func (g *Guard) Whisper(ctx context.Context, s Subject, m Message) error {
	if s.IsBot() {
		return nil
	}
	m, w, err := g.applyUnshared(ctx, s, m)
	if err != nil {
		return err
	}
	if m.saysMoreToOurs() {
		return w.PrivateNow(ctx, m.whisper(s))
	}
	return w.Private(ctx, m.whisper(s))
}

func (g *Guard) Open(ctx context.Context, s Subject, trigger string, view any) error {
	w, err := g.forPost(ctx, s)
	if err != nil {
		return err
	}
	return w.OpenView(ctx, trigger, view)
}

func (g *Guard) Upload(ctx context.Context, s Subject, name string, data []byte) (string, error) {
	w, err := g.forPost(ctx, s)
	if err != nil {
		return "", err
	}
	file, err := w.Upload(ctx, name, data)
	if err != nil {
		return "", notPosted{err}
	}
	return file, nil
}

func (g *Guard) Share(ctx context.Context, s Subject, file, title string) error {
	w, err := g.forPost(ctx, s)
	if err != nil {
		return err
	}
	return w.Share(ctx, s.Channel, s.Thread, file, title)
}

func (g *Guard) Update(ctx context.Context, s Subject, ts string, forms ...Message) error {
	_, bot, err := g.check(ctx, s, duringRun)
	if err != nil {
		return err
	}
	w := write.New(g.as(bot), bot.Token)
	return g.first(s, forms, func(m Message) error {
		p := m.params(s)
		p["ts"] = ts
		return w.Update(ctx, p)
	})
}

func (g *Guard) first(s Subject, forms []Message, send func(m Message) error) (err error) {
	for _, m := range forms {
		if err = send(m); !PostRefused(err) || slacktransport.Code(err) == "message_not_found" {
			return err
		}
		g.log.Warn("slack refuses a form of a message", "channel", s.Channel, "thread", s.Thread, "blocks", len(m.Blocks), "error", err)
	}
	return err
}

func (g *Guard) Slack(ctx context.Context, team string) (*slackapi.Client, error) {
	bot, err := g.settings.Bot(ctx, team)
	if err != nil {
		return nil, err
	}
	return slackapi.New(g.as(bot), bot.Token), nil
}

func (g *Guard) as(bot settings.Bot) *slacktransport.Transport {
	t := *g.transport
	if g.operator == nil {
		t.Scopes = func(ctx context.Context, granted string) {
			ctx, cancel := context.WithTimeout(ctx, beforePost)
			defer cancel()
			if err := g.settings.Granted(ctx, bot, granted); err != nil {
				g.log.Warn("the scopes of the slack app cannot be stored", "error", err)
			}
		}
	}
	return &t
}
