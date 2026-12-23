package slacktransport_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lumi/internal/slacktransport"
	"lumi/internal/spec"
)

func TestAReadOnlyTransportSendsNoWrite(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-20")
	var asked []string
	slack := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, strings.TrimPrefix(r.URL.Path, "/"))
		io.WriteString(w, `{"ok":true}`)
	}))
	defer slack.Close()
	reading := &slacktransport.Transport{HTTP: slack.Client(), Base: slack.URL + "/", ReadOnly: true}
	for _, method := range []string{"conversations.replies", "users.info", "assistant.search.context"} {
		if err := reading.Call(t.Context(), "synthetic", method, nil, nil); err != nil {
			t.Errorf("%s: %v", method, err)
		}
	}
	for _, method := range []string{"chat.postMessage", "chat.postEphemeral", "chat.update", "reactions.add", "views.open", "assistant.threads.setStatus", "files.getUploadURLExternal"} {
		if err := reading.Call(t.Context(), "synthetic", method, nil, nil); slacktransport.Code(err) == "" {
			t.Errorf("%s: %v", method, err)
		}
	}
	if got := strings.Join(asked, " "); got != "conversations.replies users.info assistant.search.context" {
		t.Errorf("Slack was asked for %s", got)
	}
}
