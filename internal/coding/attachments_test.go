//go:build linux

package coding_test

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

var prices = regexp.MustCompile(`"id":"(\w+)","name":"prices.csv"`)

func pricesIn(text string) (id string) {
	if m := prices.FindStringSubmatch(text); m != nil {
		return m[1]
	}
	return ""
}

func TestPartsOfAFileBeforeAndAfterThePlan(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-26", "FIL-27", "PLN-18")
	var rows strings.Builder
	for i := 0; rows.Len() < 200_000; i++ {
		fmt.Fprintf(&rows, "item %d,%d.50\n", i, i%90)
	}
	f := newFlow(t, func(q asked) move {
		id := pricesIn(q.all())
		part := func(offset int) move {
			return move{tool: "read_attachment", in: object{"file_id": id, "offset": offset}}
		}
		switch {
		case q.model == "sonnet" && q.step == 0:
			return part(0)
		case q.model == "sonnet":
			return move{tool: "route_to_coding"}
		case q.model == "opus" && strings.HasPrefix(q.last, "Attachment "+id):
			return move{tool: "clone_repository", in: object{"project": "group/app"}}
		case q.model == "opus" && strings.Contains(q.all(), "cloned group/app"):
			return move{tool: "propose_plan", in: proposal(nil)}
		case q.model == "opus":
			return part(190_000)
		case strings.HasPrefix(q.last, "Attachment "+id):
			return says("changed")
		case strings.Contains(q.last, `"name":"prices.csv"`):
			return part(199_000)
		}
		return move{tool: "read_attachment"}
	})
	f.models("sonnet", "opus", "haiku")
	root := f.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Text: "<@" + fakeslack.BotUser + "> Please use these prices in group/app.", Files: []fakeslack.File{{Name: "prices.csv", MIME: "text/csv", Data: []byte(rows.String())}}})
	m, _ := f.Slack.Message(rig.Channel, root)
	id := m.Files[0].ID
	f.Posted(root, "changed")
	all := f.requests()
	last := all[slices.IndexFunc(all, func(q asked) bool { return q.model == "haiku" })-1]
	f.contains(last.all(), "Attachment "+id+", version ", "item 0,0.50\n", "bytes 190000-", "end of file")
	last = all[len(all)-1]
	if last.model != "haiku" || strings.Contains(last.all(), "item 0,0.50\n") {
		t.Errorf("the change is made by %s with the parts of the exploration", last.model)
	}
	f.contains(last.all(), `"id":"`+id+`"`, "bytes 199000-", "end of file")
}
