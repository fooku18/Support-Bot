package gitlabapi

import (
	"fmt"
	"net/http"
	"strings"
	"time"
)

const NoProject = "404 Project Not Found"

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
		return fmt.Sprintf("GitLab's rate limit is reached; it answers again in %s at the earliest. Go on with what you have, or say that it has to wait", e.Wait)
	case e.Status >= 500:
		return fmt.Sprintf("GitLab has a problem of its own (HTTP %d); try again later", e.Status)
	}
	return fmt.Sprintf("GitLab rejected the request (HTTP %d)%s", e.Status, why)
}

func (e *Error) NoScope() bool {
	return e.Status == http.StatusForbidden && strings.HasPrefix(e.Reason, "insufficient_scope")
}
