//go:build linux

package coding_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func (w *followed) lastRun() (r run.Run) {
	w.T.Helper()
	w.Must(w.DB.QueryRow(w.T.Context(), "select id::text, conversation_id::text, kind from runs where outcome = 'answer' order by created_at desc limit 1").Scan(&r.ID, &r.ConversationID, &r.Kind))
	return r
}

func TestTheFormOfAResult(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-32")
	w := newFollowed(t)
	published := w.lastRun()
	const (
		bold   = "first line must be bold"
		works  = "begin with **Works:**"
		tested = "begin with **Not tested:**"
		length = "Write at most 100"
	)
	sized := func(n int) string {
		return "**Prices show cents.**\nWorks: yes\nNot tested: nothing\n" + strings.TrimSpace(strings.Repeat("word ", n-8))
	}
	for name, c := range map[string]struct {
		answer string
		misses []string
	}{
		"bold labels":             {"**Prices show cents.**\n\nThe cart does too.\n\n**Works:** 1.50.\n**Not tested:** nothing.\n**I assumed:** half up.", nil},
		"plain labels":            {"**Prices show cents**.\nWorks: 1.50.\nNot tested: the export.", nil},
		"the colon after bold":    {"__Prices show cents__\n**Works**: 1.50.\n**Not tested**: nothing.", nil},
		"another language":        {"**Preise zeigen Cent.**\nWorks: geprüft.\nNot tested: nichts.", nil},
		"120 words":               {sized(120), nil},
		"121 words":               {sized(121), []string{length}},
		"no bold line":            {"Prices show cents.\nWorks: 1.50.\nNot tested: nothing.", []string{bold}},
		"only a word is bold":     {"**Prices** show **cents**\nWorks: 1.50.\nNot tested: nothing.", []string{bold}},
		"the label in a sentence": {"**Prices show cents.**\nIt Works: 1.50.\nNot tested: nothing.", []string{works}},
		"a translated label":      {"**Preise zeigen Cent.**\nWorks: geprüft.\nNicht getestet: nichts.", []string{tested}},
		"nothing of it":           {"Done.", []string{bold, works, tested}},
	} {
		t.Run(name, func(t *testing.T) {
			reasons, err := w.svc.Form(t.Context(), published, c.answer)
			w.Must(err)
			if len(reasons) != len(c.misses) {
				t.Fatalf("it misses %q, want %q", reasons, c.misses)
			}
			w.contains(strings.Join(reasons, "\n"), c.misses...)
		})
	}
	comment := published
	comment.Kind = run.Comment
	w.exec("update publications set sending = true")
	unsent, err := w.svc.Form(t.Context(), published, "Done.")
	w.Must(err)
	w.exec(`insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state)
		select 'another', kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, '', 'done' from runs limit 1`)
	w.exec("update publications set sending = false, run_id = (select id from runs where event_key = 'another')")
	foreign, err := w.svc.Form(t.Context(), published, "Done.")
	w.Must(err)
	w.exec("update publications set run_id = $1", published.ID)
	replied, err := w.svc.Form(t.Context(), comment, "Done.")
	w.Must(err)
	if got := len(unsent) + len(foreign) + len(replied); got != 0 {
		t.Errorf("%d reasons against answers without a form", got)
	}
}

func TestAResultThatMissesItsFormGoesBackOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "PUB-13", "PUB-32", "PUB-33", "REP-47", "REP-49", "REP-51", "REP-52")
	for name, second := range map[string]string{"holds": result("Prices show cents"), "misses again": "Prices show cents, really."} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			w := newFollowed(t)
			work := w.publisher("Round prices")
			w.says(func(q asked) move {
				switch {
				case strings.HasPrefix(q.last, "Published "):
					w.contains(q.last, "shows the merge request and its state below your answer", "presses Ready for review")
					w.contains(q.system(), "at most 100 words", "**Works:**", "**Not tested:**", "**I assumed:**", "stays in the merge request")
					return says("A long report about prices.")
				case strings.Contains(q.last, "This answer was not posted"):
					w.contains(q.last, "first line must be bold", "**Works:**", "**Not tested:**")
					if !q.NoTools || q.Searches != 0 {
						t.Error("the second try has tools")
					}
					return says(second)
				}
				return work(q)
			})
			w.again("one more thing", 2)
			own := 0
			for _, m := range w.Own(w.root) {
				if strings.Contains(m.Text, "A long report") || strings.Contains(m.Text, "was not posted") {
					t.Errorf("the thread shows %q", m.Text)
				}
				if strings.Contains(m.Text, strings.Split(second, "\n")[0]) {
					own++
				}
			}
			if own != 1 {
				t.Errorf("%d posts with the second answer", own)
			}
			w.says(func(q asked) move { return says("Because.") })
			w.Mention(rig.Requester, w.root, "why?")
			w.Posted(w.root, "Because.")
			w.quiet(w.root)
			if all := w.newest().all(); strings.Contains(all, "A long report") || strings.Contains(all, "was not posted") || !strings.Contains(all, second) {
				t.Errorf("the next request reads %s", all)
			}
		})
	}
}

func TestACrashDuringTheSecondTryPostsTheResultInHand(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-17", "PUB-32", "REP-48", "REP-50", "REP-65")
	w := newFollowed(t)
	work := w.publisher("Round prices")
	hold, release := w.gate()
	w.says(func(q asked) move {
		switch {
		case strings.HasPrefix(q.last, "Published "):
			return says("A long report about prices.")
		case strings.Contains(q.last, "This answer was not posted"):
			<-hold
			panic("the model went away")
		}
		return work(q)
	})
	w.Mention(rig.Requester, w.root, "one more thing")
	rig.Eventually(t, "the second try", func() bool {
		return w.count("messages where blocks::text like '%This answer was not posted%'") == 1 && strings.Contains(w.newest().last, "This answer was not posted")
	})
	w.Mention(rig.Requester, w.root, "in euros, please")
	rig.Eventually(t, "the correction", func() bool { return w.count("corrections") == 1 })
	release()
	w.quiet(w.root)
	w.Posted(w.root, "A long report about prices.", "arrived after I finished, so this answer does not include it")
	w.look(time.Minute)
	w.shows("draft")
	if n := w.count("corrections where read"); n != 0 {
		t.Errorf("%d corrections were read during the second try", n)
	}
}

func (w *followed) body(ts string) string {
	w.T.Helper()
	for _, m := range w.Own(w.root) {
		if m.TS != ts {
			continue
		}
		var out []string
		for _, b := range blocksOf(m) {
			if text := fmt.Sprint(b); !strings.Contains(text, "Merge request ") && !strings.Contains(text, "ready_for_review") {
				out = append(out, text)
			}
		}
		return strings.Join(out, "\n")
	}
	w.T.Fatalf("no message %s", ts)
	return ""
}
