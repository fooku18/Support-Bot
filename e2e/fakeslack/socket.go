package fakeslack

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type envelope struct {
	id      string
	kind    string
	payload reply
	sent    time.Time
	retries int
	acked   bool
	written bool
	ack     json.RawMessage
}

type socketHub struct {
	slack     *Slack
	mu        sync.Mutex
	conns     map[*websocket.Conn]context.Context
	envelopes []*envelope
	sequence  int
	responses []Response
	inbox     chan *envelope
	disorder  func(kind string) []time.Duration
}

type Response struct {
	URL  string
	Body json.RawMessage
}

func (h *socketHub) init(s *Slack) {
	h.slack = s
	h.conns = map[*websocket.Conn]context.Context{}
}

func (h *socketHub) ticket() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sequence++
	return fmt.Sprintf("ticket-%d", h.sequence)
}

func (s *Slack) Socket() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer conn.CloseNow()
		conn.SetReadLimit(4 << 20)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		h := &s.sockets
		h.write(ctx, conn, reply{"type": "hello", "num_connections": 1, "connection_info": reply{"app_id": AppID}, "debug_info": reply{"host": "e2e", "approximate_connection_time": 3600}})
		h.mu.Lock()
		h.conns[conn] = ctx
		var pending []*envelope
		for _, e := range h.envelopes {
			if !e.acked && (e.kind == "events_api" || !e.written) {
				pending = append(pending, e)
			}
		}
		h.mu.Unlock()
		defer func() {
			h.mu.Lock()
			delete(h.conns, conn)
			h.mu.Unlock()
		}()
		for _, e := range pending {
			h.deliver(e)
		}
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var ack struct {
				EnvelopeID string          `json:"envelope_id"`
				Payload    json.RawMessage `json:"payload"`
			}
			if json.Unmarshal(data, &ack) != nil {
				continue
			}
			h.mu.Lock()
			for _, e := range h.envelopes {
				if e.id == ack.EnvelopeID {
					e.acked, e.ack = true, ack.Payload
				}
			}
			h.mu.Unlock()
		}
	})
}

func (h *socketHub) write(ctx context.Context, conn *websocket.Conn, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Write(ctx, websocket.MessageText, data)
}

func (h *socketHub) enqueue(kind string, payload reply) *envelope {
	h.mu.Lock()
	h.sequence++
	e := &envelope{id: fmt.Sprintf("env-%06d", h.sequence), kind: kind, payload: payload}
	h.envelopes = append(h.envelopes, e)
	inbox := h.inbox
	if inbox == nil && h.disorder != nil {
		defer h.mu.Unlock()
		h.scatter(e)
		return e
	}
	h.mu.Unlock()
	if inbox != nil {
		h.deliver(e)
		return e
	}
	go h.deliver(e)
	return e
}

func (s *Slack) DeliverTo(handle func(id, kind string, payload json.RawMessage) (reply any, err error)) {
	h := &s.sockets
	inbox := make(chan *envelope, 1000)
	h.mu.Lock()
	h.inbox = inbox
	for _, e := range h.envelopes {
		if !e.acked {
			inbox <- e
		}
	}
	h.mu.Unlock()
	go func() {
		for e := range inbox {
			payload, _ := json.Marshal(e.payload)
			reply, err := handle(e.id, e.kind, payload)
			ack, _ := json.Marshal(reply)
			h.mu.Lock()
			if err == nil {
				e.acked, e.ack = true, ack
			}
			h.mu.Unlock()
		}
	}()
}

func (h *socketHub) deliver(e *envelope) {
	h.mu.Lock()
	if inbox := h.inbox; inbox != nil {
		h.mu.Unlock()
		inbox <- e
		return
	}
	var conn *websocket.Conn
	var ctx context.Context
	for c, x := range h.conns {
		conn, ctx = c, x
		break
	}
	if conn == nil || e.acked {
		h.mu.Unlock()
		return
	}
	frame := reply{"envelope_id": e.id, "type": e.kind, "accepts_response_payload": e.kind == "interactive", "payload": e.payload}
	if e.kind == "events_api" {
		frame["retry_attempt"] = e.retries
		frame["retry_reason"] = ""
		if e.retries > 0 {
			frame["retry_reason"] = "timeout"
		}
	}
	e.sent = time.Now()
	wait := []time.Duration{3 * time.Second, time.Minute, 5 * time.Minute}
	if e.retries < len(wait) && e.kind == "events_api" {
		time.AfterFunc(wait[e.retries], func() {
			h.mu.Lock()
			again := !e.acked
			e.retries++
			h.mu.Unlock()
			if again {
				h.deliver(e)
			}
		})
	}
	h.mu.Unlock()
	if h.write(ctx, conn, frame) == nil {
		h.mu.Lock()
		e.written = true
		h.mu.Unlock()
	}
}

func (s *Slack) Connected() bool { return s.Connections() > 0 }

func (s *Slack) Connections() int {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	return len(s.sockets.conns)
}

func (s *Slack) Delivered() int {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	n := 0
	for _, e := range s.sockets.envelopes {
		if e.written {
			n++
		}
	}
	return n
}

func (s *Slack) Cut() {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	for conn := range s.sockets.conns {
		delete(s.sockets.conns, conn)
		go conn.CloseNow()
	}
}

func (s *Slack) Refresh() {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	for conn, ctx := range s.sockets.conns {
		delete(s.sockets.conns, conn)
		go func() {
			s.sockets.write(ctx, conn, reply{"type": "disconnect", "reason": "refresh_requested", "debug_info": reply{"host": "e2e"}})
			time.AfterFunc(10*time.Second, func() { conn.CloseNow() })
		}()
	}
}

func (s *Slack) Unacknowledged() int {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	n := 0
	for _, e := range s.sockets.envelopes {
		if !e.acked {
			n++
		}
	}
	return n
}

func (s *Slack) Redeliver() { s.Repeat(math.MaxInt) }

func (s *Slack) RepeatMention(channel, ts string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	view := s.messageView(s.find(channel, ts), true)
	view["type"], view["channel"], view["event_ts"] = "app_mention", channel, ts
	s.sockets.event(channel, view)
}

func (h *socketHub) event(channel string, event reply) {
	h.mu.Lock()
	h.sequence++
	id := fmt.Sprintf("Ev0E2E%06d", h.sequence)
	h.mu.Unlock()
	h.enqueue("events_api", reply{
		"token": "synthetic", "team_id": TeamID, "context_team_id": TeamID, "context_enterprise_id": nil, "api_app_id": AppID, "event": event, "type": "event_callback",
		"event_id": id, "event_time": time.Now().Unix(), "is_ext_shared_channel": false, "event_context": "synthetic",
		"authorizations": []reply{{"enterprise_id": nil, "team_id": TeamID, "user_id": BotUser, "is_bot": true, "is_enterprise_install": false}},
	})
}

func (h *socketHub) message(c *Channel, m *Message, subtype string) {
	if !slices.Contains(c.Members, BotUser) {
		return
	}
	view := h.slack.messageView(m, true)
	view["channel"], view["channel_type"], view["event_ts"] = c.ID, c.kind(), m.TS
	if c.Direct && m.User != "" && subtype == "" {
		view["action_token"] = h.slack.action(m.User)
		view["assistant_thread"] = reply{"action_token": view["action_token"]}
	}
	if subtype == "" && len(m.Files) > 0 {
		subtype = "file_share"
	}
	if subtype != "" {
		view["subtype"] = subtype
	}
	h.event(c.ID, view)
	if m.BotID != BotID && !c.Direct && strings.Contains(m.Text, "<@"+BotUser) {
		mention := reply{}
		for k, v := range view {
			mention[k] = v
		}
		delete(mention, "subtype")
		delete(mention, "channel_type")
		mention["type"], mention["action_token"] = "app_mention", h.slack.action(m.User)
		mention["assistant_thread"] = reply{"action_token": h.slack.action(m.User)}
		h.event(c.ID, mention)
	}
}

type Draft struct {
	User        string
	BotID       string
	BotName     string
	Channel     string
	Thread      string
	Text        string
	Blocks      json.RawMessage
	Files       []File
	Attachments json.RawMessage
	Broadcast   bool
	Subtype     string
}

func (s *Slack) Send(d Draft) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.channels[d.Channel]
	m := &Message{Channel: c.ID, TS: s.nextTS(), ThreadTS: d.Thread, User: d.User, BotID: d.BotID, BotName: d.BotName, Text: d.Text, Subtype: d.Subtype, Blocks: d.Blocks, Attachments: d.Attachments, Reactions: map[string][]string{}, PostedAt: time.Now()}
	for _, f := range d.Files {
		f.ID, f.User = s.nextID("F"), d.User
		s.files[f.ID] = &f
		m.Files = append(m.Files, &f)
	}
	m.Versions = []string{""}
	c.messages = append(c.messages, m)
	s.touched()
	subtype := d.Subtype
	if d.Broadcast {
		subtype = "thread_broadcast"
	}
	s.sockets.message(c, m, subtype)
	return m.TS
}

func (s *Slack) Edit(channel, ts, text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, m := s.channels[channel], s.find(channel, ts)
	previous := s.messageView(m, true)
	m.Text, m.Edited = text, true
	s.touched()
	s.sockets.event(channel, reply{"type": "message", "subtype": "message_changed", "hidden": true, "channel": c.ID, "channel_type": c.changeKind(), "ts": s.nextTS(), "event_ts": s.nextTS(), "message": s.messageView(m, true), "previous_message": previous})
}

func (s *Slack) Delete(channel, ts string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, m := s.channels[channel], s.find(channel, ts)
	previous := s.messageView(m, true)
	m.Deleted, m.DeletedAt = true, time.Now()
	s.touched()
	event := reply{"type": "message", "subtype": "message_deleted", "hidden": true, "channel": c.ID, "channel_type": c.changeKind(), "ts": s.nextTS(), "event_ts": s.nextTS(), "deleted_ts": ts, "previous_message": previous}
	if slices.ContainsFunc(c.messages, func(m *Message) bool { return m.ThreadTS == ts && !m.Deleted }) {
		delete(event, "deleted_ts")
		event["subtype"] = "message_changed"
		event["message"] = reply{"type": "message", "subtype": "tombstone", "user": "USLACKBOT", "text": "This message was deleted.", "hidden": true, "ts": ts, "thread_ts": ts}
	}
	s.sockets.event(channel, event)
}

func (s *Slack) Join(channel, user, inviter string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.channels[channel]
	if !slices.Contains(c.Members, user) {
		c.Members = append(c.Members, user)
	}
	event := reply{"type": "member_joined_channel", "user": user, "channel": channel, "channel_type": "C", "team": TeamID, "event_ts": s.nextTS()}
	if inviter != "" {
		event["inviter"] = inviter
	}
	s.sockets.event(channel, event)
}

func (s *Slack) interactive(user string, payload reply) (string, *envelope) {
	s.sequence++
	trigger := fmt.Sprintf("trigger-%d", s.sequence)
	payload["trigger_id"] = trigger
	s.triggers[trigger] = false
	payload["team"] = reply{"id": TeamID, "domain": "e2e"}
	payload["user"] = reply{"id": user, "username": user, "team_id": TeamID}
	payload["api_app_id"] = AppID
	payload["token"] = "synthetic"
	return trigger, s.sockets.enqueue("interactive", payload)
}

func (s *Slack) Click(user, channel, ts string, b Button) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := s.find(channel, ts)
	container := reply{"type": "message", "message_ts": ts, "channel_id": channel, "is_ephemeral": m == nil}
	payload := reply{"type": "block_actions", "container": container, "channel": reply{"id": channel, "name": cmp.Or(s.channels[channel].Name, "directmessage")},
		"response_url": fmt.Sprintf("https://hooks.slack.com/actions/%s/%d", TeamID, s.sequence+1),
		"action_token": s.action(user),
		"actions":      []reply{{"action_id": b.ActionID, "block_id": b.BlockID, "value": b.Value, "type": "button", "action_ts": s.nextTS(), "text": reply{"type": "plain_text", "text": b.Text}}}}
	if m != nil {
		payload["message"] = s.messageView(m, true)
		if m.ThreadTS != "" {
			container["thread_ts"] = m.ThreadTS
		}
	}
	for _, e := range s.ephemerals {
		if e.TS == ts && e.ThreadTS != "" {
			container["thread_ts"] = e.ThreadTS
		}
	}
	trigger, _ := s.interactive(user, payload)
	s.pressedIn[trigger] = channel
	return trigger
}

func (s *Slack) Submit(user string, view json.RawMessage, values map[string]map[string]any) func(time.Duration) json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	var fields map[string]any
	json.Unmarshal(view, &fields)
	fields["id"] = "V0E2ESUBMIT"
	fields["state"] = reply{"values": values}
	_, e := s.interactive(user, reply{"type": "view_submission", "view": fields})
	return func(wait time.Duration) json.RawMessage {
		deadline := time.Now().Add(wait)
		for time.Now().Before(deadline) {
			s.sockets.mu.Lock()
			acked, ack := e.acked, e.ack
			s.sockets.mu.Unlock()
			if acked {
				return ack
			}
			time.Sleep(20 * time.Millisecond)
		}
		return nil
	}
}

func (s *Slack) Hooks() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		s.sockets.mu.Lock()
		s.sockets.responses = append(s.sockets.responses, Response{URL: r.URL.String(), Body: body})
		s.sockets.mu.Unlock()
		io.WriteString(w, "ok")
	})
}

func (s *Slack) Responses() []Response {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	return slices.Clone(s.sockets.responses)
}
