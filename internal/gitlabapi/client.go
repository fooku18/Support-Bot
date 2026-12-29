package gitlabapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/rest"
)

const maxAnswer = 16 << 20

type Client struct {
	host string
	api  rest.Client
}

func New(web *http.Client, host, token string) *Client {
	return &Client{host, rest.Client{HTTP: web, Service: "GitLab", Base: "https://" + host + "/api/v4", Auth: http.Header{"Private-Token": {token}}}}
}

func request(query url.Values, path []string) (rest.Request, error) {
	at := ""
	for _, p := range path {
		if p == "" || p == "." || p == ".." {
			return rest.Request{}, fmt.Errorf("%q cannot name anything in GitLab", p)
		}
		at += "/" + strings.ReplaceAll(url.QueryEscape(p), "+", "%20")
	}
	return rest.Request{Path: at, Query: query, Most: maxAnswer}, nil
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
	r, err := request(query, path)
	if err != nil {
		return Page{}, err
	}
	header, err := c.api.Do(ctx, r, into)
	if err != nil {
		return Page{}, c.inWords(err)
	}
	next, told := header["X-Next-Page"]
	page := Page{Told: told}
	if told {
		page.Next, _ = strconv.Atoi(next[0])
	}
	return page, nil
}

func (c *Client) inWords(err error) error {
	if no, ok := errors.AsType[*rest.Error](err); ok {
		return &Error{no.Status, no.Says, no.Wait}
	}
	if _, ok := errors.AsType[*rest.Unclear](err); ok {
		return &Strange{c.host}
	}
	return err
}
