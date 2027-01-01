package e2e

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/world"
	"lumi/internal/spec"
)

func TestThreadAndFilesReachTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-5", "FIL-3", "MDL-37")
	w := world.New(t)
	var watched atomic.Int32
	w.Proxy.Handle("generativelanguage.googleapis.com", http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/v1beta/models/gemini-flash:generateContent" || r.Header.Get("X-Goog-Api-Key") != "synthetic-reader-key" || !strings.Contains(string(body), `"mimeType":"video/mp4"`) {
			http.Error(out, "unexpected request", http.StatusBadRequest)
			return
		}
		watched.Add(1)
		io.WriteString(out, `{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"Gate code: OSPREY-63"}]}}]}`)
	}))
	w.Env["PAGE_READER_MODEL"], w.Env["PAGE_READER_API_KEY"] = "gemini-flash", "synthetic-reader-key"
	channel, user := w.Channel("alerts")
	p := w.Start()
	root := w.Slack.Send(fakeslack.Draft{BotID: "B0123456789", BotName: "Alerting", Channel: channel, Attachments: json.RawMessage(`[{"title":"Disk full","fields":[{"title":"Host","value":"db-1"}]}]`),
		Files: []fakeslack.File{{Name: "log.txt", MIME: "text/plain", Data: []byte("SECRET-LOG")}}})
	w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Thread: root, Text: "<@" + fakeslack.BotUser + "> STUB_REPLY one",
		Attachments: json.RawMessage(`[{"is_share":true,"author_name":"a colleague","text":"FORWARDED-7"}]`),
		Files:       []fakeslack.File{{Name: "clip.mp4", MIME: "video/mp4", Data: []byte("clip")}}})
	w.Await(channel, root, 1)
	first := w.Model.Requests()[0].AllText()
	for _, want := range []string{"STUB_REPLY one\nForwarded message from a colleague:\nFORWARDED-7", `"botName":"Alerting","text":"Disk full\nHost: db-1"`, "Gate code: OSPREY-63", "SECRET-LOG"} {
		if !strings.Contains(first, want) {
			t.Fatalf("the request lacks %q:\n%s", want, first)
		}
	}
	m, _ := w.Slack.Message(channel, root)
	w.Slack.DeleteFile(m.Files[0].ID)
	p.Kill()
	w.Start()
	w.Say(channel, user, root, "STUB_REPLY two")
	w.Await(channel, root, 2)
	second := w.Model.Requests()[1].AllText()
	if strings.Contains(second, "SECRET-LOG") || !strings.Contains(second, "Only later was the file deleted in Slack and its contents taken out of this record.") || !strings.Contains(second, "Gate code: OSPREY-63") {
		t.Fatalf("the second request:\n%s", second)
	}
	if n := len(w.Slack.Calls("download")); n != 2 || watched.Load() != 1 {
		t.Fatalf("%d downloads and %d looks at the video for two files", n, watched.Load())
	}
	var rows int
	if err := w.DB.QueryRow(t.Context(), "select count(*) from model_requests").Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if asked := len(w.Model.Requests()); rows != asked {
		t.Errorf("%d rows for %d requests to the model and a look at a video", rows, asked)
	}
}
