package follow

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"lumi/internal/coding/publish"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/run"
)

const (
	ReadyAction = "ready_for_review"
	openAction  = "open_merge_request"
)

const delivered = "o.conversation_id = p.conversation_id and o.state = 'done' and o.outcome = 'answer' and o.answer_ts <> '' and p.project_id = any(o.published)"

const place = "(select o.id from runs o where " + delivered + " order by o.created_at desc, o.id desc limit 1)"

type state struct {
	Text  string `json:"text"`
	Ready bool   `json:"ready"`
}

func (s state) String() string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

type placed struct {
	Conversation string `db:"conversation_id"`
	ProjectID    string `db:"project_id"`
	Project      string `db:"project"`
	Number       int64  `db:"iid"`
	URL          string `db:"url"`
	Draft        string `db:"draft"`
	Wanted       string `db:"wanted"`
}

func (p placed) state() state {
	var s state
	if p.Wanted != "" && json.Unmarshal([]byte(p.Wanted), &s) == nil {
		return s
	}
	now := "published"
	if p.Draft != "" {
		now = "draft"
	}
	return state{Text: fmt.Sprintf("Merge request %s: %s.", p.name(), now), Ready: p.Draft == publish.DraftBegun}
}

func (p placed) name() string { return link(fmt.Sprintf("%s!%d", p.Project, p.Number), p.URL) }

func (p placed) buttons(ready, several bool) []any {
	of := ""
	if several {
		of = ": " + p.Project
	}
	var all []render.Button
	if ready {
		all = append(all, render.Button{Action: ReadyAction + ":" + p.ProjectID, Text: "Ready for review" + of, Value: p.Conversation + ":" + p.ProjectID})
	}
	if address.MatchString(p.URL) {
		all = append(all, render.Button{Action: openAction + ":" + p.ProjectID, Text: "Open MR" + of, URL: p.URL})
	}
	if len(all) == 0 {
		return nil
	}
	return []any{render.Buttons(ReadyAction+":"+p.ProjectID, all...)}
}

func (r *request) placed() placed {
	return placed{Conversation: r.Conversation, ProjectID: r.ProjectID, Project: r.Project, Number: r.Number, URL: r.URL, Draft: r.Draft}
}

func (f *Follower) State(ctx context.Context, r run.Run) (blocks []any, plain string, err error) {
	if r.Apart() {
		return nil, "", nil
	}
	where := "p.run_id = $2 and not p.sending"
	if r.Over() {
		where = place + " = $2"
	}
	all, err := db.All[placed](ctx, f.DB, `select p.conversation_id::text, p.project_id, p.project, p.iid, p.url, p.draft, case when f.commit = p.commit then f.wanted else '' end as wanted
		from publications p left join followed f using (conversation_id, project_id) where p.conversation_id = $1 and p.iid <> 0 and p.commit <> '' and `+where+` order by p.project, p.project_id`, r.ConversationID, r.ID)
	if err != nil {
		return nil, "", err
	}
	var lines []string
	for _, p := range all {
		s := p.state()
		line := slack(s.Text)
		lines = append(lines, line)
		blocks = append(append(blocks, render.Context(line)), p.buttons(s.Ready, len(all) > 1)...)
	}
	return blocks, strings.Join(lines, "\n"), nil
}
