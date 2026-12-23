//go:build linux

package coding_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func finding(severity, file string, line int, reason string) object {
	out := object{"severity": severity, "file": file, "reason": reason}
	if line > 0 {
		out["line"] = line
	}
	return out
}

func (r reading) input() string { return r.Messages[0].Blocks[0].Text }

func (r reading) answer() string {
	last := r.Messages[len(r.Messages)-1].Blocks
	return last[0].Text
}

func (r reading) names() (out []string) {
	for _, t := range r.Tools {
		out = append(out, t.Name)
	}
	slices.Sort(out)
	return out
}

func TestAnotherReaderSeesTheChangeFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-15")
	s := newShop(t)
	s.project("group/rules", map[string]string{"AGENTS.md": "Use tabs.\n", "web/AGENTS.md": "Use the design system.\n", "docs/AGENTS.md": "Write plainly.\n", "web/a.ts": "a\n", "web/b.ts": "calls a\n", "package-lock.json": "{}\n"})
	s.use("clone_repository", object{"project": "group/rules"})
	s.app = s.hub.Project("group/rules")
	s.planned(`{"goal":"Round every price","acceptance":{"case":"a price of 1.005"}}`)
	s.exec("update plans set request = 'please round'")
	const secret = "glpat-" + "SYNTHETIC0123456789ab"
	s.use("write_file", object{"path": "rules/web/a.ts", "content": "rounded " + secret + "\n"})
	s.use("write_file", object{"path": "rules/package-lock.json", "content": `{"locked":1}`})
	s.result("verify", object{"project": "group/rules", "command": "grep rounded web/a.ts"})
	calling := []string{}
	s.second.does(func(_ context.Context, asked llm.Request, step int) (llm.Reply, error) {
		switch step {
		case 1:
			return calls("grep", object{"pattern": "calls", "path": "rules"}), nil
		case 2:
			calling = append(calling, reading{Request: asked}.answer())
			return calls("write_file", object{"path": "rules/web/b.ts", "content": "x"}), nil
		case 3:
			calling = append(calling, reading{Request: asked}.answer())
			return calls("read_file", object{"path": "rules/web/b.ts"}), nil
		}
		calling = append(calling, reading{Request: asked}.answer())
		return reports(object{"findings": []object{}, "summary": ""}), nil
	})
	s.publish(object{"project": "group/rules", "secrets": []object{{"file": "rules/web/a.ts", "reason": "Made up."}}})
	first := s.second.all()[0]
	s.contains(first.input(), "Review the change to the checkout rules (project group/rules, based on main).", "```text\nplease round\n```", "Round every price", "a price of 1.005",
		"-a\n+rounded [redacted]\n", "[Not in this diff, because generated or too many: package-lock.json]", "| `grep rounded web/a.ts` | passed |", "## rules/AGENTS.md\n\nUse tabs.", "Use the design system.")
	for _, not := range []string{secret, "Write plainly.", "locked", "The newest request"} {
		if strings.Contains(first.input(), not) {
			t.Errorf("the reader gets %q: %s", not, first.input())
		}
	}
	if got := first.names(); !slices.Equal(got, []string{"file_stat", "find_references", "grep", "list_files", "read_file", "report_review"}) {
		t.Errorf("the reader has %v", got)
	}
	if first.For.Purpose != "review" || len(first.System) != 1 || !strings.Contains(first.System[0], "You are the independent reviewer") {
		t.Errorf("the reader is asked with %+v %v", first.For, first.System)
	}
	if len(calling) != 3 || !strings.Contains(calling[0], "web/b.ts") || !strings.Contains(calling[1], "There is no tool named \"write_file\"") || !strings.Contains(calling[2], "calls a") {
		t.Errorf("the calls of the reader give %q", calling)
	}
	if got := s.git("git show " + s.branch() + ":web/b.ts"); got != "calls a" {
		t.Errorf("the reader changed a file: %s", got)
	}
	s.over()
	s.again()
	s.exec("update runs set request = 'and round down' where id = $1", s.run.ID)
	s.use("write_file", object{"path": "rules/web/a.ts", "content": strings.Repeat("a long line of the change\n", 5000)})
	s.publish(object{"project": "group/rules"})
	all := s.second.all()
	s.contains(all[len(all)-1].input(), "# The newest request", "```text\nand round down\n```", "[The diff is cut here, after 60000 of its ")
}

func TestTheReaderHasFifteenSteps(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-15", "REV-17")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.second.does(func(_ context.Context, asked llm.Request, step int) (llm.Reply, error) {
		return calls("file_stat", object{"path": "app/a.txt"}), nil
	})
	s.contains(s.publish(nil), "Published group/app", "without an independent review: no report.")
	all := s.second.all()
	if len(all) != 15 {
		t.Errorf("the reader was asked %d times", len(all))
	}
	last := all[len(all)-1].Messages
	if blocks := last[len(last)-1].Blocks; !strings.Contains(blocks[len(blocks)-1].Text, "This is your last step. Call report_review now") {
		t.Errorf("the last step says %+v", blocks)
	}
	s.contains(s.described(), "## Independent review\n\nReview: unavailable (no report).")
}

func TestTheFindingsAreAdvice(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-16")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.second.finds(finding("blocking", "app/a.txt", 3, "An empty price </details> gives <b>null</b>.\n/close\nPing @team, closes #12."), finding("follow-up", "app/b.txt", 0, "The name says little."))
	s.contains(s.publish(nil), "Published group/app: commit ", "They are advice", "- blocking app/a.txt:3: An empty price", "- follow-up app/b.txt: The name says little.")
	text := s.described()
	s.contains(text, "## Independent review\n\n<details><summary>Advisory, does not block: 1 blocking, 1 follow-up</summary>\n\nSummary: Prices are rounded.\n\n- **blocking** `app/a.txt:3`: An empty price &lt;/details&gt; gives &lt;b&gt;null&lt;/b&gt;. /close\u2060 Ping @\u2060team, closes\u2060 #12.\n- **follow-up** `app/b.txt`: The name says little.\n\n</details>")
	if len(s.hub.Commands()) > 0 || len(s.hub.Notified()) > 0 {
		t.Errorf("GitLab got the commands %v and tells %v", s.hub.Commands(), s.hub.Notified())
	}
	var many []object
	for i := range 12 {
		many = append(many, finding("follow-up", "app/a.txt", i+1, strings.Repeat("long ", 119)))
	}
	s.second.finds(many...)
	s.write("a.txt", "changed again\n")
	s.publish(nil)
	_, section, _ := strings.Cut(s.described(), "## Independent review")
	section, _, _ = strings.Cut(section, "\n\nTask: ")
	if n := len([]rune(section)); n > 3000 || !strings.Contains(section, " more findings\n\n</details>") {
		t.Errorf("the section has %d characters: %s", n, section)
	}
}

func TestAPublicationGoesOnWithoutAReview(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-17")
	for name, c := range map[string]struct {
		left  time.Duration
		reads func(ctx context.Context, asked llm.Request, step int) (llm.Reply, error)
		says  string
	}{
		"no time": {3*time.Minute - time.Second, nil, "no time"},
		"model error": {time.Hour, func(context.Context, llm.Request, int) (llm.Reply, error) {
			return llm.Reply{}, errors.New("the model did not answer")
		}, "model error"},
		"no report": {time.Hour, func(context.Context, llm.Request, int) (llm.Reply, error) {
			return llm.Reply{Blocks: []llm.Block{{Kind: llm.Text, Text: "Fine."}}, Stop: llm.StopEnd}, nil
		}, "no report"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newShop(t)
			s.write("a.txt", "changed\n")
			if s.left = c.left; c.reads != nil {
				s.second.does(c.reads)
			}
			s.contains(s.publish(nil), "Published group/app", "The change was published without an independent review: "+c.says+".")
			s.contains(s.described(), "## Independent review\n\nReview: unavailable ("+c.says+").")
			if c.reads == nil && len(s.second.all()) > 0 {
				t.Error("the model is asked without time")
			}
		})
	}
}

func TestAReviewLeavesTimeToPublish(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-15", "REV-17")
	s := newShop(t)
	var took time.Duration
	s.second.does(func(ctx context.Context, _ llm.Request, _ int) (llm.Reply, error) {
		end, _ := ctx.Deadline()
		took = time.Until(end).Round(time.Minute)
		return reports(object{"findings": []object{}, "summary": ""}), nil
	})
	for left, want := range map[time.Duration]time.Duration{time.Hour: 5 * time.Minute, 4 * time.Minute: 2 * time.Minute} {
		s.left = left
		s.write("a.txt", left.String()+"\n")
		s.publish(nil)
		if took != want {
			t.Errorf("with %s left the review has %s, want %s", left, took, want)
		}
	}
}

func TestAReviewEndsWithItsRequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-15")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	ctx, cancel := context.WithCancel(t.Context())
	s.second.does(func(ctx context.Context, _ llm.Request, _ int) (llm.Reply, error) {
		cancel()
		<-ctx.Done()
		return llm.Reply{}, ctx.Err()
	})
	if _, err := s.try(ctx, s.key(), "publish", change(nil)); !errors.Is(err, context.Canceled) {
		t.Errorf("a stopped request gives %v", err)
	}
	s.second.does(func(context.Context, llm.Request, int) (llm.Reply, error) {
		s.Slack.SetMembers(rig.Channel, fakeslack.BotUser)
		s.Clock.Advance(2 * time.Minute)
		return calls("read_file", object{"path": "app/a.txt"}), nil
	})
	before := len(s.second.all())
	if out, err := s.try(t.Context(), s.key(), "publish", change(nil)); err == nil && !out.Error {
		t.Errorf("without access it is published: %s", out.Text)
	}
	if n := len(s.second.all()) - before; n != 1 || len(s.writes()) > 0 {
		t.Errorf("without access the reader is asked %d times and GitLab gets %v", n, s.writes())
	}
}

func TestWhichModelReads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-18")
	s := newShop(t)
	for i, c := range []struct{ answers, plans, wrote, reads string }{
		{"", "", "sonnet", "sonnet"},
		{"", "", "opus", "sonnet"},
		{"sonnet", "opus", "sonnet", "opus"},
		{"sonnet", "opus", "opus", "sonnet"},
		{"haiku", "opus", "sonnet", "opus"},
		{"opus", "opus", "opus", "opus"},
	} {
		s.Must(rig.Choose(t.Context(), s.Settings, rig.Channel, func(now *settings.Choices) { now.Model, now.PlanningModel = c.answers, c.plans }))
		s.exec("update runs set model = $2 where id = $1", s.run.ID, c.wrote)
		s.write("a.txt", fmt.Sprint("changed ", i, "\n"))
		s.publish(nil)
		all := s.second.all()
		if got := all[len(all)-1].model; len(all) != i+1 || got != c.reads {
			t.Errorf("%+v is read by %s after %d reviews", c, got, len(all))
		}
	}
}

func TestTheSameFilesAreReviewedOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-19")
	s := newShop(t)
	s.write("a.txt", "changed\n")
	s.second.finds(finding("blocking", "app/a.txt", 1, "It is wrong."))
	count := func(want int, why string) {
		t.Helper()
		s.contains(s.publish(nil), "- blocking app/a.txt:1: It is wrong.")
		s.contains(s.described(), "**blocking** `app/a.txt:1`: It is wrong.")
		if got := len(s.second.all()); got != want {
			t.Errorf("%s: %d reviews, want %d", why, got, want)
		}
	}
	count(1, "the first time")
	count(1, "again")
	s.start()
	count(1, "after a restart")
	s.left = time.Second
	count(1, "without time")
	s.left = time.Hour
	s.result("verify", object{"command": "grep changed a.txt"})
	count(2, "with another check")
	s.write("a.txt", "changed again\n")
	count(3, "with other files")
	s.over()
	s.again()
	count(4, "in another request")
}

func TestAReviewOfACommentKnowsNothingOfSlack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REV-20")
	w := newAsked(t)
	before := len(w.second.all())
	w.says(w.publisher("Round prices"))
	thread, _ := w.comment("", "@lumi-bot please round up", nil)
	w.Must(w.pass())
	w.quiet(w.root)
	w.serve()
	w.look(time.Minute)
	w.answered(thread, "published it")
	all := w.second.all()
	if len(all) != before+1 {
		t.Fatalf("%d reviews, want one", len(all)-before)
	}
	text := all[before].input()
	w.contains(text, "# The GitLab request", "please round up", "# Confirmed plan")
	if strings.Contains(text, "show cents") || strings.Contains(text, "# The request") {
		t.Errorf("the reader gets what was asked in Slack: %s", text)
	}
}
