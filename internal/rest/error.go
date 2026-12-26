package rest

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
)

const longestSaying = 300

type Error struct {
	Service string
	Status  int
	Says    string
	Wait    time.Duration
}

func (e *Error) Error() string {
	text := fmt.Sprintf(e.meaning(), e.Service) + fmt.Sprintf(" (%d).", e.Status)
	if e.Status == http.StatusTooManyRequests {
		text += fmt.Sprintf(" Try again in %s.", max(e.Wait, time.Second))
	}
	if e.Says != "" {
		text += " It says: " + e.Says
	}
	return text
}

func (e *Error) meaning() string {
	switch {
	case e.Status < 400:
		return "%s answered with a redirect that leaves its API, which the bot does not follow"
	case e.Status == http.StatusUnauthorized:
		return "%s does not accept the credential of this connection"
	case e.Status == http.StatusForbidden:
		return "%s does not allow this to the account of this connection"
	case e.Status == http.StatusNotFound:
		return "%s has no such thing, or does not show it to the account of this connection"
	case e.Status == http.StatusTooManyRequests:
		return "%s limits how often it may be asked"
	case e.Status < 500:
		return "%s refused the request"
	}
	return "%s has a problem of its own; try again later"
}

type Unclear struct{ says string }

func (u *Unclear) Error() string { return u.says }

func Status(err error) int {
	if e, ok := errors.AsType[*Error](err); ok {
		return e.Status
	}
	return 0
}

func saying(answer []byte) string {
	var body map[string]any
	if json.Unmarshal(answer, &body) != nil {
		return ""
	}
	if code, why := words(body["error"]), words(body["error_description"]); code != "" && why != "" {
		body["error_description"] = code + ": " + why
	}
	for _, name := range []string{"message", "error_description", "errorMessages", "error", "errors", "detail", "title"} {
		if said := Short(words(body[name]), longestSaying); said != "" {
			return said
		}
	}
	return ""
}

func Short(text string, most int) string {
	said := []rune(strings.Join(strings.Fields(text), " "))
	if len(said) > most {
		return string(said[:most-1]) + "…"
	}
	return string(said)
}

func words(v any) string {
	var out []string
	switch v := v.(type) {
	case string:
		return v
	case []any:
		for _, one := range v {
			out = append(out, words(one))
		}
	case map[string]any:
		for _, name := range slices.Sorted(maps.Keys(v)) {
			said := words(v[name])
			if said != "" && name != "message" {
				said = name + ": " + said
			}
			if said != "" {
				out = append(out, said)
			}
		}
	}
	return strings.Join(out, " ")
}
