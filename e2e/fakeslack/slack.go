package fakeslack

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	TeamID       = "T0E2E00001"
	AppID        = "A0E2E00001"
	BotUser      = "U0E2EBOT01"
	BotID        = "B0E2EBOT01"
	BotToken     = "xoxb-e2e-bot-token"
	AppToken     = "xapp-e2e-app-token"
	ClientID     = "1234567890.1234567890"
	ClientSecret = "0123456789abcdef0123456789abcdef"
	OAuthCode    = "e2e-oauth-code"
)

type User struct {
	ID, Name, RealName, Email string
	Title                     string
	Guest, Bot, Deleted       bool
	Admin                     bool
	Team                      string
	Grid                      []string
	Flags                     map[string]any
}

type Channel struct {
	ID, Name string
	Private  bool
	Direct   bool
	Shared   bool
	Archived bool
	Members  []string
	Topic    string
	FoundAt  string
	Flags    map[string]any
	messages []*Message
}

type File struct {
	ID, Name, MIME, User string
	Data                 []byte
	Deleted              bool
	External             bool
	Foreign              bool
	Mode                 string
	Size                 int
}

func (f *File) size() int {
	if f.Size > 0 {
		return f.Size
	}
	return len(f.Data)
}

type Message struct {
	Channel     string
	TS          string
	ThreadTS    string
	User        string
	BotID       string
	BotName     string
	Text        string
	Subtype     string
	Blocks      json.RawMessage
	Attachments json.RawMessage
	Metadata    json.RawMessage
	Files       []*File
	Reactions   map[string][]string
	Edited      bool
	Deleted     bool
	Versions    []string
	PostedAt    time.Time
	DeletedAt   time.Time
}

type Ephemeral struct {
	Channel, TS, User, ThreadTS, Text string
	Blocks                            json.RawMessage
	At                                time.Time
}

type View struct {
	TriggerID string
	View      json.RawMessage
}

type Call struct {
	Method string
	Params url.Values
	At     time.Time
}

type Fault struct {
	Error       string
	Status      int
	RetryAfter  int
	Location    string
	AfterEffect bool
	Hold        <-chan struct{}
	Deaf        bool
}

type Slack struct {
	mu         sync.Mutex
	users      map[string]*User
	channels   map[string]*Channel
	files      map[string]*File
	uploads    map[string]*File
	lateReads  int
	lateShares []lateShare
	ephemerals []Ephemeral
	views      []View
	journal    []Happening
	pressedIn  map[string]string
	triggers   map[string]bool
	calls      []Call
	refused    []string
	fault      func(method string, params url.Values) *Fault
	limit      Limit
	rates      map[string]*rate
	installed  map[string]any
	elsewhere  []string
	lacking    []string
	actions    map[string]string
	lastTS     int64
	sequence   int
	sockets    socketHub
	changed    chan struct{}
}

func New() *Slack {
	s := &Slack{
		users:     map[string]*User{},
		channels:  map[string]*Channel{},
		files:     map[string]*File{},
		uploads:   map[string]*File{},
		triggers:  map[string]bool{},
		pressedIn: map[string]string{},
		actions:   map[string]string{},
		changed:   make(chan struct{}),
	}
	s.sockets.init(s)
	s.AddUser(User{ID: BotUser, Name: "lumi", RealName: "Lumi", Bot: true})
	return s
}

func (s *Slack) Watch(t testing.TB) {
	t.Cleanup(func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, one := range s.refused {
			t.Errorf("Slack refused what the bot sent: %s", one)
		}
	})
}

func (s *Slack) AddUser(u User) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if u.Team == "" {
		u.Team = TeamID
	}
	if u.RealName == "" {
		u.RealName = u.Name
	}
	s.users[u.ID] = &u
}

func (s *Slack) AddChannel(c Channel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if old := s.channels[c.ID]; old != nil {
		c.messages = old.messages
	}
	s.channels[c.ID] = &c
}

func (s *Slack) OpenDirect(id, user string) {
	s.AddChannel(Channel{ID: id, Direct: true, Members: []string{user, BotUser}})
}

func (c *Channel) kind() string {
	switch {
	case c.Direct:
		return "im"
	case c.Private:
		return "group"
	}
	return "channel"
}

func (c *Channel) changeKind() string {
	if c.Direct {
		return "im"
	}
	return "channel"
}

func (s *Slack) Lack(scopes ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lacking = scopes
}

func (s *Slack) SetMembers(channel string, members ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.channels[channel].Members = members
}

func (s *Slack) SetShared(channel string, shared bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.channels[channel].Shared = shared
}

func (s *Slack) SetTopic(channel, topic string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.channels[channel].Topic = topic
}

func (s *Slack) SetFault(f func(method string, params url.Values) *Fault) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fault = f
}

type lateShare struct {
	channel *Channel
	message *Message
	reads   int
}

func (s *Slack) ShareLate(reads int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lateReads = reads
}

func (s *Slack) Calls(method string) []Call {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Call
	for _, c := range s.calls {
		if method == "" || c.Method == method {
			out = append(out, c)
		}
	}
	return out
}

func (s *Slack) Ephemerals(user string) []Ephemeral {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Ephemeral
	for _, e := range s.ephemerals {
		if e.User == user {
			out = append(out, e)
		}
	}
	return out
}

func (s *Slack) Views() []View {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.views)
}

func (s *Slack) Thread(channel, root string) []Message {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Message
	for _, m := range s.channels[channel].messages {
		if m.TS == root || m.ThreadTS == root {
			out = append(out, m.clone())
		}
	}
	return out
}

func (s *Slack) Channel(channel string) []Message {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Message
	for _, m := range s.channels[channel].messages {
		out = append(out, m.clone())
	}
	return out
}

func (s *Slack) Message(channel, ts string) (Message, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m := s.find(channel, ts); m != nil {
		return m.clone(), true
	}
	return Message{}, false
}

func (s *Slack) Changed() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.changed
}

func (s *Slack) DeleteFile(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files[id].Deleted = true
}

func (s *Slack) ChangeFile(id string, data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files[id].Data = data
}

func (s *Slack) FileData(id string) []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	if f := s.files[id]; f != nil {
		return slices.Clone(f.Data)
	}
	return nil
}

func (m *Message) clone() Message {
	c := *m
	c.Reactions = map[string][]string{}
	for k, v := range m.Reactions {
		c.Reactions[k] = slices.Clone(v)
	}
	c.Versions = slices.Clone(m.Versions)
	c.Files = slices.Clone(m.Files)
	return c
}

func (m Message) FromApp() bool { return m.BotID == BotID }

func (m Message) Plain() string {
	parts := []string{m.Text}
	collect(m.Blocks, &parts)
	collect(m.Attachments, &parts)
	return strings.Join(parts, "\n")
}

func (m Message) MetadataType() string {
	var meta struct {
		EventType string `json:"event_type"`
	}
	json.Unmarshal(m.Metadata, &meta)
	return meta.EventType
}

type Button struct {
	ActionID, BlockID, Value, Text string
}

func (m Message) Buttons() []Button { return buttons(m.Blocks) }

func (e Ephemeral) Buttons() []Button { return buttons(e.Blocks) }

func (e Ephemeral) Plain() string {
	parts := []string{e.Text}
	collect(e.Blocks, &parts)
	return strings.Join(parts, "\n")
}

func buttons(raw json.RawMessage) []Button {
	var blocks []struct {
		Type      string `json:"type"`
		BlockID   string `json:"block_id"`
		Accessory *element
		Elements  []element `json:"elements"`
	}
	json.Unmarshal(raw, &blocks)
	var out []Button
	for i, b := range blocks {
		if b.BlockID == "" {
			b.BlockID = fmt.Sprintf("block%d", i)
		}
		elements := b.Elements
		if b.Accessory != nil {
			elements = append(elements, *b.Accessory)
		}
		for _, e := range elements {
			if e.Type == "button" {
				out = append(out, Button{ActionID: e.ActionID, BlockID: b.BlockID, Value: e.Value, Text: e.label()})
			}
		}
	}
	return out
}

type element struct {
	Type     string          `json:"type"`
	ActionID string          `json:"action_id"`
	Value    string          `json:"value"`
	Text     json.RawMessage `json:"text"`
}

func (e element) label() string {
	var t struct {
		Text string `json:"text"`
	}
	json.Unmarshal(e.Text, &t)
	return t.Text
}

func collect(raw json.RawMessage, out *[]string) {
	if len(raw) == 0 {
		return
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return
	}
	walk(v, out)
}

func walk(v any, out *[]string) {
	switch x := v.(type) {
	case []any:
		for _, e := range x {
			walk(e, out)
		}
	case map[string]any:
		for _, key := range []string{"text", "title", "value", "fallback"} {
			if s, ok := x[key].(string); ok {
				*out = append(*out, s)
			}
		}
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			if _, ok := x[k].(string); !ok {
				walk(x[k], out)
			}
		}
	}
}

func (s *Slack) nextTS() string {
	now := time.Now().UnixMicro()
	if now <= s.lastTS {
		now = s.lastTS + 1
	}
	s.lastTS = now
	return fmt.Sprintf("%d.%06d", now/1e6, now%1e6)
}

func (s *Slack) nextID(prefix string) string {
	s.sequence++
	return fmt.Sprintf("%s0E2E%05d", prefix, s.sequence)
}

func (s *Slack) find(channel, ts string) *Message {
	c := s.channels[channel]
	if c == nil {
		return nil
	}
	for _, m := range c.messages {
		if m.TS == ts {
			return m
		}
	}
	return nil
}

func (s *Slack) touched() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *Slack) API() http.Handler { return http.HandlerFunc(s.api) }

func Permalink(channel, ts, thread string) string {
	link := fmt.Sprintf("https://e2e.slack.com/archives/%s/p%s", channel, strings.ReplaceAll(ts, ".", ""))
	if thread != "" && thread != ts {
		link += "?thread_ts=" + thread + "&cid=" + channel
	}
	return link
}
