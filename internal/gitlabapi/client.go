package gitlabapi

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

const (
	root         = "/api/v4/"
	maxAnswer    = 16 << 20
	maxRedirects = 3
	longestWait  = 20 * time.Second
)

type Client struct {
	http  http.Client
	host  string
	token string
}

func New(c *http.Client, host, token string) *Client {
	own := *c
	own.Jar = nil
	own.CheckRedirect = func(next *http.Request, before []*http.Request) error {
		if len(before) > maxRedirects || !within(next.URL, host) {
			return http.ErrUseLastResponse
		}
		return nil
	}
	return &Client{own, host, token}
}

func within(u *url.URL, host string) bool {
	return u.Scheme == "https" && strings.EqualFold(u.Host, host) && u.User == nil && strings.HasPrefix(u.EscapedPath(), root)
}

func (c *Client) address(query url.Values, path []string) (string, error) {
	parts := make([]string, len(path))
	for i, p := range path {
		if p == "" || p == "." || p == ".." {
			return "", fmt.Errorf("%q cannot name anything in GitLab", p)
		}
		parts[i] = strings.ReplaceAll(url.QueryEscape(p), "+", "%20")
	}
	u, err := url.Parse("https://" + c.host + root + strings.Join(parts, "/"))
	if err != nil || !within(u, c.host) {
		return "", fmt.Errorf("%q is not the host of a GitLab", c.host)
	}
	u.RawQuery = query.Encode()
	return u.String(), nil
}

func (c *Client) open(ctx context.Context, query url.Values, path []string) (*http.Response, error) {
	address, err := c.address(query, path)
	if err != nil {
		return nil, err
	}
	for again := false; ; again = true {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("PRIVATE-TOKEN", c.token)
		res, err := c.http.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if e, ok := errors.AsType[*url.Error](err); ok {
				err = e.Err
			}
			return nil, fmt.Errorf("GitLab at %s could not be reached: %w", c.host, err)
		}
		if res.StatusCode == http.StatusOK {
			return res, nil
		}
		if res.StatusCode/100 == 2 {
			res.Body.Close()
			return nil, &Strange{c.host}
		}
		failure := refusal(res)
		if again || failure.Status != http.StatusTooManyRequests || failure.Wait > longestWait {
			return nil, failure
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(failure.Wait):
		}
	}
}

type Page struct {
	Next int
	Told bool
}

type Thing interface{ Named() bool }

func One[T Thing](ctx context.Context, c *Client, query url.Values, path ...string) (T, error) {
	var found T
	_, err := c.read(ctx, &found, query, path)
	if err == nil && !found.Named() {
		err = &Strange{c.host}
	}
	return found, err
}

func List[T Thing](ctx context.Context, c *Client, query url.Values, path ...string) ([]T, Page, error) {
	var all []T
	page, err := c.read(ctx, &all, query, path)
	if err == nil && slices.ContainsFunc(all, func(one T) bool { return !one.Named() }) {
		err = &Strange{c.host}
	}
	return all, page, err
}

func (c *Client) read(ctx context.Context, into any, query url.Values, path []string) (Page, error) {
	res, err := c.open(ctx, query, path)
	if err != nil {
		return Page{}, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer+1))
	if err != nil {
		return Page{}, brokenOff(ctx, err)
	}
	if len(body) > maxAnswer {
		return Page{}, errors.New("GitLab's answer is larger than 16 MB and was not read; ask for less")
	}
	if err := json.Unmarshal(body, into); err != nil || string(bytes.TrimSpace(body)) == "null" {
		return Page{}, &Strange{c.host}
	}
	next, told := res.Header["X-Next-Page"]
	page := Page{Told: told}
	if told {
		page.Next, _ = strconv.Atoi(next[0])
	}
	return page, nil
}

func brokenOff(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fmt.Errorf("GitLab closed the connection before its answer was complete: %w", err)
}
