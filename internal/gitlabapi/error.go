package gitlabapi

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	NoProject     = "404 Project Not Found"
	aDay          = 24 * 60 * 60
	longestReason = 300
)

type Error struct {
	Status int
	Reason string
	Wait   time.Duration
}

type Strange struct{ Host string }

func (s *Strange) Error() string {
	return fmt.Sprintf("%s did not answer the way GitLab's API does, so nothing is known", s.Host)
}

func (e *Error) Error() string {
	why := ""
	if e.Reason != "" {
		why = ": " + e.Reason
	}
	switch {
	case e.Status < 400:
		return "GitLab sent a redirect to another address, which is not followed"
	case e.Status == http.StatusUnauthorized:
		return "GitLab refuses the access token (wrong, expired or revoked). An administrator has to enter a new one"
	case e.NoScope():
		return "GitLab refused the request because the access token lacks the scope read_api. An administrator has to enter a token that has it"
	case e.Status == http.StatusForbidden:
		return "GitLab refused the request (forbidden for this token)" + why
	case e.Status == http.StatusNotFound && e.Reason == NoProject:
		return "GitLab project was not found (or is not visible to this token)"
	case e.Status == http.StatusNotFound:
		return "GitLab resource was not found (or is not visible to this token)" + why
	case e.Status == http.StatusTooManyRequests:
		return fmt.Sprintf("GitLab's rate limit is reached; it answers again in %s. Go on with what you have, or say that it has to wait", e.Wait)
	case e.Status >= 500:
		return fmt.Sprintf("GitLab has a problem of its own (HTTP %d); try again later", e.Status)
	}
	return fmt.Sprintf("GitLab rejected the request (HTTP %d)%s", e.Status, why)
}

func (e *Error) NoScope() bool {
	return e.Status == http.StatusForbidden && strings.HasPrefix(e.Reason, "insufficient_scope")
}

func refusal(res *http.Response) *Error {
	defer res.Body.Close()
	e := &Error{Status: res.StatusCode}
	if e.Status == http.StatusTooManyRequests {
		seconds, err := strconv.Atoi(res.Header.Get("Retry-After"))
		if err != nil || seconds < 0 {
			seconds = 60
		}
		e.Wait = time.Duration(min(seconds, aDay)) * time.Second
	}
	body, _ := io.ReadAll(io.LimitReader(res.Body, 16<<10))
	var said struct {
		Message     json.RawMessage `json:"message"`
		Error       json.RawMessage `json:"error"`
		Description json.RawMessage `json:"error_description"`
	}
	json.Unmarshal(body, &said)
	var parts []string
	for _, raw := range []json.RawMessage{said.Message, said.Error, said.Description} {
		text := ""
		if json.Unmarshal(raw, &text) != nil {
			text = string(raw)
		}
		if text != "" && text != "null" {
			parts = append(parts, text)
		}
	}
	reason := []rune(strings.Join(parts, ": "))
	if len(reason) > longestReason {
		reason = append(reason[:longestReason], '…')
	}
	e.Reason = string(reason)
	return e
}
