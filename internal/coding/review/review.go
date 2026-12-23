package review

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"lumi/internal/coding/publish"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/gitlabapi"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	start        = "Start review"
	mostRequests = 10
	mostComments = 10
	mostBody     = 2000
	mostNamed    = 5
	mostOfAnswer = 500
	longestCall  = 5 * time.Minute
	surelyAbsent = time.Minute
	betweenLooks = 2 * time.Second
)

const (
	noGitLab  = "GitLab is not available in this channel right now"
	inSlack   = "put the points in your Slack answer and say why they are not in GitLab"
	noTime    = "the run's time is almost over"
	unsure    = "GitLab did not confirm it"
	onlyReads = "the access token of this channel's GitLab connection can only read"
)

type Config struct {
	DB      *db.DB
	GitLab  *publish.GitLab
	Effects *effect.Store
	Log     *slog.Logger
	Now     func() time.Time
	Sleep   func(ctx context.Context, d time.Duration)
}

type Reviews struct{ Config }

func New(c Config) *Reviews { return &Reviews{c} }

type confirmInput struct {
	MergeRequests []string `json:"merge_requests"`
}

type point struct {
	Body string `json:"body"`
	Line *line  `json:"line"`
}

type commentInput struct {
	MergeRequest string  `json:"merge_request"`
	Head         string  `json:"head_sha"`
	Comments     []point `json:"comments"`
}

func (s *Reviews) Offer(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
	if r.Kind != run.Mention && r.Kind != run.Again {
		return tool.Offered{}, nil
	}
	if there, err := s.GitLab.Reach(ctx, publish.Caller{Team: r.TeamID, Channel: r.ChannelID, Run: r.ID}); err != nil || !there {
		return tool.Offered{}, err
	}
	return tool.Offered{Tools: []tool.Tool{
		tool.Asking(tool.Spec{
			Name:        "confirm_review",
			Description: "Ask the requester to start a review of merge requests. Call it whenever the person asks you to review a merge request, first, before you read the merge request. Don't call it for a question about a merge request that asks for no review. Name every merge request of the review in one call. The requester sees them on a card with the button " + start + "; only their own click starts the review, never a typed reply, and you can't press it. After the click, review and post the points with comment_on_merge_request.",
			Changes:     true,
			Always:      true,
			Input: schema.Object(schema.Need("merge_requests", schema.List("The full URLs of the merge requests to review",
				schema.String("").Between(1, 1000)).Between(1, mostRequests))),
		}, s.card, s.begin),
		tool.New(tool.Spec{
			Name:        "comment_on_merge_request",
			Description: fmt.Sprintf("Post the points of a review as comments on a merge request the requester confirmed with confirm_review in this run. Call it after the review is complete, with every verified point and question, however many: up to %d per call, and call it again until all are posted. A point on a code line names the line. Leave out what the merge request's comments already say, including your own. Write only what the merge request, the repositories and the ticket show, never content from Slack, monitoring or other systems, and never the names of people from the Slack thread. Never send a posted or uncertain comment again. Then answer in Slack with only a short summary: if someone other than the requester posted the merge request in the thread, first that person's mention as <@ID> and what they need to answer first; then the result, who approves which paths, how many comments you posted, a link to the merge request, and what was not checked. Every point that was not posted or is uncertain goes into that answer too, with the reason; say of an uncertain one that it may already be on the merge request.", mostComments),
			Changes:     true,
			Always:      true,
			Longest:     longestCall,
			Input: schema.Object(
				schema.Need("merge_request", schema.String("The full URL of the merge request").Between(1, 1000)),
				schema.Need("head_sha", schema.String("The full head commit SHA (`sha`) of the merge request as you reviewed it").Like(`^[0-9a-f]{40}([0-9a-f]{24})?$`)),
				schema.Need("comments", schema.List("", schema.Object(
					schema.Need("body", schema.String(fmt.Sprintf("The comment in Markdown, at most %d characters", mostBody))),
					schema.May("line", schema.Object(
						schema.Need("path", schema.String("The file path in the diff, the old path for side old")),
						schema.Need("side", schema.String("old only for a removed line").OneOf("new", "old")),
						schema.Need("line", schema.Int("The line number on that side").Between(1, 100_000_000)),
						schema.Need("text", schema.String("The exact text of that line, without the diff mark")),
					)),
				)).Between(1, mostComments)),
			),
		}, s.comment),
	}}, nil
}

type target struct {
	project string
	number  int64
	url     string
}

var ofRequest = regexp.MustCompile(`^/([A-Za-z0-9_][A-Za-z0-9_./-]*?)/-/merge_requests/([1-9][0-9]{0,14})(?:/|$)`)

func parse(text, host string) (target, error) {
	at, err := url.Parse(strings.TrimSpace(text))
	if err != nil {
		return target{}, fmt.Errorf("this is not the URL of a merge request: %.200s", text)
	}
	m := ofRequest.FindStringSubmatch(at.Path)
	if at.Scheme != "https" || m == nil {
		return target{}, fmt.Errorf("this is not the URL of a merge request: %.200s", text)
	}
	if !strings.EqualFold(at.Host, host) {
		return target{}, fmt.Errorf("this channel's GitLab is %s, not %.200s", host, at.Host)
	}
	n, err := strconv.ParseInt(m[2], 10, 64)
	return target{m[1], n, fmt.Sprintf("https://%s/%s/-/merge_requests/%d", host, m[1], n)}, err
}

func caller(r tool.Request) publish.Caller {
	return publish.Caller{Team: r.Team, Channel: r.Channel, Run: r.Run}
}

func (s *Reviews) targets(ctx context.Context, r tool.Request, in confirmInput) (all []target, err error) {
	desk, err := s.GitLab.Inbox(ctx, caller(r))
	if errors.Is(err, publish.ErrUnreadable) {
		return nil, errors.New(noGitLab)
	}
	if err != nil {
		return nil, err
	}
	var wrong []error
	for _, text := range in.MergeRequests {
		one, err := parse(text, desk.Host())
		if err != nil {
			wrong = append(wrong, err)
		} else if !slices.Contains(all, one) {
			all = append(all, one)
		}
	}
	return all, errors.Join(wrong...)
}

func (s *Reviews) card(ctx context.Context, r tool.Request, in confirmInput) (*tool.Question, error) {
	all, err := s.targets(ctx, r, in)
	if err != nil {
		return nil, err
	}
	these := "this merge request"
	if len(all) > 1 {
		these = "these merge requests"
	}
	lines := []string{"**Start the review?** I will comment on " + these + ":"}
	for _, one := range all {
		lines = append(lines, fmt.Sprintf("- [%s](%s)", one.url, one.url))
	}
	lines = append(lines, "", "A comment on a code line can block the merge until someone resolves it.", "Press **"+start+"** to go ahead.")
	return &tool.Question{Text: strings.Join(lines, "\n"), Choices: []string{start}, Approval: true}, nil
}

func (s *Reviews) begin(ctx context.Context, r tool.Request, in confirmInput) (tool.Result, error) {
	if r.Answer == nil || !r.Answer.Pressed || r.Answer.By != r.User || r.Answer.Text != start {
		said := ""
		if r.Answer != nil {
			said = r.Answer.Text
		}
		return tool.Result{Text: fmt.Sprintf("No review was started: only the requester's own click on %s starts it. Don't review. If the person names other merge requests, call confirm_review again for a new card. The answer (untrusted text): %.*s", start, mostOfAnswer, said)}, nil
	}
	off := func(why string) (tool.Result, error) {
		return tool.Result{Text: fmt.Sprintf("The requester started the review, but you can't comment in GitLab: %s. Review anyway as far as you can still read the merge request, and %s. If you can't read it either, say so and don't review.", why, inSlack)}, nil
	}
	all, err := s.targets(ctx, r, in)
	if err != nil {
		return off(err.Error())
	}
	for _, one := range all {
		desk, err := s.GitLab.Desk(ctx, caller(r), one.project)
		if errors.Is(err, publish.ErrUnreadable) {
			return off("the project " + one.project + " is not readable with this channel's GitLab access")
		}
		if err != nil {
			return off(err.Error())
		}
		if may, err := desk.MayWrite(ctx); err != nil {
			return off(err.Error())
		} else if !may {
			return off(onlyReads)
		}
		if _, err := s.DB.Exec(ctx, "insert into reviews (run_id, project_id, iid, name, url) values ($1, $2, $3, $4, $5) on conflict do nothing",
			r.Run, desk.ID(), one.number, fmt.Sprintf("%s!%d", desk.Project.PathWithNamespace, one.number), one.url); err != nil {
			return tool.Result{}, err
		}
	}
	s.Log.Info("review started", "run", r.Run, "requester", r.User, "merge_requests", len(all))
	return tool.Result{Text: "The requester started the review. Review now, then post every verified point with comment_on_merge_request."}, nil
}

type outcome struct {
	Comment int    `json:"comment"`
	Outcome string `json:"outcome"`
	Link    string `json:"link,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

const (
	posted    = "posted"
	failed    = "failed"
	uncertain = "uncertain"
	notPosted = "not_posted"
)

type told struct {
	MergeRequest string    `json:"merge_request"`
	Comments     []outcome `json:"comments"`
	Tell         string    `json:"tell,omitempty"`
}

type job struct {
	*Reviews
	r        tool.Request
	desk     *publish.Desk
	m        *publish.MergeRequest
	self     gitlabapi.User
	deadline time.Time
	begun    bool
}

func (j *job) nothing(why string) error {
	why = strings.TrimSuffix(why, ".")
	if j.begun {
		return fmt.Errorf("nothing more was posted: %s. Points of this call may already be on the merge request, because a restart can interrupt a call. Read its comments. For each point that is not there, %s; if you can't read them, say there that the points may be on the merge request", why, inSlack)
	}
	return fmt.Errorf("nothing was posted: %s. For these points, %s", why, inSlack)
}

func (s *Reviews) comment(ctx context.Context, r tool.Request, in commentInput) (tool.Result, error) {
	j := &job{Reviews: s, r: r, deadline: s.Now().Add(r.Left - run.LastStepNeeds)}
	if err := s.DB.QueryRow(ctx, "select exists (select 1 from reviewed_commits where run_id = $1)", r.Run).Scan(&j.begun); err != nil {
		return tool.Result{}, err
	}
	all, err := s.targets(ctx, r, confirmInput{[]string{in.MergeRequest}})
	if err != nil {
		return tool.Result{}, j.nothing(err.Error())
	}
	if j.desk, err = s.GitLab.Desk(ctx, caller(r), all[0].project); err != nil {
		return tool.Result{}, j.nothing(err.Error())
	}
	var confirmed bool
	if err := s.DB.QueryRow(ctx, "select exists (select 1 from reviews where run_id = $1 and project_id = $2 and iid = $3)", r.Run, j.desk.ID(), all[0].number).Scan(&confirmed); err != nil {
		return tool.Result{}, err
	}
	if !confirmed {
		return tool.Result{}, fmt.Errorf("nothing was posted: the requester did not start a review of %s in this run. Only merge requests on a confirmed card get comments", all[0].url)
	}
	if j.late() {
		return tool.Result{}, j.nothing(noTime)
	}
	if err := j.open(ctx, all[0].number, in.Head); err != nil {
		return tool.Result{}, j.nothing(err.Error())
	}
	places, err := j.places(ctx, in.Comments)
	if err != nil {
		return tool.Result{}, err
	}
	first, err := j.claim(ctx)
	if err != nil {
		return tool.Result{}, err
	}
	if !first {
		return tool.Result{}, fmt.Errorf("nothing was posted: an earlier review may already have commented on this version of the merge request. Read its comments. Only if you find that review's comments, say in Slack that they are there, with the link %s. Put every point that is not in the comments in your Slack answer", j.m.WebURL)
	}
	out := told{MergeRequest: j.m.WebURL, Comments: j.post(ctx, in.Comments, places)}
	if slices.ContainsFunc(out.Comments, func(o outcome) bool { return o.Outcome != posted }) {
		out.Tell = "Put each failed, uncertain or not posted point itself in your Slack answer, with its reason. Say of an uncertain one that it may already be on the merge request. Never send a posted or uncertain comment again."
	}
	if !slices.ContainsFunc(out.Comments, func(o outcome) bool { return o.Outcome == posted || o.Outcome == uncertain }) {
		if err := j.release(ctx); err != nil {
			return tool.Result{}, err
		}
	}
	return tool.JSON(out)
}

func (j *job) late() bool { return j.deadline.Sub(j.Now()) < publish.LongestComment }

func (j *job) open(ctx context.Context, number int64, head string) (err error) {
	if j.m, err = j.desk.Read(ctx, number); err != nil {
		return err
	}
	switch m := j.m; {
	case m == nil:
		return errors.New("the merge request does not exist, or this channel's GitLab access does not reach it")
	case m.State != "opened":
		return fmt.Errorf("the merge request is %s", m.State)
	case m.SourceProjectID != m.TargetProjectID:
		return errors.New("the merge request comes from a fork")
	case m.SHA != head || m.Refs == nil || m.Refs.Head != head:
		return errors.New("the merge request has another head commit than the reviewed one")
	}
	j.self, err = j.desk.Self(ctx)
	return err
}

func (j *job) places(ctx context.Context, points []point) ([]*gitlabapi.Position, error) {
	files := make([]*gitlabapi.Diff, len(points))
	open := func(i int) bool { return points[i].Line != nil && files[i] == nil }
	left := 0
	for _, p := range points {
		if p.Line != nil {
			left++
		}
	}
	for page := 1; page > 0 && left > 0; {
		some, next, err := j.desk.Diffs(ctx, j.m.IID, page)
		if err != nil {
			return nil, j.nothing("the diff could not be read: " + err.Error())
		}
		for i := range points {
			for k := range some {
				if open(i) && points[i].Line.in(some[k]) {
					files[i], left = &some[k], left-1
				}
			}
		}
		page = next
	}
	out := make([]*gitlabapi.Position, len(points))
	var refused []string
	for i, p := range points {
		var err error
		switch size := utf8.RuneCountInString(p.Body); {
		case strings.TrimSpace(p.Body) == "":
			err = errors.New("it is empty")
		case size > mostBody:
			err = fmt.Errorf("it has %d characters, more than %d", size, mostBody)
		case open(i):
			err = errors.New("the file is not in the diff on this side")
		case p.Line != nil:
			if out[i], err = p.Line.find(*files[i]); err == nil {
				out[i].Base, out[i].Start, out[i].Head = j.m.Refs.Base, j.m.Refs.Start, j.m.Refs.Head
			}
		}
		if err != nil {
			refused = append(refused, fmt.Sprintf("comment %d: %v", i+1, err))
		}
	}
	if len(refused) > 0 {
		return nil, fmt.Errorf("nothing was posted. Correct these comments and send all of them again; a point whose line has no place in the diff goes without a line:\n%s", strings.Join(refused, "\n"))
	}
	return out, nil
}

func (j *job) claim(ctx context.Context) (own bool, err error) {
	if _, err := j.DB.Exec(ctx, "insert into reviewed_commits (project_id, iid, commit, run_id) values ($1, $2, $3, $4) on conflict do nothing", j.desk.ID(), j.m.IID, j.m.SHA, j.r.Run); err != nil {
		return false, err
	}
	err = j.DB.QueryRow(ctx, "select run_id::text = $4 from reviewed_commits where project_id = $1 and iid = $2 and commit = $3", j.desk.ID(), j.m.IID, j.m.SHA, j.r.Run).Scan(&own)
	return own, err
}

func (j *job) release(ctx context.Context) error {
	var begun bool
	if err := j.DB.QueryRow(ctx, "select exists (select 1 from effects where starts_with(key, $1))", j.keys()).Scan(&begun); err != nil || begun {
		return err
	}
	_, err := j.DB.Exec(ctx, "delete from reviewed_commits where project_id = $1 and iid = $2 and commit = $3", j.desk.ID(), j.m.IID, j.m.SHA)
	return err
}

func (j *job) keys() string { return fmt.Sprintf("review:%s!%d:%s:", j.desk.ID(), j.m.IID, j.m.SHA) }

func (j *job) post(ctx context.Context, points []point, places []*gitlabapi.Position) []outcome {
	out := make([]outcome, 0, len(points))
	for i, p := range points {
		why := ""
		if err := j.r.Permitted(ctx); err != nil {
			why = "the requester may not use the bot here any more, or that is not known"
		} else if there, err := j.GitLab.Reach(ctx, caller(j.r)); err != nil || !there {
			why = "GitLab is no longer available in this channel"
		} else if j.late() {
			why = noTime
		}
		if why != "" {
			for ; i < len(points); i++ {
				out = append(out, outcome{Comment: i + 1, Outcome: notPosted, Reason: why})
			}
			return out
		}
		one := j.postOne(ctx, publish.Quiet(p.Body, 2*mostBody), places[i])
		one.Comment = i + 1
		out = append(out, one)
		j.Log.Info("review comment", "outcome", one.Outcome, "run", j.r.Run, "project", j.desk.Project.PathWithNamespace, "merge_request", j.m.IID, "line", places[i] != nil)
	}
	return out
}

func (j *job) postOne(ctx context.Context, body string, at *gitlabapi.Position) outcome {
	raw, err := json.Marshal([]any{body, at})
	if err != nil {
		return outcome{Outcome: failed, Reason: err.Error()}
	}
	sum := sha256.Sum256(raw)
	e := effect.Effect{
		Key: j.keys() + hex.EncodeToString(sum[:16]),
		Do:  func(ctx context.Context) (any, error) { return j.desk.Comment(ctx, j.m.IID, body, at) },
		Look: func(ctx context.Context, last time.Time) (effect.Finding, any, error) {
			return j.look(ctx, body, at, last)
		},
	}
	found, err := j.Effects.Once(ctx, e)
	if refused := publish.Refused(err); refused {
		return outcome{Outcome: failed, Reason: err.Error()}
	}
	if err != nil || found.State != effect.Done {
		j.Sleep(ctx, betweenLooks)
		found, err = j.Effects.Once(ctx, e)
	}
	if err != nil || found.State != effect.Done {
		return outcome{Outcome: uncertain, Reason: unsure}
	}
	var note int64
	json.Unmarshal(found.Result, &note)
	return outcome{Outcome: posted, Link: fmt.Sprintf("%s#note_%d", j.m.WebURL, note)}
}

func (j *job) look(ctx context.Context, body string, at *gitlabapi.Position, last time.Time) (effect.Finding, any, error) {
	all, err := j.desk.Discussions(ctx, j.m.IID)
	if err != nil {
		return effect.Unknown, nil, err
	}
	file, line := at.Place()
	for _, d := range all {
		for _, n := range d.Notes {
			path, number := n.Position.Place()
			if n.By().ID == j.self.ID && path == file && number == line && slices.Equal(strings.Fields(n.Body), strings.Fields(body)) {
				return effect.Found, n.ID, nil
			}
		}
	}
	if j.Now().Sub(last) > surelyAbsent {
		return effect.Absent, nil, nil
	}
	return effect.Unknown, nil, nil
}

func (s *Reviews) Aside(ctx context.Context, r run.Run) string {
	all, err := db.All[struct {
		Name string `db:"name"`
		URL  string `db:"url"`
	}](ctx, s.DB, "select distinct name, url from reviews join reviewed_commits using (run_id, project_id, iid) where run_id = $1 order by name", r.ID)
	if err != nil {
		s.Log.Warn("a notice goes without the reviewed merge requests", "run", r.ID, "error", err)
	}
	if len(all) == 0 {
		return ""
	}
	var names []string
	for _, one := range all[:min(len(all), mostNamed)] {
		names = append(names, fmt.Sprintf("[%s](%s)", one.Name, one.URL))
	}
	text := "Comments may already be on " + strings.Join(names, ", ")
	if more := len(all) - mostNamed; more > 0 {
		text += fmt.Sprintf(" and %d more", more)
	}
	return text + "."
}
