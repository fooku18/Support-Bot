package e2e

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/scenario"
	"lumi/e2e/world"
)

var ready = []string{
	"answer-continuity",
	"ask-resume",
	"budget",
	"cancel",
	"channel-settings",
	"files",
	"fork",
	"long-reply",
	"message-lifecycle",
	"no-answer",
	"output-cap",
	"progress-checklist",
	"steer",
	"thread-commands",
	"thread-followup",
}

func TestScenarios(t *testing.T) {
	t.Parallel()
	w := world.New(t)
	scenarios := scenario.Load(t, "scenarios")
	runner := &scenario.Runner{Slack: w.Slack, Admin: world.Admin{World: w}, Asked: w.Asked, Settle: 0.3, Wait: patience.For(60 * time.Second)}
	w.Start()
	t.Run("ready", func(t *testing.T) {
		for _, name := range ready {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				channel, user := w.Channel(name)
				runner.Run(t, channel, user, scenarios[name])
				likeTheBaseline(t, name, w.Slack.Channel(channel))
			})
		}
	})
}

type look struct {
	Text   string
	Blocks []any
	File   string
}

var ofThisRun = []struct {
	is *regexp.Regexp
	as string
}{
	{regexp.MustCompile(`\bU0E2EP\d+\b`), "USER"},
	{regexp.MustCompile(`\bC0E2EC\d+\b`), "CHANNEL"},
	{regexp.MustCompile(`\b\d{10}\.\d{6}\b|\bp\d{16}\b`), "TS"},
	{regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\dZ`), "TIME"},
	{regexp.MustCompile(`\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b`), "RUN"},
}

var toolResult = regexp.MustCompile(`\{"content":".*","isError":false\}`)

func leveled(v any) any {
	switch v := v.(type) {
	case string:
		v = toolResult.ReplaceAllStringFunc(v, func(raw string) string {
			var result struct{ Content string }
			json.Unmarshal([]byte(raw), &result)
			return strings.Join(strings.Fields(result.Content), " ")
		})
		for _, one := range ofThisRun {
			v = one.is.ReplaceAllString(v, one.as)
		}
		return v
	case []any:
		for i := range v {
			v[i] = leveled(v[i])
		}
	case map[string]any:
		for k := range v {
			v[k] = leveled(v[k])
		}
	}
	return v
}

func looks(t *testing.T, messages []fakeslack.Message) []look {
	t.Helper()
	var out []look
	for _, m := range messages {
		if !m.FromApp() || m.MetadataType() == "support_agent_run_status" {
			continue
		}
		one := look{Text: leveled(m.Text).(string)}
		var blocks []any
		if len(m.Blocks) > 0 {
			if err := json.Unmarshal(m.Blocks, &blocks); err != nil {
				t.Fatal(err)
			}
		}
		for _, b := range blocks {
			delete(b.(map[string]any), "block_id")
			one.Blocks = append(one.Blocks, leveled(b))
		}
		for _, f := range m.Files {
			one.File = f.Name + "\n" + string(f.Data)
		}
		out = append(out, one)
	}
	return out
}

func likeTheBaseline(t *testing.T, name string, got []fakeslack.Message) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("baseline", "threads", name+".json"))
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	var recorded []fakeslack.Message
	if err := json.Unmarshal(raw, &recorded); err != nil {
		t.Fatal(err)
	}
	have, want := looks(t, got), looks(t, recorded)
	if len(have) != len(want) {
		t.Fatalf("%d messages, the TypeScript version posted %d", len(have), len(want))
	}
	for i := range want {
		if !reflect.DeepEqual(have[i], want[i]) {
			g, _ := json.Marshal(have[i])
			w, _ := json.Marshal(want[i])
			t.Errorf("message %d is\n%s\nthe TypeScript version posted\n%s", i, g, w)
		}
	}
}
