package write

import (
	"context"
	"errors"
	"time"

	"lumi/internal/slacktransport"
)

type Writer struct {
	transport *slacktransport.Transport
	token     string
}

func New(t *slacktransport.Transport, token string) *Writer {
	return &Writer{transport: t, token: token}
}

func (w *Writer) call(ctx context.Context, method string, params slacktransport.Params, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for attempt := 0; ; attempt++ {
		err := w.transport.Call(ctx, w.token, method, params, out)
		e, ok := errors.AsType[*slacktransport.Error](err)
		if err == nil || !ok || e.RetryAfter == 0 || attempt == 3 {
			return err
		}
		if deadline, _ := ctx.Deadline(); time.Until(deadline) < e.RetryAfter {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(e.RetryAfter):
		}
	}
}

func (w *Writer) Post(ctx context.Context, params slacktransport.Params) (string, error) {
	var out struct{ TS string }
	err := w.call(ctx, "chat.postMessage", params, &out)
	return out.TS, err
}

func (w *Writer) Private(ctx context.Context, params slacktransport.Params) error {
	return w.call(ctx, "chat.postEphemeral", params, nil)
}

func (w *Writer) Update(ctx context.Context, params slacktransport.Params) error {
	return w.call(ctx, "chat.update", params, nil)
}

func (w *Writer) Delete(ctx context.Context, channel, ts string) error {
	err := w.call(ctx, "chat.delete", slacktransport.Params{"channel": channel, "ts": ts}, nil)
	if slacktransport.Code(err) == "message_not_found" {
		return nil
	}
	return err
}

func (w *Writer) React(ctx context.Context, channel, ts, name string, on bool) error {
	method := "reactions.add"
	if !on {
		method = "reactions.remove"
	}
	err := w.call(ctx, method, slacktransport.Params{"channel": channel, "timestamp": ts, "name": name}, nil)
	switch slacktransport.Code(err) {
	case "already_reacted", "no_reaction", "message_not_found":
		return nil
	}
	return err
}
