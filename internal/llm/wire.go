package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"lumi/internal/redact"
)

type endpoint struct {
	http    *http.Client
	base    string
	sign    func(ctx context.Context, h http.Header) error
	silence time.Duration
}

var (
	errSilent = errors.New("the connection stayed silent")
	errEnded  = errors.New("the stream is complete")
)

const longestEvent = 64 << 20

func (e endpoint) stream(ctx context.Context, path string, header map[string]string, body any, event func(data []byte) error) error {
	raw, err := encode(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	silent := time.AfterFunc(e.silence, func() { cancel(errSilent) })
	defer silent.Stop()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.base+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	for name, value := range header {
		req.Header.Set(name, value)
	}
	if err := e.sign(ctx, req.Header); err != nil {
		return err
	}
	res, err := e.http.Do(req)
	if err != nil {
		return broken(ctx, "no connection", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return refused(res)
	}
	scan := bufio.NewScanner(res.Body)
	scan.Buffer(nil, longestEvent)
	for scan.Scan() {
		silent.Reset(e.silence)
		data, ok := strings.CutPrefix(scan.Text(), "data:")
		if data = strings.TrimSpace(data); !ok || data == "" || data == "[DONE]" {
			continue
		}
		if err := event([]byte(data)); errors.Is(err, errEnded) {
			return nil
		} else if err != nil {
			return err
		}
	}
	return broken(ctx, "the answer broke off", scan.Err())
}

func broken(ctx context.Context, reason string, err error) *Failure {
	if about, ok := errors.AsType[*url.Error](err); ok {
		err = about.Err
	}
	if errors.Is(context.Cause(ctx), errSilent) {
		reason = errSilent.Error()
	} else if err != nil {
		reason += ": " + excerpt(err.Error())
	}
	return &Failure{Reason: reason, Retry: true}
}

func excerpt(text string) string {
	clean := []rune(redact.Secrets(strings.Join(strings.Fields(text), " ")))
	return string(clean[:min(len(clean), 300)])
}

type problem struct {
	Error struct {
		Type, Status, Message string
		Code                  any
	}
}

func (p problem) reason() string {
	kind := p.Error.Type
	if p.Error.Status != "" {
		kind = p.Error.Status
	}
	if code, ok := p.Error.Code.(string); ok && code != "" {
		kind = strings.TrimSpace(kind + " " + code)
	}
	return kind
}

func (p problem) detail() string {
	return strings.Trim(p.reason()+": "+excerpt(p.Error.Message), ": ")
}

func refused(res *http.Response) *Failure {
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	var p problem
	if list := []problem{}; json.Unmarshal(raw, &list) == nil && len(list) > 0 {
		p = list[0]
	} else {
		json.Unmarshal(raw, &p)
	}
	f := &Failure{Status: res.StatusCode, Reason: p.detail()}
	if after := res.Header.Get("Retry-After"); after != "" {
		if seconds, err := strconv.Atoi(after); err == nil {
			f.RetryAfter = time.Duration(seconds) * time.Second
		} else if at, err := http.ParseTime(after); err == nil {
			f.RetryAfter = time.Until(at)
		}
	}
	switch res.StatusCode {
	case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, 529:
		f.Retry = true
	case http.StatusNotFound:
		f.Retry = !json.Valid(raw)
	case http.StatusUnauthorized, http.StatusForbidden:
		f.Reason = p.reason()
	}
	if f.Reason == "" {
		f.Reason = strings.ToLower(http.StatusText(res.StatusCode))
	}
	return f
}

func object(raw string) (json.RawMessage, bool) {
	if strings.TrimSpace(raw) == "" {
		return json.RawMessage("{}"), true
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &fields) != nil || fields == nil {
		return json.RawMessage("{}"), false
	}
	if !strings.Contains(strings.ToLower(raw), `\ud`) {
		return json.RawMessage(raw), true
	}
	var value any
	d := json.NewDecoder(strings.NewReader(raw))
	d.UseNumber()
	if d.Decode(&value) != nil {
		return json.RawMessage("{}"), false
	}
	clean, err := encode(value)
	return bytes.TrimSpace(clean), err == nil
}
