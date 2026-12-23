package coding

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/coding/plan"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/sandbox"
	"lumi/internal/tool"
)

const (
	longestExec  = 10 * time.Minute
	mostShown    = 16_000
	fetched      = 20_000
	longestTool  = 70 * time.Minute
	shortestWork = time.Second
	outOfTouch   = 2 * time.Minute
)

type commandInput struct {
	Project string `json:"project"`
	Command string `json:"command"`
	Cwd     string `json:"cwd"`
	Seconds int    `json:"timeoutSeconds"`
}

func commandID(r tool.Request) string { return r.Run + ":" + r.Call }

func (one *session) checkout(project string) (checkout, error) {
	var names []string
	for _, c := range one.checkouts {
		_, number, _ := strings.Cut(c.ProjectID, ":")
		if project == c.Name || project == c.ProjectID || project == number && number != "" || strings.EqualFold(project, c.Project) || project == "" && len(one.checkouts) == 1 {
			return c, nil
		}
		names = append(names, c.Name)
	}
	if project == "" {
		return checkout{}, fmt.Errorf("name the project: this thread has the checkouts %s", strings.Join(names, ", "))
	}
	return checkout{}, fmt.Errorf("%s is not cloned in this thread; the checkouts are %s", project, strings.Join(names, ", "))
}

func (one *session) directory(in commandInput) (checkout, string, error) {
	c, err := one.checkout(in.Project)
	dir := strings.TrimPrefix(path.Clean("/"+strings.TrimPrefix(in.Cwd, sandbox.Root)), "/")
	if dir == c.Name || strings.HasPrefix(dir, c.Name+"/") {
		return c, dir, err
	}
	return c, path.Join(c.Name, in.Cwd), err
}

type finished struct {
	sandbox.Command
	cut string
}

func (f finished) passed() bool { return f.cut == "" && !f.Stopped && !f.TimedOut && f.Exit == 0 }

func (one *session) perform(ctx context.Context, r tool.Request, start sandbox.Start) (finished, error) {
	start.ID = commandID(r)
	if one.row.Command != start.ID {
		if marker.MatchString(start.Text) {
			return finished{}, errSecretInCommand
		}
		if _, err := one.DB.Exec(ctx, "update sandboxes set command = $2 where conversation_id = $1", r.Conversation, start.ID); err != nil {
			return finished{}, err
		}
		c, err := sandbox.Call[sandbox.Command](ctx, one.client, "start", start)
		if err != nil {
			return one.interrupted(ctx, r, err)
		}
		if start.Background {
			return finished{Command: c}, nil
		}
	}
	return one.follow(ctx, r, sandbox.Follow{ID: start.ID, Last: fetched, Wait: int(sandbox.LongestPoll.Seconds())})
}

func (one *session) follow(ctx context.Context, r tool.Request, f sandbox.Follow) (finished, error) {
	quick := *one.client
	quick.Patience = 2 * time.Second
	silent := time.Time{}
	for {
		c, err := sandbox.Call[sandbox.Command](ctx, &quick, "follow", f)
		_, unreachable := errors.AsType[*sandbox.Lost](err)
		switch {
		case err == nil && (!c.Running || c.Name != ""):
			return finished{Command: c}, nil
		case err == nil:
			silent = time.Time{}
			continue
		case ctx.Err() != nil:
			return finished{}, ctx.Err()
		case !unreachable:
			return one.interrupted(ctx, r, err)
		}
		if silent.IsZero() {
			silent = one.Now()
		}
		found, looked := one.Runtime.Look(ctx, one.row.Name)
		if looked == nil && found.State == box.Gone || one.Now().Sub(silent) > outOfTouch {
			return one.interrupted(ctx, r, err)
		}
	}
}

const (
	cutOff    = "The command was cut off: the sandbox is gone (%s). The next call gets a new sandbox with the checkouts as they were last stored, at %s UTC. Look at what is there before you go on."
	cutShort  = "The command was cut off with its sandbox, and what it did until then is unknown. Look at the state of the files before you run it again."
	notThere  = "its daemon does not answer any more"
	endedWith = "it was stopped"
)

func (one *session) interrupted(ctx context.Context, r tool.Request, cause error) (finished, error) {
	if sandbox.Is(cause, sandbox.NoCommand) {
		return finished{cut: cutShort}, nil
	}
	if _, unreachable := errors.AsType[*sandbox.Lost](cause); !unreachable {
		return finished{}, cause
	}
	if err := one.lock(ctx); err != nil {
		return finished{}, err
	}
	defer one.unlock()
	now, err := one.load(ctx, r.Conversation)
	if err != nil {
		return finished{}, err
	}
	if now.row.Name == one.row.Name {
		found, err := one.Runtime.Look(ctx, now.row.Name)
		if err != nil {
			return finished{}, fmt.Errorf("the sandbox does not answer, and its state is not known: %w", err)
		}
		reason := cmp.Or(found.Reason, endedWith)
		if found.State != box.Gone {
			reason = notThere
		}
		if err := now.gone(ctx, reason); err != nil {
			return finished{}, err
		}
	}
	return finished{cut: fmt.Sprintf(cutOff, cmp.Or(now.row.Lost, endedWith), now.row.SavedAt.UTC().Format("15:04"))}, nil
}

func (one *session) output(c sandbox.Command) string {
	text := one.mask(plain(string(c.Output))).text
	left := c.Before
	if left > 0 {
		margin := min(fetched-mostShown, len(text))
		if end := strings.IndexByte(text[:margin], '\n'); end >= 0 {
			margin = end + 1
		}
		left += int64(margin)
		text = strings.ToValidUTF8(text[margin:], "")
	}
	if len(text) > mostShown {
		cut := len(text) - mostShown
		if end := strings.IndexByte(text[cut:], '\n'); end >= 0 && end < 1000 {
			cut += end + 1
		}
		left += int64(cut)
		text = strings.ToValidUTF8(text[cut:], "")
	}
	if left > 0 {
		text = fmt.Sprintf("[%d earlier characters left out]\n", left) + text
	}
	if strings.TrimSpace(text) == "" {
		return "(no output)"
	}
	return text
}

func plain(text string) string {
	return strings.ToValidUTF8(strings.ReplaceAll(text, "\x00", "\uFFFD"), "\uFFFD")
}

func (one *session) report(what string, c checkout, f finished) string {
	if f.cut != "" {
		return f.cut
	}
	state, how := "failed", fmt.Sprintf("%s exit=%d", c.Project, f.Exit)
	switch {
	case f.passed():
		state = "succeeded"
	case f.TimedOut:
		state = "timed out"
	case f.Stopped:
		state = "was stopped"
	}
	if f.Signal != "" && !f.TimedOut && !f.Stopped {
		how += ", ended by the signal " + f.Signal
	}
	return fmt.Sprintf("%s %s (%s, %s).\n%s", what, state, how, seconds(f.Took), one.output(f.Command))
}

func seconds(d time.Duration) string {
	if d < 10*time.Second {
		return fmt.Sprintf("%.1f s", d.Seconds())
	}
	return fmt.Sprintf("%d s", int(d.Seconds()))
}

func (s *Service) exec(ctx context.Context, r tool.Request, one *session, in commandInput) (string, error) {
	c, dir, err := one.directory(in)
	if err != nil {
		return "", err
	}
	limit := longestExec
	if in.Seconds > 0 {
		limit = min(limit, time.Duration(in.Seconds)*time.Second)
	}
	f, err := one.perform(ctx, r, sandbox.Start{Text: in.Command, Dir: dir, Seconds: within(r, limit)})
	if err != nil {
		return "", err
	}
	return one.report("The command", c, f), nil
}

func within(r tool.Request, limit time.Duration) int {
	return int(max(min(limit, r.Left), shortestWork).Seconds())
}

type check struct {
	Passed bool      `db:"passed"`
	Result string    `db:"result"`
	Ended  time.Time `db:"ended_at"`
}

const (
	noNeed      = "This check passed already on exactly these files, at %s UTC, so it was not run again. Its result:\n%s"
	changedByIt = "\n[The command changed files while it ran, so the result does not count for them. Run it again if it matters.]"
	recorded    = "\n[Recorded for the current files.]"
	unsure      = "\n[Whether the command changed files is not known (%v), so the result does not count for them. Run it again if it matters.]"
	unrecorded  = "\n[The result is not recorded: %v]"
)

func (s *Service) verify(ctx context.Context, r tool.Request, one *session, in commandInput) (string, error) {
	c, dir, err := one.directory(in)
	if err == nil && plan.Checkout(dir) != c.Name {
		err = fmt.Errorf("%s is outside of %s: a check runs in the checkout it belongs to, which project names", in.Cwd, c.Name)
	}
	if err != nil {
		return "", err
	}
	before, err := one.tree(ctx, c)
	if err != nil {
		return "", err
	}
	if one.row.Command != commandID(r) {
		past, err := db.All[check](ctx, one.DB, `select passed, result, ended_at from checks where conversation_id = $1 and checkout = $2 and dir = $3 and command = $4 and tree = $5 and not wrote
			order by id desc limit 1`, r.Conversation, c.Name, dir, in.Command, before)
		if err != nil {
			return "", err
		}
		if len(past) == 1 && past[0].Passed {
			return fmt.Sprintf(noNeed, past[0].Ended.UTC().Format("15:04"), past[0].Result), nil
		}
		if _, err := one.DB.Exec(ctx, "update sandboxes set checked = $2 where conversation_id = $1", r.Conversation, before); err != nil {
			return "", err
		}
	} else if err := one.DB.QueryRow(ctx, "select checked from sandboxes where conversation_id = $1", r.Conversation).Scan(&before); err != nil {
		return "", err
	}
	f, err := one.perform(ctx, r, sandbox.Start{Text: "set -o pipefail\n" + in.Command, Dir: dir, Seconds: within(r, run.WithSandbox.Work)})
	if err != nil {
		return "", err
	}
	text := one.report("The check", c, f)
	if f.cut != "" || f.Stopped {
		return text, nil
	}
	after, failed := one.tree(ctx, c)
	wrote := failed != nil || after != before
	if _, err := one.DB.Exec(ctx, "insert into checks (conversation_id, checkout, dir, command, tree, run_id, passed, result, ended_at, wrote) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
		r.Conversation, c.Name, dir, in.Command, before, r.Run, f.passed(), text, one.Now(), wrote); err != nil {
		return text + fmt.Sprintf(unrecorded, err), nil
	}
	switch {
	case failed != nil:
		return text + fmt.Sprintf(unsure, failed), nil
	case wrote:
		return text + changedByIt, nil
	}
	return text + recorded, nil
}

func (one *session) tree(ctx context.Context, c checkout) (string, error) {
	t, err := sandbox.CallFor[sandbox.Tree](ctx, one.client, "tree", sandbox.Name{Name: c.Name}, 3*time.Minute)
	return t.Tree, one.lost(err)
}

func (s *Service) startProcess(ctx context.Context, r tool.Request, one *session, in commandInput) (string, error) {
	_, dir, err := one.directory(in)
	if err != nil {
		return "", err
	}
	f, err := one.perform(ctx, r, sandbox.Start{Text: in.Command, Dir: dir, Background: true})
	if err != nil || f.cut != "" {
		return f.cut, err
	}
	return fmt.Sprintf("Started process %s in %s. Read its output with process_logs, wait for its port with wait_for_port, end it with stop_process.", f.Name, dir), nil
}

type processInput struct {
	ID string `json:"id"`
}

func stateOf(c sandbox.Command) string {
	switch {
	case c.Running:
		return "is running"
	case c.Stopped:
		return "was stopped"
	case c.Signal != "":
		return "was ended by the signal " + c.Signal
	}
	return fmt.Sprintf("ended with exit code %d", c.Exit)
}

func (s *Service) processLogs(ctx context.Context, r tool.Request, one *session, in processInput) (string, error) {
	c, err := sandbox.Call[sandbox.Command](ctx, one.client, "follow", sandbox.Follow{ID: in.ID, Unread: commandID(r)})
	if err != nil {
		return "", one.lost(err)
	}
	dropped := ""
	if c.Dropped {
		dropped = " (older output was dropped)"
	}
	c.Before = 0
	return fmt.Sprintf("Process %s %s%s.\n%s", in.ID, stateOf(c), dropped, one.output(c)), nil
}

func (s *Service) stopProcess(ctx context.Context, _ tool.Request, one *session, in processInput) (string, error) {
	c, err := sandbox.Call[sandbox.Command](ctx, one.client, "stop", sandbox.Stop{ID: in.ID})
	if err != nil {
		return "", one.lost(err)
	}
	return fmt.Sprintf("Process %s %s.", in.ID, stateOf(c)), nil
}

type portInput struct {
	Port    int    `json:"port"`
	Seconds int    `json:"timeoutSeconds"`
	Process string `json:"process"`
}

func (s *Service) waitForPort(ctx context.Context, r tool.Request, one *session, in portInput) (string, error) {
	limit := time.Duration(max(in.Seconds, 0)) * time.Second
	if limit == 0 {
		limit = 2 * time.Minute
	}
	until := time.Now().Add(time.Duration(within(r, limit)) * time.Second)
	for {
		wait := min(int(time.Until(until).Seconds()), 5)
		open, err := sandbox.Call[bool](ctx, one.client, "listening", sandbox.Listening{Port: in.Port, Wait: max(wait, 0)})
		if err != nil {
			return "", one.lost(err)
		}
		if open {
			return fmt.Sprintf("Port %d is open.", in.Port), nil
		}
		if in.Process != "" {
			c, err := sandbox.Call[sandbox.Command](ctx, one.client, "follow", sandbox.Follow{ID: in.Process, Last: fetched})
			if err != nil {
				return "", one.lost(err)
			}
			if !c.Running {
				return fmt.Sprintf("Port %d is not open, and process %s %s.\n%s", in.Port, in.Process, stateOf(c), one.output(c)), nil
			}
		}
		if !time.Now().Before(until) {
			return fmt.Sprintf("Port %d did not open within %d s.", in.Port, int(limit.Seconds())), nil
		}
	}
}
