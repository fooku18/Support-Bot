package slacktransport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

const DefaultBase = "https://slack.com/api/"

type Transport struct {
	HTTP     *http.Client
	Base     string
	ReadOnly bool
	Scopes   func(ctx context.Context, granted string)
}

var reads = []string{"info", "list", "members", "history", "replies", "test", "getPermalink", "context", "messages", "lookupByEmail"}

func (t *Transport) mayCall(method string) bool {
	return !t.ReadOnly || slices.Contains(reads, method[strings.LastIndex(method, ".")+1:])
}

type Params map[string]any

type Error struct {
	Method     string
	Code       string
	RetryAfter time.Duration
	Unknown    bool
}

func (e *Error) Error() string { return "slack " + e.Method + ": " + e.Code }

func Code(err error) string {
	if e, ok := errors.AsType[*Error](err); ok && !e.Unknown {
		return e.Code
	}
	return ""
}

func Unknown(err error) bool {
	e, ok := errors.AsType[*Error](err)
	return !ok || e.Unknown
}

func Refused(err error) bool {
	e, ok := errors.AsType[*Error](err)
	return ok && !e.Unknown && e.RetryAfter == 0
}

func Unsaid(err error) bool {
	_, ok := errors.AsType[*Error](err)
	return ok && !Refused(err)
}

func (t *Transport) Call(ctx context.Context, token, method string, params Params, out any) error {
	if !t.mayCall(method) {
		return &Error{Method: method, Code: "nothing is written from here"}
	}
	form := url.Values{}
	for k, v := range params {
		text, err := encode(v)
		if err != nil {
			return &Error{Method: method, Code: "encode " + k}
		}
		if text != "" {
			form.Set(k, text)
		}
	}
	return t.send(ctx, token, method, "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), out)
}

func (t *Transport) CallJSON(ctx context.Context, token, method string, params Params, out any) error {
	body, err := json.Marshal(params)
	if err != nil {
		return &Error{Method: method, Code: "encode"}
	}
	return t.send(ctx, token, method, "application/json; charset=utf-8", bytes.NewReader(body), out)
}

func (t *Transport) send(ctx context.Context, token, method, kind string, content io.Reader, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.Base+method, content)
	if err != nil {
		return &Error{Method: method, Code: "request"}
	}
	req.Header.Set("Content-Type", kind)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := t.HTTP.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("%w: %w", &Error{Method: method, Code: "canceled", Unknown: true}, ctx.Err())
		}
		return &Error{Method: method, Code: "network", Unknown: true}
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		return limited(method, res)
	}
	if res.StatusCode != http.StatusOK {
		return &Error{Method: method, Code: "http_" + strconv.Itoa(res.StatusCode), Unknown: res.StatusCode >= 500}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return &Error{Method: method, Code: "body", Unknown: true}
	}
	var head struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &head); err != nil {
		return &Error{Method: method, Code: "body", Unknown: true}
	}
	if granted := res.Header.Get("X-OAuth-Scopes"); granted != "" && t.Scopes != nil {
		t.Scopes(ctx, granted)
	}
	if head.Error == "ratelimited" || head.Error == "rate_limited" {
		return limited(method, res)
	}
	if !head.OK {
		return &Error{Method: method, Code: head.Error, Unknown: head.Error == "internal_error" || head.Error == "fatal_error" || head.Error == "service_unavailable" || head.Error == "request_timeout"}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return &Error{Method: method, Code: "body", Unknown: true}
	}
	return nil
}

func limited(method string, res *http.Response) *Error {
	seconds, _ := strconv.Atoi(res.Header.Get("Retry-After"))
	return &Error{Method: method, Code: "ratelimited", RetryAfter: time.Duration(max(seconds, 1)) * time.Second}
}

func (t *Transport) Upload(ctx context.Context, address string, data []byte) error {
	const method = "upload"
	if !t.mayCall(method) {
		return &Error{Method: method, Code: "nothing is written from here"}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, address, bytes.NewReader(data))
	if err != nil {
		return &Error{Method: method, Code: "request"}
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	res, err := t.HTTP.Do(req)
	if err != nil {
		return &Error{Method: method, Code: "network", Unknown: true}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return &Error{Method: method, Code: "http_" + strconv.Itoa(res.StatusCode), Unknown: res.StatusCode >= 500}
	}
	return nil
}

func encode(v any) (string, error) {
	switch x := v.(type) {
	case nil:
		return "", nil
	case string:
		return x, nil
	case bool:
		return strconv.FormatBool(x), nil
	case int:
		return strconv.Itoa(x), nil
	}
	raw, err := json.Marshal(v)
	if string(raw) == "null" {
		return "", err
	}
	return string(raw), err
}

func RetryAfter(err error) time.Duration {
	if e, ok := errors.AsType[*Error](err); ok {
		return e.RetryAfter
	}
	return 0
}
