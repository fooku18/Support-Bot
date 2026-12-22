package slackapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/coder/websocket"

	"lumi/internal/slacktransport"
)

type Envelope struct {
	ID      string          `json:"envelope_id"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

type Socket struct {
	Transport *slacktransport.Transport
	AppToken  string
	Handle    func(ctx context.Context, e Envelope) (reply any, err error)
	Connected func(bool)
	Log       *slog.Logger
}

func (s *Socket) Run(ctx context.Context) {
	wait := time.Second
	for ctx.Err() == nil {
		start := time.Now()
		err := s.session(ctx)
		s.Connected(false)
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) > time.Minute {
			wait = time.Second
		}
		if err != nil {
			s.Log.Warn("slack connection ended", "error", err, "retry_in", wait)
		} else {
			wait = 0
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		wait = min(max(wait*2, time.Second), 30*time.Second)
	}
}

func (s *Socket) session(ctx context.Context) error {
	open, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var link struct{ URL string }
	if err := s.Transport.Call(open, s.AppToken, "apps.connections.open", nil, &link); err != nil {
		return err
	}
	client := *s.Transport.HTTP
	client.Timeout = 0
	conn, _, err := websocket.Dial(open, link.URL, &websocket.DialOptions{HTTPClient: &http.Client{Transport: client.Transport}})
	if err != nil {
		return errors.New("the websocket did not open")
	}
	defer conn.CloseNow()
	conn.SetReadLimit(16 << 20)
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	go s.watch(ctx, conn, stop)
	events := make(chan Envelope, 1000)
	defer close(events)
	go func() {
		for e := range events {
			if ctx.Err() == nil {
				s.answer(ctx, conn, e)
			}
		}
	}()
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			if cause := context.Cause(ctx); cause != nil {
				return cause
			}
			return errors.New("the websocket was closed")
		}
		var e Envelope
		if err := json.Unmarshal(data, &e); err != nil {
			s.Log.Warn("slack sent an unreadable frame")
			continue
		}
		switch e.Type {
		case "hello":
			s.Connected(true)
		case "disconnect":
			conn.Close(websocket.StatusNormalClosure, "")
			return nil
		case "events_api":
			events <- e
		default:
			if e.ID != "" {
				go s.answer(ctx, conn, e)
			}
		}
	}
}

func (s *Socket) answer(ctx context.Context, conn *websocket.Conn, e Envelope) {
	reply, err := s.Handle(ctx, e)
	if err != nil {
		s.Log.Error("slack event not accepted; slack delivers it again", "type", e.Type, "error", err)
		return
	}
	response := map[string]any{"envelope_id": e.ID}
	if reply != nil {
		response["payload"] = reply
	}
	ack, err := json.Marshal(response)
	if err != nil {
		s.Log.Error("slack reply not encodable", "type", e.Type, "error", err)
		return
	}
	if err := conn.Write(ctx, websocket.MessageText, ack); err != nil {
		s.Log.Warn("slack acknowledgement not sent; slack delivers the event again")
	}
}

func (s *Socket) watch(ctx context.Context, conn *websocket.Conn, stop context.CancelCauseFunc) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(20 * time.Second):
		}
		ping, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := conn.Ping(ping)
		cancel()
		if err != nil && ctx.Err() == nil {
			stop(errors.New("the websocket does not answer"))
			return
		}
	}
}
