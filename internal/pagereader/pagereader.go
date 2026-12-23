package pagereader

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const DefaultBase = "https://generativelanguage.googleapis.com/v1beta"

type Reader struct {
	HTTP             *http.Client
	Base, Model, Key string
}

type Refusal string

func (r Refusal) Error() string { return string(r) }

type (
	part struct {
		Text    string `json:"text,omitempty"`
		Inline  *blob  `json:"inlineData,omitempty"`
		Thought bool   `json:"thought,omitempty"`
	}
	blob struct {
		MIME string `json:"mimeType"`
		Data []byte `json:"data"`
	}
	content struct {
		Role  string `json:"role,omitempty"`
		Parts []part `json:"parts"`
	}
	request struct {
		System   content   `json:"systemInstruction"`
		Contents []content `json:"contents"`
		Tools    []any     `json:"tools,omitempty"`
		Config   config    `json:"generationConfig"`
	}
	config struct {
		MaxOutput   int     `json:"maxOutputTokens"`
		Temperature float64 `json:"temperature"`
		Thinking    struct {
			Budget int `json:"thinkingBudget"`
		} `json:"thinkingConfig"`
	}
	candidate struct {
		Finish  string  `json:"finishReason"`
		Content content `json:"content"`
		Context struct {
			Pages []struct {
				URL    string `json:"retrievedUrl"`
				Status string `json:"urlRetrievalStatus"`
			} `json:"urlMetadata"`
		} `json:"urlContextMetadata"`
	}
)

func (c candidate) text() string {
	var b strings.Builder
	for _, p := range c.Content.Parts {
		if !p.Thought {
			b.WriteString(p.Text)
		}
	}
	return strings.TrimSpace(b.String())
}

const mostAnswer = 1_000_000

var retries = []time.Duration{time.Second, 3 * time.Second}

func (r *Reader) ask(ctx context.Context, what string, limit time.Duration, q request) (candidate, error) {
	raw, err := json.Marshal(q)
	if err != nil {
		return candidate{}, err
	}
	limited, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	for attempt := 0; ; attempt++ {
		status, wait, body, err := r.post(limited, raw)
		switch {
		case ctx.Err() != nil:
			return candidate{}, ctx.Err()
		case limited.Err() != nil:
			return candidate{}, Refusal("the " + what + " timed out")
		case err != nil:
			return candidate{}, Refusal("the " + what + " could not be reached")
		case status == http.StatusOK:
			return read(what, body)
		}
		busy := status == http.StatusTooManyRequests || status == http.StatusBadGateway || status == http.StatusServiceUnavailable
		refused := Refusal(fmt.Sprintf("the %s refused the request (HTTP %d)", what, status))
		if !busy || attempt == len(retries) {
			return candidate{}, refused
		}
		wait = max(wait, retries[attempt])
		if end, _ := limited.Deadline(); time.Until(end) <= wait {
			return candidate{}, refused
		}
		select {
		case <-limited.Done():
		case <-time.After(wait):
		}
	}
}

func (r *Reader) post(ctx context.Context, raw []byte) (status int, wait time.Duration, body []byte, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(r.Base, "/")+"/models/"+r.Model+":generateContent", bytes.NewReader(raw))
	if err != nil {
		return 0, 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Goog-Api-Key", r.Key)
	client := *r.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return 0, 0, nil, err
	}
	defer res.Body.Close()
	seconds, _ := strconv.Atoi(res.Header.Get("Retry-After"))
	if res.StatusCode == http.StatusOK {
		body, err = io.ReadAll(io.LimitReader(res.Body, mostAnswer+1))
	}
	return res.StatusCode, time.Duration(seconds) * time.Second, body, err
}

func read(what string, body []byte) (candidate, error) {
	if len(body) > mostAnswer {
		return candidate{}, Refusal("the " + what + " answered too much")
	}
	var answer struct{ Candidates []candidate }
	if err := json.Unmarshal(body, &answer); err != nil {
		return candidate{}, Refusal("the " + what + " returned an invalid answer")
	}
	if len(answer.Candidates) == 0 {
		return candidate{}, nil
	}
	return answer.Candidates[0], nil
}

const (
	mostText  = 12_000
	truncated = "\n[…truncated]"
)

func shortened(text string, wasCut bool) string {
	runes := []rune(text)
	if !wasCut && len(runes) <= mostText {
		return text
	}
	return string(runes[:min(len(runes), mostText-len([]rune(truncated)))]) + truncated
}
