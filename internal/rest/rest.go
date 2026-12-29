package rest

import (
	"bytes"
	"cmp"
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
	Once   bool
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
	res, err := c.ask(ctx, r, "application/json")
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	bound := cmp.Or(r.Most, most)
	answer, err := io.ReadAll(io.LimitReader(res.Body, int64(bound)+1))
	if err != nil {
		return nil, err
	}
	if len(answer) > bound {
		return nil, fmt.Errorf("the answer of %s is larger than %d MB; ask for less", c.Service, bound/1_000_000)
	}
	return res.Header, c.read(answer, into)
}

func (c *Client) Open(ctx context.Context, r Request) (*http.Response, error) {
	return c.ask(ctx, r, "*/*")
}

func (c *Client) ask(ctx context.Context, r Request, accept string) (*http.Response, error) {
	r.Method = cmp.Or(r.Method, http.MethodGet)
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
		res, err := c.once(ctx, r, target, body, accept)
		if r.Once || !Again(ctx, err, attempt) {
			return res, err
		}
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
		target.Scheme == base.Scheme && strings.EqualFold(target.Host, base.Host) && target.User == nil &&
		strings.HasPrefix(target.Path, base.Path+"/") && path.Clean(target.Path) == strings.TrimSuffix(target.Path, "/")
}

func (c *Client) once(ctx context.Context, r Request, target *url.URL, body []byte, accept string) (*http.Response, error) {
	limited, cancel := context.WithTimeout(ctx, longest)
	req, err := http.NewRequestWithContext(limited, r.Method, target.String(), bytes.NewReader(body))
	if err != nil {
		cancel()
		return nil, err
	}
	req.Header.Set("Accept", accept)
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
		defer cancel()
		return nil, c.lost(ctx, limited, "could not be reached", err)
	}
	res.Body = &answer{res.Body, cancel, func(err error) error {
		return c.lost(ctx, limited, "closed the connection before its answer was complete", err)
	}}
	switch {
	case res.StatusCode < 200 || res.StatusCode > 299:
		err = Failure(c.Service, res)
	case r.Method == http.MethodGet && res.StatusCode != http.StatusOK:
		err = c.Lacks("content")
	default:
		return res, nil
	}
	res.Body.Close()
	return nil, err
}

type answer struct {
	io.ReadCloser
	done context.CancelFunc
	lost func(error) error
}

func (a *answer) Read(p []byte) (int, error) {
	n, err := a.ReadCloser.Read(p)
	if err != nil && err != io.EOF {
		err = a.lost(err)
	}
	return n, err
}

func (a *answer) Close() error {
	defer a.done()
	return a.ReadCloser.Close()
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
		return &Unclear{fmt.Sprintf("%s gave an answer that cannot be read: %v", c.Service, err)}
	}
	if string(bytes.TrimSpace(answer)) == "null" {
		return c.Lacks("content")
	}
	return nil
}

func (c *Client) Lacks(what string) error {
	return &Unclear{fmt.Sprintf("%s gave an answer without %s, so nothing is known", c.Service, what)}
}

func (c *Client) lost(ctx, limited context.Context, what string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if limited.Err() != nil {
		return fmt.Errorf("%s did not answer within %s", c.Service, longest)
	}
	if wrapped, ok := errors.AsType[*url.Error](err); ok {
		err = wrapped.Err
	}
	return fmt.Errorf("%s %s: %w", c.Service, what, err)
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
