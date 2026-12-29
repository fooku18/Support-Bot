package slackapi_test

import (
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

type pagesOf map[string]string

func (p pagesOf) RoundTrip(r *http.Request) (*http.Response, error) {
	raw, _ := io.ReadAll(r.Body)
	asked, _ := url.ParseQuery(string(raw))
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(p[asked.Get("cursor")]))}, nil
}

func TestEveryPageOfTheChannelsCountsOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-15")
	own := func(pages pagesOf) (string, error) {
		c := slackapi.New(&slacktransport.Transport{HTTP: &http.Client{Transport: pages}, Base: "https://slack.example.com/api/"}, "synthetic")
		all, err := c.OwnChannels(t.Context())
		var ids []string
		for _, one := range all {
			ids = append(ids, one.ID)
		}
		return strings.Join(ids, " "), err
	}
	got, err := own(pagesOf{
		"":    `{"ok":true,"channels":[{"id":"C1","name":"alerts"},null,{"id":"C2"}],"response_metadata":{"next_cursor":"two"}}`,
		"two": `{"ok":true,"channels":[{"id":"C2"},{"id":"C3"}],"response_metadata":{"next_cursor":""}}`,
	})
	if err != nil || got != "C1 C2 C3" {
		t.Errorf("the channels are %q: %v", got, err)
	}
	if got, err := own(pagesOf{"": `{"ok":true,"channels":[{"id":"C1"}],"response_metadata":{"next_cursor":"two"}}`, "two": `{"ok":false,"error":"internal_error"}`}); err == nil {
		t.Errorf("a list without its second page counts as whole: %q", got)
	}
	if got, err := own(pagesOf{"": `{"ok":true,"channels":[],"response_metadata":{"next_cursor":"again"}}`, "again": `{"ok":true,"channels":[],"response_metadata":{"next_cursor":"again"}}`}); err == nil {
		t.Errorf("a list without an end counts as whole: %q", got)
	}
}
