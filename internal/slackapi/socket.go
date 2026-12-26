package slackapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"lumi/internal/crash"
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

const (
	shortSession = 10 * time.Second
	longestWait  = 30 * time.Second
	waiting      = 1000
)

type arrival struct {
	Envelope
	conn *websocket.Conn
}

func (s *Socket) Run(ctx context.Context) {
	var handling sync.WaitGroup
	defer handling.Wait()
	events := make(chan arrival, waiting)
	defer close(events)
	handling.Go(func() {
		for e := range events {
			s.answer(ctx, e.conn, e.Envelope)
		}
	})
	wait := time.Second
	for ctx.Err() == nil {
		start := time.Now()
		err := s.session(ctx, events, &handling)
		s.Connected(false)
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) > shortSession {
			wait = time.Second
			if err == nil {
				continue
			}
		}
		s.Log.Warn("slack connection ended", "error", err, "retry_in", wait)
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		wait = min(wait*2, longestWait)
	}
}

func (s *Socket) session(outer context.Context, events chan<- arrival, handling *sync.WaitGroup) error {
	open, cancel := context.WithTimeout(outer, 30*time.Second)
	defer cancel()
	var link struct{ URL string }
	if err := s.Transport.Call(open, s.AppToken, "apps.connections.open", nil, &link); err != nil {
		return err
	}
	conn, _, err := websocket.Dial(open, link.URL, &websocket.DialOptions{HTTPClient: &http.Client{Transport: s.Transport.HTTP.Transport}})
	if err != nil {
		return errors.New("the websocket did not open")
	}
	defer conn.CloseNow()
	conn.SetReadLimit(16 << 20)
	ctx, stop := context.WithCancelCause(outer)
	defer stop(nil)
	go s.watch(ctx, conn, stop)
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
		switch {
		case e.Type == "hello":
			s.Connected(true)
		case e.Type == "disconnect":
			return nil
		case e.Type == "events_api":
			events <- arrival{e, conn}
		case e.ID != "":
			handling.Go(func() { s.answer(outer, conn, e) })
		}
	}
}

func (s *Socket) answer(ctx context.Context, conn *websocket.Conn, e Envelope) {
	reply, err := crash.Safely(func() (any, error) { return s.Handle(ctx, e) })
	if err != nil {
		if ctx.Err() == nil {
			s.Log.Error("slack event not accepted; slack delivers it again", "type", e.Type, "error", err)
		}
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
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, ack); err != nil {
		s.Log.Warn("slack acknowledgement not sent", "type", e.Type)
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
