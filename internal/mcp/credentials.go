package mcp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"lumi/internal/crash"
	"lumi/internal/redact"
)

var (
	ErrSignIn  = errors.New("the token URL or the server does not accept the client ID, the secret or the token made from them")
	ErrNoToken = errors.New("the token URL gave no access token")
)

const (
	longestSignIn = 10 * time.Second
	mostOfToken   = 16 << 10
	betweenAsks   = 15 * time.Second
	longestPause  = time.Hour
	longestEarly  = 30 * time.Second
	stillUsed     = time.Minute
)

type Credentials struct {
	HTTP            *http.Client
	URL, ID, Secret string

	mu       sync.Mutex
	current  *access
	issued   []*access
	renewal  *renewal
	notUntil time.Time
	failure  error
}

type access struct {
	value                 string
	renew, usable, unused time.Time
}

type renewal struct {
	done  chan struct{}
	value string
	err   error
}

func (c *Credentials) Token(ctx context.Context) (string, error) {
	c.mu.Lock()
	t, now := c.current, time.Now()
	if t != nil && now.Before(t.usable) {
		if !now.Before(t.renew) {
			c.begin(now)
		}
		c.mu.Unlock()
		return t.value, nil
	}
	r, err := c.begin(now)
	c.mu.Unlock()
	if err != nil {
		return "", err
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-r.done:
		return r.value, r.err
	}
}

func (c *Credentials) Refused(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.current != nil && c.current.value == token {
		c.current, c.failure = nil, ErrSignIn
	}
}

func (c *Credentials) begin(now time.Time) (*renewal, error) {
	if c.renewal != nil {
		return c.renewal, nil
	}
	if now.Before(c.notUntil) {
		return nil, c.failure
	}
	c.notUntil, c.failure = now.Add(betweenAsks), ErrNoToken
	r := &renewal{done: make(chan struct{})}
	c.renewal = r
	go func() {
		defer close(r.done)
		var t *access
		var pause time.Duration
		err := crash.Guard(func() (err error) {
			t, pause, err = c.ask(now)
			return err
		})
		c.mu.Lock()
		defer c.mu.Unlock()
		c.renewal = nil
		if err != nil {
			r.err, c.failure = err, err
			c.notUntil = later(c.notUntil, time.Now().Add(pause))
			return
		}
		c.keep(t)
		r.value = t.value
	}()
	return r, nil
}

func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

func (c *Credentials) keep(t *access) {
	c.issued = slices.DeleteFunc(c.issued, func(old *access) bool {
		if old.value == t.value {
			return true
		}
		if time.Now().Before(old.unused) {
			return false
		}
		redact.Release(old.value)
		return true
	})
	redact.Hold(t.value)
	c.current, c.issued = t, append(c.issued, t)
}

var tokenForm = regexp.MustCompile(`^[A-Za-z0-9._~+/-]{16,}=*$`)

var asSent = strings.NewReplacer("%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

func encoded(text string) string { return asSent.Replace(url.QueryEscape(text)) }

func (c *Credentials) ask(now time.Time) (*access, time.Duration, error) {
	ctx, cancel := context.WithTimeout(context.Background(), longestSignIn)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL, strings.NewReader("grant_type=client_credentials"))
	if err != nil || req.URL.Scheme != "https" {
		return nil, 0, fmt.Errorf("%w: its address must begin with https://", ErrNoToken)
	}
	basic := base64.StdEncoding.EncodeToString([]byte(encoded(c.ID) + ":" + encoded(c.Secret)))
	redact.Hold(basic)
	req.Header.Set("Authorization", "Basic "+basic)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	web := *c.HTTP
	web.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := web.Do(req)
	if ctx.Err() != nil {
		return nil, 0, fmt.Errorf("%w: it did not answer within %s", ErrNoToken, longestSignIn)
	}
	if err != nil {
		return nil, 0, fmt.Errorf("%w: it could not be reached: %w", ErrNoToken, bare(err))
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusBadRequest, http.StatusUnauthorized:
		return nil, asked(res), ErrSignIn
	default:
		return nil, asked(res), fmt.Errorf("%w: it answered HTTP %d", ErrNoToken, res.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, mostOfToken+1))
	var answer struct {
		Token   string  `json:"access_token"`
		Type    string  `json:"token_type"`
		Seconds float64 `json:"expires_in"`
	}
	switch {
	case err != nil:
		return nil, 0, fmt.Errorf("%w: its answer broke off", ErrNoToken)
	case len(raw) > mostOfToken:
		return nil, 0, fmt.Errorf("%w: its answer is larger than %d KB", ErrNoToken, mostOfToken>>10)
	case json.Unmarshal(raw, &answer) != nil:
		return nil, 0, fmt.Errorf("%w: its answer cannot be read", ErrNoToken)
	case !strings.EqualFold(answer.Type, "bearer"):
		return nil, 0, fmt.Errorf("%w: token_type is not Bearer", ErrNoToken)
	case !tokenForm.MatchString(answer.Token):
		return nil, 0, fmt.Errorf("%w: access_token is missing, shorter than 16 characters or malformed", ErrNoToken)
	case answer.Seconds <= 0:
		return nil, 0, fmt.Errorf("%w: expires_in is missing", ErrNoToken)
	}
	life := time.Duration(min(answer.Seconds, 1e9) * float64(time.Second))
	return &access{answer.Token, now.Add(life / 2), now.Add(life - min(life/10, longestEarly)), now.Add(life + stillUsed)}, 0, nil
}

func bare(err error) error {
	if wrapped, ok := errors.AsType[*url.Error](err); ok {
		return wrapped.Err
	}
	return err
}

func asked(res *http.Response) time.Duration {
	header := res.Header.Get("Retry-After")
	if seconds, err := strconv.Atoi(header); err == nil {
		return min(time.Duration(min(max(seconds, 0), 1<<20))*time.Second, longestPause)
	}
	if at, err := http.ParseTime(header); err == nil {
		return min(time.Until(at), longestPause)
	}
	return 0
}
