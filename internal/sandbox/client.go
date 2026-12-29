package sandbox

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

const (
	patience        = 15 * time.Second
	longestTransfer = 10 * time.Minute
	longestPack     = 3 * time.Minute
	mostAnswer      = 32 << 20
)

type Client struct {
	Base     string
	Key      string
	HTTP     *http.Client
	Patience time.Duration
	Longest  time.Duration
}

type Lost struct{ cause error }

func (l *Lost) Error() string { return "the sandbox does not answer: " + l.cause.Error() }

func (l *Lost) Unwrap() error { return l.cause }

func Call[Out any](ctx context.Context, c *Client, name string, in any) (Out, error) {
	return CallFor[Out](ctx, c, name, in, time.Minute)
}

func CallFor[Out any](ctx context.Context, c *Client, name string, in any, longest time.Duration) (Out, error) {
	var out Out
	body, err := json.Marshal(in)
	if err != nil {
		return out, err
	}
	return out, c.again(ctx, longest, func(ctx context.Context) error {
		res, err := c.send(ctx, "POST", "/v1/"+name, bytes.NewReader(body))
		if err != nil {
			return err
		}
		defer res.Body.Close()
		return decode(res.Body, &out)
	})
}

func (c *Client) transfer(ctx context.Context, do func(ctx context.Context) error) error {
	return c.again(ctx, cmp.Or(c.Longest, longestTransfer), do)
}

func (c *Client) again(ctx context.Context, longest time.Duration, do func(ctx context.Context) error) error {
	wait, until := 100*time.Millisecond, time.Now().Add(cmp.Or(c.Patience, patience))
	for {
		limited, cancel := context.WithTimeout(ctx, longest)
		err := do(limited)
		cancel()
		if _, answered := errors.AsType[*Failure](err); err == nil || answered || ctx.Err() != nil {
			return errors.Join(err, ctx.Err())
		}
		if time.Now().Add(wait).After(until) {
			return &Lost{err}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		wait = min(2*wait, 3*time.Second)
	}
}

func decode(from io.Reader, into any) error {
	raw, err := io.ReadAll(io.LimitReader(from, mostAnswer+1))
	if err != nil {
		return err
	}
	if len(raw) > mostAnswer {
		return &Failure{TooLarge, fmt.Sprintf("the answer of the sandbox has more than %d MiB; ask for less", mostAnswer>>20)}
	}
	if err := json.Unmarshal(raw, into); err != nil {
		return fmt.Errorf("the answer is not what a sandbox says: %w", err)
	}
	return nil
}

func (c *Client) send(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.Base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Key)
	direct := *c.HTTP
	direct.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := direct.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusOK {
		return res, nil
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	var f Failure
	if json.Unmarshal(raw, &f) == nil && f.Code != "" {
		return nil, &f
	}
	if res.StatusCode == http.StatusUnauthorized {
		return nil, &Failure{Refused, "the sandbox does not accept the key of this server"}
	}
	return nil, fmt.Errorf("HTTP %d", res.StatusCode)
}

func params(name string, in any) (string, error) {
	raw, err := json.Marshal(in)
	return "/v1/" + name + "?in=" + url.QueryEscape(string(raw)), err
}

func Upload[Out any](ctx context.Context, c *Client, name string, in any, open func() (io.ReadCloser, error)) (Out, error) {
	var out Out
	path, err := params(name, in)
	if err != nil {
		return out, err
	}
	return out, c.transfer(ctx, func(ctx context.Context) error {
		body, err := open()
		if err != nil {
			return err
		}
		defer body.Close()
		res, err := c.send(ctx, "PUT", path, body)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		return decode(res.Body, &out)
	})
}

const AnswerHeader = "Sandbox-Answer"

func (c *Client) Pack(ctx context.Context, in Pack, most int64) (out Packed, bundle []byte, err error) {
	path, err := params("pack", in)
	if err != nil {
		return out, nil, err
	}
	err = c.again(ctx, cmp.Or(c.Longest, longestPack), func(ctx context.Context) error {
		res, err := c.send(ctx, "GET", path, nil)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		raw, err := base64.StdEncoding.DecodeString(res.Header.Get(AnswerHeader))
		if err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			return fmt.Errorf("the answer is not what a sandbox says: %w", err)
		}
		if bundle, err = io.ReadAll(io.LimitReader(res.Body, most+1)); err != nil {
			return err
		}
		if int64(len(bundle)) > most {
			return &Failure{TooLarge, fmt.Sprintf("the changes need more than %d MiB", most>>20)}
		}
		return nil
	})
	return out, bundle, err
}

func (c *Client) Media(ctx context.Context, name string) (data []byte, err error) {
	err = c.transfer(ctx, func(ctx context.Context) error {
		res, err := c.send(ctx, "GET", MediaPath+url.PathEscape(name), nil)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if data, err = io.ReadAll(io.LimitReader(res.Body, MostMedia+1)); err == nil && len(data) > MostMedia {
			return &Failure{TooLarge, fmt.Sprintf("%s has more than %d MiB", name, MostMedia>>20)}
		}
		return err
	})
	return data, err
}
