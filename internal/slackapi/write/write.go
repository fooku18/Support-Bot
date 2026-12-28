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

const (
	writeDeadline = 30 * time.Second
	lastAnswer    = 5 * time.Second
)

type call func(ctx context.Context, method string, params slacktransport.Params, out any) error

func (w *Writer) send(ctx context.Context, method string, params slacktransport.Params, out any) error {
	return w.transport.Call(ctx, w.token, method, params, out)
}

func (w *Writer) sendToTheEnd(ctx context.Context, method string, params slacktransport.Params, out any) error {
	longer, cancel := context.WithTimeout(context.WithoutCancel(ctx), writeDeadline)
	defer cancel()
	defer context.AfterFunc(ctx, func() {
		select {
		case <-longer.Done():
		case <-time.After(lastAnswer):
			cancel()
		}
	})()
	return w.send(longer, method, params, out)
}

func (w *Writer) now(ctx context.Context, method string, params slacktransport.Params, out any) error {
	ctx, cancel := context.WithTimeout(ctx, writeDeadline)
	defer cancel()
	return w.send(ctx, method, params, out)
}

func patiently(ctx context.Context, send call, method string, params slacktransport.Params, out any) error {
	ctx, cancel := context.WithTimeout(ctx, writeDeadline)
	defer cancel()
	for attempt := 0; ; attempt++ {
		err := send(ctx, method, params, out)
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
	params["unfurl_links"], params["unfurl_media"] = false, false
	var out struct{ TS string }
	err := w.now(ctx, "chat.postMessage", params, &out)
	return out.TS, err
}

func (w *Writer) Private(ctx context.Context, params slacktransport.Params) error {
	return patiently(ctx, w.sendToTheEnd, "chat.postEphemeral", params, nil)
}

func (w *Writer) PrivateNow(ctx context.Context, params slacktransport.Params) error {
	return w.sendToTheEnd(ctx, "chat.postEphemeral", params, nil)
}

func (w *Writer) OpenView(ctx context.Context, trigger string, view any) error {
	return w.now(ctx, "views.open", slacktransport.Params{"trigger_id": trigger, "view": view}, nil)
}

func (w *Writer) Update(ctx context.Context, params slacktransport.Params) error {
	return w.now(ctx, "chat.update", params, nil)
}

func (w *Writer) Delete(ctx context.Context, channel, ts string) error {
	err := patiently(ctx, w.send, "chat.delete", slacktransport.Params{"channel": channel, "ts": ts}, nil)
	if slacktransport.Code(err) == "message_not_found" {
		return nil
	}
	return err
}

func (w *Writer) Upload(ctx context.Context, name string, data []byte) (string, error) {
	var place struct {
		URL string `json:"upload_url"`
		ID  string `json:"file_id"`
	}
	if err := patiently(ctx, w.send, "files.getUploadURLExternal", slacktransport.Params{"filename": name, "length": len(data)}, &place); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, writeDeadline)
	defer cancel()
	return place.ID, w.transport.Upload(ctx, place.URL, data)
}

func (w *Writer) Share(ctx context.Context, channel, thread, file, title string) error {
	return w.now(ctx, "files.completeUploadExternal", slacktransport.Params{
		"files": []any{map[string]string{"id": file, "title": title}}, "channel_id": channel, "thread_ts": thread,
	}, nil)
}

func (w *Writer) React(ctx context.Context, channel, ts, name string, on bool) error {
	method := "reactions.add"
	if !on {
		method = "reactions.remove"
	}
	err := patiently(ctx, w.send, method, slacktransport.Params{"channel": channel, "timestamp": ts, "name": name}, nil)
	switch slacktransport.Code(err) {
	case "already_reacted", "no_reaction", "message_not_found":
		return nil
	}
	return err
}
