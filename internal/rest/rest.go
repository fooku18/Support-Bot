package rest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

const (
	longest       = 30 * time.Second
	most          = 2_000_000
	attempts      = 3
	longestWait   = 15 * time.Second
	mostRedirects = 3
)

type Client struct {
	HTTP    *http.Client
	Service string
	Base    string
	Auth    http.Header
}

type Request struct {
	Method string
	Path   string
	Query  url.Values
	Body   any
	Most   int
}

func Path(format string, values ...string) string {
	escaped := make([]any, len(values))
	for i, v := range values {
		escaped[i] = url.PathEscape(v)
	}
	return fmt.Sprintf(format, escaped...)
}

func (c *Client) Get(ctx context.Context, path string, query url.Values, into any) error {
	_, err := c.Do(ctx, Request{Path: path, Query: query}, into)
	return err
}

func (c *Client) Do(ctx context.Context, r Request, into any) (http.Header, error) {
	if r.Method == "" {
		r.Method = http.MethodGet
	}
	target, err := c.target(r)
	if err != nil {
		return nil, err
	}
	var body []byte
	if r.Body != nil {
		if body, err = json.Marshal(r.Body); err != nil {
			return nil, err
		}
	}
	for attempt := 1; ; attempt++ {
		header, answer, err := c.once(ctx, r, target, body)
		if limited, ok := errors.AsType[*Error](err); ok && limited.Status == http.StatusTooManyRequests && attempt < attempts && wait(ctx, limited.Wait) {
			continue
		}
		if err != nil {
			return nil, err
		}
		return header, c.read(answer, into)
	}
}

func (c *Client) target(r Request) (*url.URL, error) {
	target, err := url.Parse(c.Base + r.Path)
	if err != nil {
		return nil, fmt.Errorf("the address of %s is not valid", c.Service)
	}
	target.RawQuery = r.Query.Encode()
	if !c.within(target) {
		return nil, fmt.Errorf("the request leaves the API of %s", c.Service)
	}
	return target, nil
}

func (c *Client) within(target *url.URL) bool {
	base, err := url.Parse(c.Base)
	return err == nil && base.Scheme == "https" && base.Host != "" &&
		target.Scheme == base.Scheme && target.Host == base.Host && target.User == nil &&
		strings.HasPrefix(target.Path, base.Path+"/") && path.Clean(target.Path) == strings.TrimSuffix(target.Path, "/")
}

func (c *Client) once(ctx context.Context, r Request, target *url.URL, body []byte) (http.Header, []byte, error) {
	limited, cancel := context.WithTimeout(ctx, longest)
	defer cancel()
	req, err := http.NewRequestWithContext(limited, r.Method, target.String(), bytes.NewReader(body))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Accept", "application/json")
	if r.Body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	maps.Copy(req.Header, c.Auth)
	web := *c.HTTP
	web.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if r.Method != http.MethodGet || len(via) > mostRedirects || !c.within(next.URL) {
			return http.ErrUseLastResponse
		}
		return nil
	}
	res, err := web.Do(req)
	if err != nil {
		return nil, nil, c.lost(ctx, limited, err)
	}
	defer res.Body.Close()
	bound := r.Most
	if bound == 0 {
		bound = most
	}
	answer, err := io.ReadAll(io.LimitReader(res.Body, int64(bound)+1))
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, nil, c.failure(res, answer)
	}
	if err != nil {
		return nil, nil, c.lost(ctx, limited, err)
	}
	if len(answer) > bound {
		return nil, nil, fmt.Errorf("the answer of %s is larger than %d MB; ask for less", c.Service, bound/1_000_000)
	}
	return res.Header, answer, nil
}

func (c *Client) read(answer []byte, into any) error {
	if raw, ok := into.(*[]byte); ok {
		*raw = answer
		return nil
	}
	if into == nil {
		return nil
	}
	if err := json.Unmarshal(answer, into); err != nil {
		return fmt.Errorf("%s gave an answer that cannot be read: %w", c.Service, err)
	}
	if string(bytes.TrimSpace(answer)) == "null" {
		return c.Lacks("content")
	}
	return nil
}

func (c *Client) Lacks(what string) error {
	return fmt.Errorf("%s gave an answer without %s, so nothing is known", c.Service, what)
}

func (c *Client) lost(ctx, limited context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if limited.Err() != nil {
		return fmt.Errorf("%s did not answer within %s", c.Service, longest)
	}
	if wrapped, ok := errors.AsType[*url.Error](err); ok {
		err = wrapped.Err
	}
	return fmt.Errorf("%s could not be reached: %w", c.Service, err)
}

func wait(ctx context.Context, d time.Duration) bool {
	if end, ok := ctx.Deadline(); d > longestWait || ok && time.Until(end) <= d {
		return false
	}
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

func pause(header http.Header) time.Duration {
	seconds, err := strconv.Atoi(header.Get("Retry-After"))
	if err != nil {
		seconds = 2
	}
	return time.Duration(min(max(seconds, 0), 24*60*60)) * time.Second
}
