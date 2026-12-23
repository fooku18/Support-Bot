package chaos

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/internal/db"
)

type outcome struct {
	ID        string    `db:"id"`
	Key       string    `db:"event_key"`
	Kind      string    `db:"kind"`
	Channel   string    `db:"channel_id"`
	Thread    string    `db:"thread_ts"`
	User      string    `db:"user_id"`
	Source    string    `db:"source_ts"`
	State     string    `db:"state"`
	Outcome   string    `db:"outcome"`
	Request   string    `db:"request"`
	Answer    string    `db:"answer"`
	Origin    string    `db:"origin"`
	Retry     bool      `db:"retry"`
	Corrected bool      `db:"corrected"`
	CreatedAt time.Time `db:"created_at"`
}

const selectOutcomes = `select id::text, event_key, kind, channel_id, thread_ts, user_id, source_ts, state, outcome, request, answer, origin, retry,
	exists (select 1 from corrections c where c.run_id = runs.id) as corrected, created_at from runs order by created_at`

type post struct {
	fakeslack.Message
	event string
	from  struct {
		Run  string `json:"run_id"`
		Call string `json:"call_id"`
		Key  string `json:"key"`
	}
}

type verdict struct {
	*Storm
	ctx   context.Context
	runs  []outcome
	posts []post
	bad   []string
	where map[string]bool
}

func (s *Storm) open(ctx context.Context) string {
	var runs, events, shown, due int
	err := s.w.DB.QueryRow(ctx, `select (select count(*) from runs where state not in ('done', 'waiting')), (select count(*) from slack_events where handled_at is null), (select count(*) from progress),
		(select count(*) from followups f join runs r on r.id = f.run_id where due_at <= now() and not exists (select 1 from runs o where o.conversation_id = r.conversation_id and o.state = 'waiting'))`).Scan(&runs, &events, &shown, &due)
	if err != nil {
		return err.Error()
	}
	if left := s.w.Slack.Unacknowledged(); runs+events+shown+due > 0 {
		return fmt.Sprintf("%d runs, %d events, %d status messages and %d follow-ups are open, %d events are not acknowledged", runs, events, shown, due, left)
	}
	return ""
}

func (v *verdict) wrong(thread, format string, args ...any) {
	v.bad = append(v.bad, thread+": "+fmt.Sprintf(format, args...))
	v.where[thread] = true
}

func (s *Storm) judge(ctx context.Context) *verdict {
	v := &verdict{Storm: s, ctx: ctx, where: map[string]bool{}}
	var err error
	if v.runs, err = db.All[outcome](ctx, s.w.DB, selectOutcomes); err != nil {
		s.w.T.Fatal(err)
	}
	for _, channel := range s.channels {
		for _, m := range s.w.Slack.Channel(channel) {
			p := post{Message: m}
			var meta struct {
				EventType    string          `json:"event_type"`
				EventPayload json.RawMessage `json:"event_payload"`
			}
			json.Unmarshal(m.Metadata, &meta)
			json.Unmarshal(meta.EventPayload, &p.from)
			p.event = meta.EventType
			v.posts = append(v.posts, p)
		}
	}
	v.left()
	v.ofRuns()
	v.ofRequests()
	v.ofQuestions()
	v.ofTriggers()
	v.ofWrites()
	if s.shop != nil {
		s.shop.judge(v)
	}
	return v
}

func (v *verdict) left() {
	for _, p := range v.posts {
		if p.event == "support_agent_run_status" && !p.Deleted {
			v.wrong(p.ThreadTS, "the status message %s of run %s is left", p.TS, p.from.Run)
		}
		if len(p.Reactions["hourglass_flowing_sand"]) > 0 && !p.Deleted {
			v.wrong(cmpOr(p.ThreadTS, p.TS), "the hourglass on %s is left", p.TS)
		}
		if p.FromApp() && strings.Contains(p.Plain(), unfinished) {
			v.wrong(p.ThreadTS, "%s shows text of a step that was cut off", p.TS)
		}
	}
}

func cmpOr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func (v *verdict) count(event, run string) (n int) {
	for _, p := range v.posts {
		if p.event == event && p.from.Run == run {
			n++
		}
	}
	return n
}

func (v *verdict) withdrawn(r outcome) bool {
	return slices.ContainsFunc(v.ledger.all(), func(one said) bool { return one.gone && (one.ts == r.Source || one.ts == r.Thread) })
}

func (v *verdict) ofRuns() {
	for _, r := range v.runs {
		thread := cmpOr(r.Thread, r.Channel)
		answers, notices := v.count("lumi_answer", r.ID), v.count("lumi_notice", r.ID)
		quiet := r.Kind == "webhook" || r.Kind == "alert"
		say := func(format string, args ...any) {
			v.wrong(thread, "run %s (%s, %s) %s", r.ID, r.Kind, r.Outcome, fmt.Sprintf(format, args...))
		}
		if answers > 1 || notices > 1 {
			say("has %d answers and %d notices", answers, notices)
		}
		if r.State != "done" && r.State != "waiting" {
			say("is still %s", r.State)
			continue
		}
		switch r.Outcome {
		case "":
			if r.State == "done" {
				say("ended without an outcome")
			}
		case "answer", "stopped", "failed":
			if quiet && r.Outcome != "answer" {
				continue
			}
			if answers == 0 {
				say("has no answer in the thread")
			}
			if r.Outcome == "answer" && !r.Corrected && r.Origin == "" {
				v.answersItself(r)
			}
		case "withheld":
			if !v.withdrawn(r) {
				say("was withheld although nobody lost access")
			}
		}
	}
}

func (v *verdict) answersItself(r outcome) {
	i := strings.LastIndex(r.Request, "tok-")
	if i < 0 || strings.Contains(r.Request, "ask_user") || strings.Contains(r.Request, "STUB_ASK") {
		return
	}
	token := r.Request[i : i+strings.Index(r.Request[i:], ".")+1]
	if !strings.Contains(r.Request, "STUB_REPLY") {
		return
	}
	for _, p := range v.posts {
		if p.event == "lumi_answer" && p.from.Run == r.ID && !strings.Contains(p.Plain(), token) && !strings.Contains(p.Plain(), "STUB_ERROR no tool") {
			v.wrong(cmpOr(r.Thread, r.Channel), "the answer of run %s does not contain %s: %.200s", r.ID, token, p.Plain())
		}
	}
}

func (v *verdict) ofRequests() {
	var corrections, answers string
	if err := v.w.DB.QueryRow(v.ctx, "select coalesce((select string_agg(source_ts || ' ' || text, E'\n') from corrections), ''), coalesce((select string_agg(answer->>'text', E'\n') from questions), '')").Scan(&corrections, &answers); err != nil {
		v.w.T.Fatal(err)
	}
	for _, one := range v.ledger.all() {
		if !one.mention || one.token == "" || one.gone || v.gone(one.thread) {
			continue
		}
		has := slices.ContainsFunc(v.runs, func(r outcome) bool { return r.Source == one.ts || strings.Contains(r.Request, one.token) })
		if has || strings.Contains(corrections, one.ts) || strings.Contains(answers, one.token) {
			continue
		}
		told := slices.ContainsFunc(v.w.Slack.Ephemerals(one.user), func(e fakeslack.Ephemeral) bool {
			return e.Channel == one.channel && (e.ThreadTS == one.thread || one.ts == one.thread) && e.At.After(one.at)
		})
		if !told {
			v.wrong(one.thread, "nobody heard of the request %s of %s: %s", one.ts, one.user, one.text)
		}
	}
	rows, err := db.All[unread](v.ctx, v.w.DB, `select c.source_ts, c.text, r.id::text as run, r.thread_ts, r.outcome, r.answer from corrections c join runs r on r.id = c.run_id where not c.read`)
	if err != nil {
		v.w.T.Fatal(err)
	}
	for _, c := range rows {
		if (c.Outcome == "answer" || c.Outcome == "stopped" || c.Outcome == "failed") && !strings.Contains(c.Answer, "arrived after I finished") {
			v.wrong(c.Thread, "the correction %s of run %s (%s) was dropped silently", c.Source, c.Run, c.Outcome)
		}
	}
}

type unread struct {
	Source  string `db:"source_ts"`
	Text    string `db:"text"`
	Run     string `db:"run"`
	Thread  string `db:"thread_ts"`
	Outcome string `db:"outcome"`
	Answer  string `db:"answer"`
}

func (v *verdict) gone(ts string) bool {
	return slices.ContainsFunc(v.ledger.all(), func(one said) bool { return one.gone && one.ts == ts })
}

func (v *verdict) ofQuestions() {
	shown := map[string]int{}
	keys := map[string]int{}
	for _, p := range v.posts {
		if p.event == "lumi_question" {
			shown[p.from.Run+" "+p.from.Call]++
		}
		if p.from.Key != "" {
			keys[p.from.Key]++
		}
	}
	for key, n := range shown {
		if n > 1 {
			v.wrong("questions", "the question %s was asked %d times", key, n)
		}
	}
	for key, n := range keys {
		if n > 1 {
			v.wrong("replies", "%s was posted %d times", key, n)
		}
	}
	for _, r := range v.runs {
		if r.State == "waiting" && v.count("lumi_question", r.ID) == 0 {
			v.wrong(r.Thread, "run %s waits for an answer to a question nobody sees", r.ID)
		}
	}
}

func (v *verdict) ofTriggers() {
	v.ledger.mu.Lock()
	hooks, planned := v.ledger.hooks, v.ledger.planned
	v.ledger.mu.Unlock()
	for key, id := range hooks {
		n := 0
		for _, r := range v.runs {
			if r.Origin == id && strings.Contains(r.Request, key) {
				n++
			}
		}
		if n != 1 {
			v.wrong("hooks", "the delivery %s made %d runs", key, n)
		}
	}
	for id, want := range planned {
		n := 0
		for _, r := range v.runs {
			if r.Origin == id {
				n++
			}
		}
		if n != want {
			v.wrong("clock", "the schedule %s was due %d times and ran %d times", id, want, n)
		}
	}
}

type written struct {
	Run    string `db:"run"`
	Thread string `db:"thread_ts"`
	State  string `db:"state"`
	Input  string `db:"question"`
	Result string `db:"result"`
	Told   string `db:"told"`
}

func (v *verdict) ofWrites() {
	rows, err := db.All[written](v.ctx, v.w.DB, `select r.id::text as run, r.thread_ts, e.state, coalesce(q.question::text, '') as question, coalesce(e.result::text, '') as result, coalesce(t.result->>'text', '') as told
		from effects e join questions q on e.key = 'tool:' || q.run_id || ':' || q.call_id join runs r on r.id = q.run_id left join tool_results t on t.run_id = q.run_id and t.call_id = q.call_id where q.question->>'approval' = 'true'`)
	if err != nil {
		v.w.T.Fatal(err)
	}
	known := map[string]written{}
	for _, one := range rows {
		if i := strings.Index(one.Input, "shared tok-"); i >= 0 {
			known[one.Input[i:i+strings.Index(one.Input[i:], ".")+1]] = one
		}
	}
	count := map[string]int{}
	for _, p := range v.posts {
		if p.FromApp() && p.ThreadTS == "" && strings.HasPrefix(p.Text, "shared tok-") {
			count[p.Text[:strings.Index(p.Text, ".")+1]]++
		}
	}
	for text, n := range count {
		if one, ok := known[text]; n > 1 || !ok {
			v.wrong(cmpOr(one.Thread, "writes"), "%q was posted %d times in another channel; a record exists: %v", text, n, ok)
		}
	}
	for text, one := range known {
		want := 0
		if strings.Contains(one.Result, `\"posted\":true`) {
			want = 1
		}
		if one.State == "done" && count[text] != want {
			v.wrong(one.Thread, "run %s says it posted %q, which stands there %d times: %s", one.Run, text, count[text], one.Result)
		}
	}
	var uncertain int
	if err := v.w.DB.QueryRow(v.ctx, "select count(*) from effects where state = 'started'").Scan(&uncertain); err != nil {
		v.w.T.Fatal(err)
	}
	if uncertain > 0 {
		v.ledger.note("weather", "%d effects were cut off and never looked at again", uncertain)
	}
}

func (v *verdict) report() string {
	var b strings.Builder
	fmt.Fprintf(&b, "seed %d: %d findings\n", v.Seed, len(v.bad))
	for _, one := range v.bad {
		b.WriteString("  " + one + "\n")
	}
	shown, logs := 0, []string{}
	for _, p := range v.w.Processes() {
		logs = append(logs, strings.Split(p.Log(), "\n")...)
	}
	for thread := range v.where {
		if shown++; shown > 4 {
			break
		}
		fmt.Fprintf(&b, "\n== %s\n%s\n", thread, strings.Join(v.ledger.lines(thread, "weather"), "\n"))
		for _, p := range v.posts {
			if p.ThreadTS == thread || p.TS == thread {
				fmt.Fprintf(&b, "  %s %s %s run=%s deleted=%v %.160q %v\n", p.PostedAt.UTC().Format("15:04:05.000"), p.TS, p.event, p.from.Run, p.Deleted, p.Text, p.Reactions)
			}
		}
		for _, r := range v.runs {
			if r.Thread == thread {
				fmt.Fprintf(&b, "  run %s %s %s from %s by %s: %s %s retry=%v\n", r.CreatedAt.UTC().Format("15:04:05.000"), r.ID, r.Kind, r.Source, r.User, r.State, r.Outcome, r.Retry)
				for _, line := range logs {
					if strings.Contains(line, r.ID) {
						fmt.Fprintf(&b, "    %.400s\n", line)
					}
				}
			}
		}
	}
	return b.String()
}
