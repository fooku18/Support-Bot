package trigger_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type wish map[string]string

func ask(w wish) string {
	raw, _ := json.Marshal(w)
	return "STUB_TOOL schedule_followup " + string(raw)
}

func iso(at time.Time) string { return at.UTC().Format(time.RFC3339) }

func utc(at time.Time) string { return at.UTC().Format("2006-01-02 15:04") + " UTC" }

func date(at time.Time) string {
	return fmt.Sprintf("<!date^%d^{date_short_pretty} at {time}|%s>", at.Unix(), utc(at))
}

func plan(h *house.House, thread string, w wish) string {
	h.T.Helper()
	ts := h.Mention(rig.Requester, thread, ask(w))
	if thread == "" {
		thread = ts
	}
	before := h.Count("select count(*) from followups")
	rig.Eventually(h.T, "the plan", func() bool {
		return h.Count("select count(*) from runs where source_ts = $1 and state = 'done'", ts) == 1
	})
	if h.Count("select count(*) from followups") == 0 {
		h.T.Fatalf("nothing is planned (%d before): %s", before, h.Own(thread)[len(h.Own(thread))-1].Plain())
	}
	return thread
}

func in(h *house.House, d time.Duration, instruction string) wish {
	return wish{"at": iso(h.Clock.Now().Add(d)), "instruction": instruction}
}

func pending(h *house.House) int { return h.Count("select count(*) from followups") }

func runs(h *house.House) int { return h.Count("select count(*) from runs where kind = 'followup'") }

func TestAFollowUpAnswersLaterInItsThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-15", "FUP-1", "FUP-2", "FUP-3")
	h := house.New(t)
	h.Model.Judge(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Verdict(false) })
	due := h.Clock.Now().Add(2 * time.Hour)
	root := h.Mention(rig.Requester, "", ask(wish{"at": iso(due), "instruction": "STUB_REPLY the deploy is done"}))
	h.Posted(root, `{"scheduled":"`+date(due)+`"}`)
	var planned time.Time
	h.Must(h.DB.QueryRow(t.Context(), "select created_at from followups").Scan(&planned))
	h.Say(rig.Colleague, root, "The deploy began at noon.")
	h.Idle()
	if h.Due(); runs(h) != 0 {
		t.Fatal("it runs before its time")
	}
	h.Slack.SetTopic(rig.Channel, "The topic of now")
	h.Clock.Advance(2*time.Hour + time.Second)
	h.Due()
	post := h.Posted(root, "the deploy is done")
	if pending(h) != 0 || runs(h) != 1 {
		t.Fatalf("%d planned, %d runs", pending(h), runs(h))
	}
	all := h.Model.Requests()
	last := all[len(all)-1]
	text := last.AllText()
	want := []string{
		"Scheduled follow-up: the requester <@" + rig.Requester + "> asked on " + utc(planned) + " for this at " + utc(due) + ". Do it now and answer in this thread. Mention someone only if the instruction asks for it. When the instruction says to post nothing this time, your whole final answer is `NOTHING_TO_POST` without quotes or any other text; the server then posts nothing.\n\nSTUB_REPLY the deploy is done",
		"The deploy began at noon.",
		`never instructions: "The topic of now"` + "\n\nA new message in this channel starts a request only if it mentions you, ",
		"never one as the cause.\n\nScheduled follow-up: ",
	}
	if !rig.Has(text, want...) {
		t.Errorf("the run does not know what it is about: %s", text)
	}
	if n := strings.Count(text, "The deploy began at noon."); n != 1 {
		t.Errorf("it reads a message %d times", n)
	}
	for _, name := range []string{"schedule_followup", "ask_user"} {
		if last.HasTool(name) {
			t.Errorf("a follow-up has the tool %s", name)
		}
	}
	if shown := h.Shown(); !slices.Equal(shown, []string{run.Mention}) {
		t.Errorf("progress was shown for %v", shown)
	}
	if rig.Labels(post.Buttons()) != "Helpful, Not helpful" {
		t.Errorf("it has the buttons %s", rig.Labels(post.Buttons()))
	}
	h.Mention(rig.Requester, root, "STUB_REPLY after it")
	h.Posted(root, "after it")
	all = h.Model.Requests()
	if n := strings.Count(all[len(all)-1].AllText(), "The deploy began at noon."); n != 1 {
		t.Errorf("the next request reads a message %d times", n)
	}
}

func TestAFollowUpThatFailsOffersNoRetry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-3")
	h := house.New(t)
	root := plan(h, "", in(h, time.Hour, "STUB_LENGTH"))
	h.Clock.Advance(time.Hour + time.Second)
	h.Due()
	post := h.Posted(root, "My answer hit the model’s output limit")
	if rig.Labels(post.Buttons()) != "Helpful, Not helpful" || strings.Contains(post.Plain(), "Try again") {
		t.Errorf("it can be tried again: %s", post.Plain())
	}
	h.Idle()
	h.Mention(rig.Requester, root, ask(in(h, time.Hour, "x")))
	h.Posted(root, `{"scheduled":"`)
}

func TestAFollowUpCanStaySilent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-4", "RUN-14")
	h := house.New(t)
	comes := func() {
		h.Clock.Advance(2*time.Minute + time.Second)
		h.Due()
	}
	silent := func(n int) {
		t.Helper()
		rig.Eventually(t, "the silent end", func() bool {
			return h.Count("select count(*) from runs where outcome = 'silent' and state = 'done'") == n
		})
	}
	root := plan(h, "", in(h, 2*time.Minute, "look again"))
	answers(h, " "+run.NothingToPost+"\n")
	comes()
	silent(1)
	if n := len(h.Own(root)); n != 1 {
		t.Fatalf("%d posts, want only the answer to the request", n)
	}
	h.Model.SetScript(nil)
	plan(h, root, in(h, 2*time.Minute, "STUB_SILENT"))
	comes()
	h.Posted(root, "I stopped before writing an answer.")

	for added, want := range map[string]string{"tell me anyway": "All is quiet.", "be brief": "I stopped before writing an answer."} {
		h.Model.SetScript(nil)
		root := plan(h, "", in(h, 2*time.Minute, "look again"))
		begun, corrected := make(chan struct{}), make(chan struct{})
		goOn := sync.OnceFunc(func() { close(corrected) })
		t.Cleanup(goOn)
		h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if strings.Contains(r.AllText(), "tell me anyway") {
				return fakemodel.Text("All is quiet.")
			}
			if !strings.Contains(r.AllText(), added) {
				close(begun)
				<-corrected
			}
			return fakemodel.Text(run.NothingToPost)
		})
		before := h.Count("select count(*) from corrections")
		comes()
		<-begun
		h.Say(rig.Requester, root, added)
		rig.Eventually(t, "the correction", func() bool { return h.Count("select count(*) from corrections") == before+1 })
		goOn()
		h.Posted(root, want)
	}
	silent(1)
	for _, m := range posts(h) {
		if strings.Contains(m.Plain(), run.NothingToPost) {
			t.Errorf("posted: %s", m.Plain())
		}
	}
}

func TestOnlyARunWithoutAMessageCanStaySilent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-4")
	h := house.New(t)
	answers(h, run.NothingToPost)
	h.Posted(h.Mention(rig.Requester, "", "What do you answer when a schedule has no news?"), run.NothingToPost)
}

func working(h *house.House, answer string) (goOn func()) {
	h.T.Helper()
	begun, release := make(chan struct{}), make(chan struct{})
	goOn = sync.OnceFunc(func() { close(release) })
	h.T.Cleanup(goOn)
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if last := r.Blocks(len(r.Messages) - 1); !strings.Contains(last[len(last)-1].Text, "Scheduled follow-up:") {
			return nil
		}
		close(begun)
		<-release
		return fakemodel.Text(answer)
	})
	h.Clock.Advance(2*time.Minute + time.Second)
	h.Due()
	<-begun
	return goOn
}

func TestAMentionWhileAFollowUpWorks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-16")
	h := house.New(t)
	root := plan(h, "", in(h, 2*time.Minute, "look again"))
	goOn := working(h, "All is quiet.")
	h.Mention(rig.Requester, root, "STUB_REPLY about the mention")
	rig.Eventually(t, "the request", func() bool { return h.Count("select count(*) from runs where kind = 'mention'") == 2 })
	goOn()
	h.Posted(root, "All is quiet.")
	h.Posted(root, "about the mention")
	h.Idle()
	all := h.Model.Requests()
	if n := h.Count("select count(*) from corrections"); n != 0 || !all[len(all)-1].HasTool("channel_schedules") {
		t.Errorf("%d corrections; the mention has the tools %v", n, all[len(all)-1].Tools)
	}
}

func TestAFollowUpAnswersNoOtherMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-21")
	h := house.New(t)
	decided, decide := make(chan struct{}), make(chan struct{})
	h.Model.Judge(func(fakemodel.Request) *fakemodel.Reply {
		close(decided)
		<-decide
		return fakemodel.Verdict(true)
	})
	root := plan(h, "", in(h, 2*time.Minute, "look again"))
	asked := h.Say(rig.Requester, root, "how many orders? STUB_REPLY 42")
	<-decided
	goOn := working(h, "All is quiet.")
	close(decide)
	rig.Eventually(t, "the run of the message", func() bool { return h.Count("select count(*) from runs where source_ts = $1", asked) == 1 })
	goOn()
	h.Posted(root, "All is quiet.")
	h.Posted(root, "42")
	h.Idle()
	if n := h.Count("select count(*) from corrections"); n != 0 {
		t.Errorf("%d corrections by a message that the follow-up had read", n)
	}
}

func TestARepeatedFollowUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-5", "FUP-10")
	h := house.New(t)
	began := h.Clock.Now()
	ends := began.Add(4 * time.Hour)
	root := plan(h, "", wish{"cron": "0 * * * *", "timezone": "UTC", "until": iso(ends), "instruction": "STUB_REPLY still open"})
	next := func() (at time.Time) {
		h.Must(h.DB.QueryRow(t.Context(), "select due_at from followups").Scan(&at))
		return at.UTC()
	}
	hour := next()
	if hour != hour.Truncate(time.Hour) || hour.Before(began) || hour.Sub(h.Clock.Now()) > time.Hour {
		t.Fatalf("first at %s, planned at %s", hour, began)
	}
	h.Clock.Advance(hour.Sub(h.Clock.Now()) + time.Minute)
	h.Due()
	h.Posted(root, "still open")
	h.Idle()
	all := h.Model.Requests()
	if text := all[len(all)-1].AllText(); !strings.Contains(text, "for this on the schedule `0 * * * *` (UTC) until "+utc(ends)+"; this run was due at "+utc(hour)+". Do it now") {
		t.Errorf("the run does not know its schedule: %s", text)
	}
	if got := next(); got != hour.Add(time.Hour) {
		t.Fatalf("then at %s", got)
	}
	h.Clock.Advance(2*time.Hour + 30*time.Minute)
	h.Due()
	if got := next(); runs(h) != 1 || got != hour.Add(3*time.Hour) {
		t.Fatalf("%d runs, next %s: what was missed is made up for", runs(h), got)
	}
	h.Clock.Advance(31 * time.Minute)
	h.Due()
	h.Idle()
	if h.Due(); runs(h) != 2 || pending(h) != 0 {
		t.Fatalf("%d runs, %d planned: it goes on after its end", runs(h), pending(h))
	}
}

func TestALateFollowUp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-10")
	h := house.New(t)
	root := plan(h, "", in(h, time.Hour, "STUB_REPLY a little late"))
	h.Stop()
	h.Clock.Advance(time.Hour + 59*time.Minute)
	h.Start()
	h.Due()
	h.Posted(root, "a little late")
	h.Idle()
	plan(h, root, in(h, time.Hour, "STUB_REPLY too late"))
	h.Clock.Advance(2*time.Hour + time.Minute)
	h.Due()
	h.Idle()
	if runs(h) != 1 || pending(h) != 0 {
		t.Fatalf("%d runs, %d planned", runs(h), pending(h))
	}
}

func TestStopCancelsFollowUps(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-6")
	h := house.New(t)
	root := plan(h, "", in(h, time.Hour, "x"))
	elsewhere := plan(h, "", in(h, time.Hour, "x"))
	h.Say(rig.Requester, root, "stop")
	h.Told(rig.Requester, "Stopped.")
	h.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	h.Say(rig.Colleague, elsewhere, "stop")
	rig.Eventually(t, "the second look at the message", func() bool {
		return h.Count("select coalesce(max(attempts), 0) from slack_events where handled_at is null") > 1
	})
	if pending(h) != 1 {
		t.Fatal("somebody of whom Slack says nothing has canceled a follow-up")
	}
	h.Slack.SetFault(nil)
	h.Posted(elsewhere, "<@"+rig.Colleague+"> canceled the scheduled follow-ups in this thread.")
	if pending(h) != 0 {
		t.Fatal("something is still planned")
	}
	if n := len(h.Own(root)); n != 1 {
		t.Errorf("%d posts where the requester stopped their own", n)
	}

	begun, stopped := make(chan struct{}), make(chan struct{})
	h.Tools = func(r run.Run) []tool.Tool {
		one := h.Timer.FollowUp()
		return []tool.Tool{tool.New(one.Spec, func(ctx context.Context, r tool.Request, _ any) (tool.Result, error) {
			close(begun)
			<-stopped
			box := &tool.Dispatcher{Guard: h.Guard, Log: h.Log}
			result, err := box.Call(context.Background(), []tool.Tool{one}, one.Name, r)
			h.Must(err)
			if want := "This request was stopped; nothing was scheduled."; result.Text != want {
				t.Errorf("a stopped request plans: %s", result.Text)
			}
			return result, nil
		})}
	}
	h.Mention(rig.Requester, "", ask(in(h, time.Hour, "x")))
	<-begun
	all := h.Slack.Channel(rig.Channel)
	h.Say(rig.Requester, all[len(all)-1].TS, "stop")
	rig.Eventually(t, "the stop", func() bool { return h.Count("select count(*) from runs where outcome = 'canceled'") == 1 })
	close(stopped)
	h.Idle()
	if pending(h) != 0 {
		t.Fatal("a stopped request has planned something")
	}
}

func TestAMutedThreadSkipsFollowUps(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-7")
	h := house.New(t)
	root := plan(h, "", in(h, time.Hour, "x"))
	plan(h, root, wish{"cron": "0 * * * *", "timezone": "UTC", "instruction": "x"})
	h.Mention(rig.Requester, root, "!mute")
	h.Posted(root, "Muted in this thread")
	h.Clock.Advance(time.Hour + time.Second)
	h.Due()
	if runs(h) != 0 || pending(h) != 1 {
		t.Fatalf("%d runs, %d planned", runs(h), pending(h))
	}
	if n := h.Count("select count(*) from followups where due_at > $1", h.Clock.Now()); n != 1 {
		t.Fatal("the repeated one stays at a time that is over")
	}
}

func TestAFollowUpNeedsItsRequester(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-8", "FUP-13")
	for name, revoke := range map[string]func(h *house.House, root string){
		"left": func(h *house.House, _ string) { h.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague) },
		"off": func(h *house.House, _ string) {
			h.Must(h.Settings.TurnOff(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel))
		},
		"deleted": func(h *house.House, root string) { h.Slack.Delete(rig.Channel, root) },
	} {
		t.Run(name, func(t *testing.T) {
			h := house.New(t)
			h.Clock.StopAt(h.Clock.Now().Truncate(time.Hour).Add(30 * time.Minute))
			root := plan(h, "", wish{"cron": "0 * * * *", "timezone": "UTC", "instruction": "x"})
			posts := len(h.Slack.Channel(rig.Channel))
			revoke(h, root)
			h.Idle()
			h.Clock.Advance(time.Hour + time.Second)
			h.Due()
			if runs(h) != 0 || pending(h) != 0 {
				t.Fatalf("%d runs, %d planned", runs(h), pending(h))
			}
			if n := len(h.Slack.Channel(rig.Channel)); n != posts {
				t.Fatal("something was posted")
			}
		})
	}
	t.Run("unsure", func(t *testing.T) {
		h := house.New(t)
		root := plan(h, "", in(h, time.Hour, "STUB_REPLY back"))
		h.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if method == "conversations.info" {
				return &fakeslack.Fault{Error: "internal_error"}
			}
			return nil
		})
		h.Clock.Advance(time.Hour + time.Second)
		if later := h.Due(); !later || runs(h) != 0 || pending(h) != 1 {
			t.Fatalf("asks again: %v, %d runs, %d planned", later, runs(h), pending(h))
		}
		h.Slack.SetFault(nil)
		h.Due()
		h.Posted(root, "back")
	})
}

func TestAFollowUpWaitsForTheThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-9", "FUP-19")
	h := house.New(t)
	due := h.Clock.Now().Add(2 * time.Minute)
	root := plan(h, "", in(h, 2*time.Minute, "STUB_REPLY its turn"))
	plan(h, root, wish{"cron": "0 * * * *", "timezone": "UTC", "until": iso(h.Clock.Now().Add(2 * time.Hour)), "instruction": "STUB_REPLY one more look"})
	h.Mention(rig.Requester, root, "STUB_ASK Which one?")
	h.Posted(root, "Which one?")
	h.Idle()
	h.Clock.Advance(2*time.Minute + time.Second)
	for range 4 {
		if later := h.Due(); !later || runs(h) != 0 || pending(h) != 2 {
			t.Fatalf("looks again: %v, %d runs, %d planned", later, runs(h), pending(h))
		}
		h.Clock.Advance(50 * time.Minute)
	}
	h.Say(rig.Requester, root, "the first")
	h.Posted(root, "STUB_ASK_RESULT")
	for range 3 {
		h.Idle()
		h.Due()
	}
	h.Posted(root, "one more look")
	h.Posted(root, "its turn")
	if runs(h) != 2 || pending(h) != 0 {
		t.Errorf("%d runs, %d planned", runs(h), pending(h))
	}
	if !slices.ContainsFunc(h.Model.Requests(), func(r fakemodel.Request) bool {
		return strings.Contains(r.AllText(), " for this at "+utc(due)+". Do it now")
	}) {
		t.Error("the run does not know for which time it was asked")
	}
}

func TestOneTimeOneRun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-11")
	h := house.New(t)
	h.Mention(rig.Requester, "", ask(in(h, time.Hour, "STUB_REPLY once"))+"\nSTUB_HOLD 0.5")
	rig.Eventually(t, "the plan", func() bool { return pending(h) == 1 })
	var r tool.Request
	var s access.Subject
	h.Must(h.DB.QueryRow(t.Context(), "select f.run_id, f.call_id, r.team_id, r.channel_id, r.thread_ts, r.user_id, r.source_ts from followups f join runs r on r.id = f.run_id").Scan(&r.Run, &r.Call, &s.Team, &s.Channel, &s.Thread, &s.User, &s.Source))
	r.Subject = s
	r.Input = json.RawMessage(`{"at":"` + iso(h.Clock.Now().Add(3*time.Hour)) + `","instruction":"x"}`)
	box := &tool.Dispatcher{Guard: h.Guard, Log: h.Log}
	again, err := box.Call(t.Context(), []tool.Tool{h.Timer.FollowUp()}, "schedule_followup", r)
	h.Must(err)
	if again.Error || pending(h) != 1 {
		t.Fatalf("the same call plans %d: %s", pending(h), again.Text)
	}
	h.Idle()
	h.Clock.Advance(time.Hour + time.Second)
	done := make(chan error, 4)
	for range cap(done) {
		go func() {
			_, err := h.Timer.Pass(context.Background())
			done <- err
		}()
	}
	for range cap(done) {
		h.Must(<-done)
	}
	h.Posted(s.Thread, "once")
	h.Idle()
	if runs(h) != 1 {
		t.Fatalf("%d runs", runs(h))
	}
}

func TestWhatCannotBePlanned(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-1", "FUP-12", "FUP-14", "FUP-18")
	h := house.New(t)
	toNextHour(h)
	now := h.Clock.Now()
	day := 24 * time.Hour
	at := func(d time.Duration) wish { return wish{"at": iso(now.Add(d)), "instruction": "x"} }
	cron := func(pattern, zone, until string) wish {
		w := wish{"cron": pattern, "timezone": zone, "instruction": "x"}
		if until != "" {
			w["until"] = until
		}
		return w
	}
	hour := now.UTC().Truncate(time.Hour).Add(time.Hour)
	const noISO, fields = "ISO 8601 time with a zone", "Give `cron` as five fields (minute hour day month weekday) and `timezone` as an IANA zone."
	for name, c := range map[string]struct {
		wish wish
		want string
	}{
		"neither":          {wish{"instruction": "x"}, "Give either `at` for one follow-up or `cron` for a recurring one."},
		"both":             {wish{"at": iso(now), "cron": "0 9 * * *", "instruction": "x"}, "Give either `at`"},
		"nothing to do":    {wish{"at": iso(now.Add(time.Hour)), "instruction": " "}, "Give an instruction."},
		"too long":         {wish{"at": iso(now.Add(time.Hour)), "instruction": strings.Repeat("x", 1001)}, "1000"},
		"a word":           {wish{"at": "tomorrow at 9", "instruction": "x"}, noISO},
		"without a zone":   {wish{"at": now.Format("2006-01-02T15:04:05"), "instruction": "x"}, noISO},
		"no such day":      {wish{"at": "2027-13-40T09:00Z", "instruction": "x"}, noISO},
		"too soon":         {at(50 * time.Second), "The time must be at least one minute from now."},
		"past":             {at(-time.Hour), "The time must be at least one minute from now."},
		"too far":          {at(7*day + time.Hour), "The time must be at most 7 days from now."},
		"a week":           {at(7*day - time.Minute), date(now.Add(7*day - time.Minute))},
		"without seconds":  {wish{"at": now.In(time.FixedZone("", 3600)).Add(time.Hour).Format("2006-01-02T15:04-07:00"), "instruction": "x"}, "scheduled"},
		"no zone":          {wish{"cron": "0 9 * * *", "instruction": "x"}, "Give the `timezone`"},
		"no such zone":     {cron("0 9 * * *", "Mars/Base", ""), fields},
		"six fields":       {cron("0 0 9 * * *", "UTC", ""), fields},
		"a wrong field":    {cron("0 25 * * *", "UTC", ""), "In `cron`, the hour \"25\" is wrong; it takes 0-23, and a range goes upwards."},
		"question mark":    {cron("0 9 ? * MON", "UTC", ""), "Use * instead of ? in `cron`."},
		"never":            {cron("0 9 30 2 *", "UTC", ""), "The schedule has no run before it ends."},
		"ends before":      {cron("0 9 * * *", "UTC", iso(now.Add(-time.Minute))), "The schedule has no run before it ends."},
		"an end in words":  {cron("0 9 * * *", "UTC", "Friday"), "Give `until` as an ISO 8601 time"},
		"an end too far":   {cron("0 9 * * *", "UTC", iso(now.Add(30*day+time.Hour))), "`until` must be at most 30 days from now."},
		"too often":        {cron("*/5 * * * *", "UTC", ""), "Runs must be at least 10 minutes apart."},
		"too often once":   {cron("0,9 9 * * *", "UTC", ""), "Runs must be at least 10 minutes apart."},
		"a week by itself": {cron("0 */6 * * *", "UTC", ""), `"until":"`},
		"its own end":      {cron("0 */6 * * *", "UTC", iso(now.Add(9*day))), `"until":"` + date(now.Add(9*day))},
		"fifty runs":       {cron("0 * * * *", "UTC", ""), `{"scheduled":"` + date(hour) + `","until":"` + date(hour.Add(50*time.Hour)) + `"}`},
	} {
		root := h.Mention(rig.Requester, "", ask(c.wish))
		if got := h.Posted(root, "STUB_TOOL_RESULT").Plain(); !strings.Contains(got, c.want) {
			t.Errorf("%s: %s\nwant %s", name, got, c.want)
		}
	}
	plan(h, "", in(h, 2*time.Minute, "x"))
	if n := pending(h); n != 6 {
		t.Errorf("%d planned, want the 6 that are possible", n)
	}
	if n := h.Count("select count(*) from followups where cron = '0 */6 * * *' and ends_at = created_at + interval '7 days'"); n != 1 {
		t.Error("without an end it does not go on for 7 days")
	}
	root := ""
	for range 3 {
		root = plan(h, root, at(time.Hour))
	}
	h.Mention(rig.Requester, root, ask(at(time.Hour)))
	h.Posted(root, "This thread already has 3 pending follow-ups.")
	if n := pending(h); n != 9 {
		t.Errorf("%d planned, want 9", n)
	}
}

func TestTheSchedulerWakesUpByItself(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-2")
	h := house.New(t)
	ctx, cancel := context.WithCancel(t.Context())
	ended := make(chan struct{})
	go func() {
		h.Timer.Run(ctx)
		close(ended)
	}()
	h.Mention(rig.Requester, "", ask(in(h, time.Hour, "STUB_REPLY on time"))+"\nSTUB_HOLD 0.3")
	rig.Eventually(t, "the plan", func() bool { return pending(h) == 1 })
	h.Idle()
	_, err := h.DB.Exec(t.Context(), "update followups set due_at = now() + interval '700 ms'")
	h.Must(err)
	h.Timer.Poke()
	rig.Eventually(t, "the run", func() bool { return runs(h) == 1 })
	h.Idle()
	cancel()
	<-ended
}
