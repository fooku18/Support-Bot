package opcache_test

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/opcache"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	reads   = "operational_notes_read"
	records = "operational_notes_record"

	other  = "C0E2EC0002"
	closed = "C0E2EC0003"
	guest  = "U0E2EP0004"
	app    = "B0E2EALERT"
)

type given map[string]any

type note struct {
	Key     string `json:"entity_key"`
	Scope   string
	Status  string
	Summary string
	Kind    string `json:"source_kind"`
	Channel string `json:"source_channel_id"`
	Name    string `json:"source_channel_name"`
	Thread  string `json:"source_thread_ts"`
	Age     int    `json:"age_minutes"`
	Expires int    `json:"expires_in_minutes"`
}

type answer struct {
	Outcome        string
	Message        string
	Note, Existing note
	Related        []note `json:"related_notes"`
}

type reading struct {
	Framing   string
	Total     int `json:"total_active"`
	Truncated bool
	Notes     []note
}

type bench struct {
	*rig.Rig
	cache    opcache.Cache
	dispatch *tool.Dispatcher
	calls    int
}

func newBench(t *testing.T) *bench {
	t.Helper()
	b := &bench{Rig: rig.New(t)}
	b.Clock.StopAt(time.Now().Truncate(time.Second))
	b.Slack.AddUser(fakeslack.User{ID: guest, Name: "guest", Guest: true})
	everybody := []string{fakeslack.BotUser, rig.Requester, rig.Colleague, guest}
	b.Slack.SetMembers(rig.Channel, everybody...)
	b.open(fakeslack.Channel{ID: other, Name: "incidents", Members: everybody}, settings.Place{})
	b.open(fakeslack.Channel{ID: closed, Name: "closed", Members: everybody, Private: true}, settings.Place{Private: true})
	_, err := b.Settings.SaveTrustedBots(t.Context(), rig.Actor, fakeslack.TeamID, []settings.TrustedBot{{BotID: app, Everywhere: true}})
	b.Must(err)
	b.cache = opcache.Cache{DB: b.DB, Guard: b.Guard, Now: b.Clock.Now}
	b.dispatch = &tool.Dispatcher{Guard: b.Guard, Log: b.Log, Latch: func(context.Context, string) error { return nil }}
	return b
}

func (b *bench) open(c fakeslack.Channel, p settings.Place) {
	b.T.Helper()
	b.Slack.AddChannel(c)
	p.TeamID, p.ChannelID, p.Name = fakeslack.TeamID, c.ID, c.Name
	b.Must(b.Settings.TurnOn(b.T.Context(), rig.Actor, p))
}

func (b *bench) run(channel, user, kind string) run.Run {
	b.T.Helper()
	d := fakeslack.Draft{Channel: channel, User: user, Text: "go"}
	if access.IsBot(user) {
		d.User, d.BotID, d.BotName = "", user, "alerts"
	}
	ts := b.Slack.Send(d)
	s := access.Subject{Team: fakeslack.TeamID, Channel: channel, Thread: ts, User: user, Source: ts}
	_, id := b.Begin(s)
	r, err := run.Find(b.T.Context(), b.DB, s.Team, channel, id)
	b.Must(err)
	r.Kind = kind
	return *r
}

func (b *bench) asks(channel, user string) run.Run {
	b.T.Helper()
	return b.run(channel, user, run.Mention)
}

func (b *bench) offers(r run.Run) tool.Offered {
	b.T.Helper()
	offered, err := b.cache.Part().Offer(b.T.Context(), r, settings.Channel{})
	b.Must(err)
	return offered
}

func (b *bench) named(r run.Run) string {
	b.T.Helper()
	var names []string
	for _, t := range b.offers(r).Tools {
		names = append(names, t.Name)
	}
	return strings.Join(names, " ")
}

func (b *bench) callAs(call string, tools []tool.Tool, r run.Run, name string, in given) tool.Result {
	b.T.Helper()
	raw, err := json.Marshal(in)
	b.Must(err)
	result, err := b.dispatch.Call(b.T.Context(), tools, name, tool.Request{Subject: r.Subject(), Run: r.ID, Conversation: r.ConversationID, Call: call, Input: raw})
	b.Must(err)
	return result
}

func (b *bench) call(r run.Run, name string, in given) tool.Result {
	b.T.Helper()
	b.calls++
	return b.callAs(strconv.Itoa(b.calls), b.offers(r).Tools, r, name, in)
}

func parsed[T any](b *bench, result tool.Result) (out T) {
	b.T.Helper()
	if result.Error {
		b.T.Fatalf("refused: %s", result.Text)
	}
	b.Must(json.Unmarshal([]byte(result.Text), &out))
	return out
}

func about(key, summary string, more ...given) given {
	in := given{"entity_key": key, "status": "investigating", "summary": summary}
	for _, one := range more {
		for name, value := range one {
			in[name] = value
		}
	}
	return in
}

var (
	byPerson = given{"stated_by_person": true}
	here     = given{"channel_only": true}
	over     = given{"status": "resolved"}
)

func (b *bench) records(r run.Run, in given) answer {
	b.T.Helper()
	return parsed[answer](b, b.call(r, records, in))
}

func (b *bench) leaves(key string, more ...given) answer {
	b.T.Helper()
	b.Clock.Advance(time.Second)
	return b.records(b.asks(rig.Channel, rig.Requester), about(key, "It is slow.", more...))
}

func (b *bench) refuses(r run.Run, in given, want string) {
	b.T.Helper()
	before := b.stored()
	if result := b.call(r, records, in); !result.Error || !strings.Contains(result.Text, want) {
		b.T.Errorf("%v: got %s, want a refusal with %q", in, result.Text, want)
	}
	if now := b.stored(); now != before {
		b.T.Errorf("%v: a refusal changed the notes from\n%s\nto\n%s", in, before, now)
	}
}

func (b *bench) stored() (all string) {
	b.T.Helper()
	b.Must(b.DB.QueryRow(b.T.Context(), "select coalesce(string_agg(n::text, E'\\n' order by n::text), '') from operational_notes n").Scan(&all))
	return all
}

func (b *bench) sees(channel, user string, query ...string) reading {
	b.T.Helper()
	in := given{}
	if len(query) > 0 {
		in["query"] = query[0]
	}
	return parsed[reading](b, b.call(b.asks(channel, user), reads, in))
}

func keys(notes []note) string {
	var out []string
	for _, n := range notes {
		out = append(out, n.Key)
	}
	return strings.Join(out, " ")
}

func (b *bench) has(want ...string) {
	b.T.Helper()
	got, err := b.DB.Query(b.T.Context(), "select entity_key from operational_notes order by entity_key")
	b.Must(err)
	defer got.Close()
	var all []string
	for got.Next() {
		var key string
		b.Must(got.Scan(&key))
		all = append(all, key)
	}
	if slices.Sort(want); !slices.Equal(all, want) {
		b.T.Errorf("the notes are %q, want %q", all, want)
	}
}
